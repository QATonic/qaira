/**
 * Live test: `qaira test --feature-name signup` was ignored — the design
 * step always used the feature name requirements.intake detected.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import type { SkillRegistry } from '../../../src/orchestrator/state-handlers/types.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

let storage: Storage;
beforeEach(() => {
  storage = Storage.open(':memory:');
});
afterEach(() => storage.close());

const skills: SkillRegistry = Object.fromEntries(
  (
    [
      ['requirements.intake', 'REQUIREMENTS'],
      ['risk.score', 'REQUIREMENTS'],
      ['design.web', 'DESIGN'],
      ['design.api', 'DESIGN'],
    ] as const
  ).map(([id, phase]) => [
    id,
    {
      id,
      phase,
      description: 'fixture',
      modelTier: 2,
      inputSchema: z.unknown(),
      outputSchema: z.record(z.string(), z.unknown()),
      allowedTools: [],
      systemPrompt: () => '',
      userPrompt: (_ctx: unknown, input: unknown) =>
        id.startsWith('design.') ? `FEATURE ${(input as { featureName: string }).featureName}` : '',
      confidenceFn: () => 0.95,
    },
  ]),
);

async function designFeature(args: Record<string, unknown>): Promise<string | undefined> {
  const llm = new MockLlmClient();
  for (const output of [
    { requirements: [{ id: 'R1', text: 'x' }], detectedFeatureName: 'login' },
    { score: 'LOW', factors: [] },
  ]) {
    llm.enqueue({ toolCalls: [{ id: ulid(), name: 'submit', input: output }] });
  }
  const orchestrator = new Orchestrator({
    storage,
    auditLogger: new AuditLogger(storage.db),
    llm,
    skills,
    checkGeneratedTests: async () => null,
    prepareGeneratedTests: async () => {},
  });
  await orchestrator.startWorkflow({ command: 'test', mode: 'LITE', args });
  return llm
    .allCalls()
    .map((c) => c.opts.userPrompt)
    .find((p) => p.startsWith('FEATURE '))
    ?.slice('FEATURE '.length);
}

describe('--feature-name', () => {
  it('overrides the detected feature name for web design', async () => {
    expect(await designFeature({ description: 'x', featureName: 'signup' })).toBe('signup');
  });

  it('falls back to the detected name when not given', async () => {
    expect(await designFeature({ description: 'x' })).toBe('login');
  });

  it('overrides it for API design too', async () => {
    expect(
      await designFeature({
        description: 'x',
        featureName: 'signup',
        testType: 'api',
        apiContext: { baseUrl: 'https://api.test', authScheme: 'none', endpoints: [] },
      }),
    ).toBe('signup');
  });
});
