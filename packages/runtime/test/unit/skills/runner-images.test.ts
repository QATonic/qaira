/**
 * Defect 12: a skill's `images` hook reaches the model, and the audit log
 * records image hashes — never image bytes.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import type { LlmImage } from '../../../src/llm/types.js';
import { SkillRunner } from '../../../src/skills/runner.js';
import type { Skill } from '../../../src/skills/types.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let storage: Storage;
let logger: AuditLogger;
let workflowId: string;

beforeEach(() => {
  storage = Storage.open(':memory:');
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-04T00:00:00Z', '2026-05-04T00:00:00Z');
  logger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
});

const In = z.object({ name: z.string() });
const Out = z.object({ ok: z.boolean(), selfReportedConfidence: z.number().min(0).max(1) });

function skillWithImages(
  images: Skill<z.infer<typeof In>, z.infer<typeof Out>>['images'],
): Skill<z.infer<typeof In>, z.infer<typeof Out>> {
  return {
    id: 'vision.toy',
    phase: 'SPECIALIZED',
    description: 'toy',
    modelTier: 2,
    inputSchema: In,
    outputSchema: Out,
    allowedTools: [],
    systemPrompt: () => 'sys',
    userPrompt: () => 'look',
    confidenceFn: (o) => o.selfReportedConfidence,
    ...(images !== undefined ? { images } : {}),
  };
}

function llmOk(): MockLlmClient {
  const llm = new MockLlmClient();
  llm.enqueue({
    toolCalls: [{ id: 't', name: 'submit', input: { ok: true, selfReportedConfidence: 0.9 } }],
  });
  return llm;
}

function auditRows(): Array<{ event: string; payload_json: string }> {
  return storage.db
    .prepare(`SELECT event, payload_json FROM audit_log WHERE skill_id = 'vision.toy' ORDER BY id`)
    .all() as Array<{ event: string; payload_json: string }>;
}

const ctx = (llm: MockLlmClient) => ({
  workflowId,
  projectMemory: '',
  prior: {},
  auditLogger: logger,
  llm,
});

describe('SkillRunner — skill images', () => {
  it('passes the images to the model and reports how many were attached', async () => {
    const images: LlmImage[] = [
      { label: 'a', mediaType: 'image/png', data: PNG_1PX, width: 1, height: 1 },
      { label: 'b', mediaType: 'image/png', data: PNG_1PX, width: 1, height: 1 },
    ];
    const llm = llmOk();
    const result = await new SkillRunner().run(
      skillWithImages(async () => images),
      ctx(llm),
      { name: 'x' },
    );
    expect(llm.lastCall()?.opts.images).toEqual(images);
    expect(result.imagesAttached).toBe(2);
  });

  it('records image hashes and sizes in the audit log, never the bytes', async () => {
    const llm = llmOk();
    await new SkillRunner().run(
      skillWithImages(() => [
        { label: 'baseline', mediaType: 'image/png', data: PNG_1PX, width: 1, height: 1 },
      ]),
      ctx(llm),
      { name: 'x' },
    );
    const rows = auditRows();
    expect(rows.some((r) => r.payload_json.includes(PNG_1PX))).toBe(false);
    const invoked = JSON.parse(rows.find((r) => r.event === 'skill.invoked')!.payload_json) as {
      images?: Array<Record<string, unknown>>;
    };
    expect(invoked.images).toEqual([
      {
        label: 'baseline',
        mediaType: 'image/png',
        sha256: createHash('sha256').update(Buffer.from(PNG_1PX, 'base64')).digest('hex'),
        bytes: Buffer.from(PNG_1PX, 'base64').length,
        width: 1,
        height: 1,
      },
    ]);
  });

  it('falls back to a text-only call and audits why when the images cannot be prepared', async () => {
    const llm = llmOk();
    const result = await new SkillRunner().run(
      skillWithImages(() => {
        throw new Error('baseline.png missing');
      }),
      ctx(llm),
      { name: 'x' },
    );
    expect(llm.lastCall()?.opts.images).toBeUndefined();
    expect(result.imagesAttached).toBe(0);
    const invoked = JSON.parse(
      auditRows().find((r) => r.event === 'skill.invoked')!.payload_json,
    ) as { imagesError?: string };
    expect(invoked.imagesError).toContain('baseline.png missing');
  });

  it('leaves skills without an images hook unchanged', async () => {
    const llm = llmOk();
    const result = await new SkillRunner().run(skillWithImages(undefined), ctx(llm), {
      name: 'x',
    });
    expect(llm.lastCall()?.opts.images).toBeUndefined();
    expect(result.imagesAttached).toBe(0);
    const invoked = JSON.parse(
      auditRows().find((r) => r.event === 'skill.invoked')!.payload_json,
    ) as Record<string, unknown>;
    expect(invoked).not.toHaveProperty('images');
  });
});
