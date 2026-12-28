import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
/**
 * Integration: full happy-path workflow — created → completed.
 *
 * Wires up the REAL orchestrator + REAL skill registry from @qaira/skills
 * + REAL Storage + REAL AuditLogger + MockLlmClient (schema-driven so each
 * skill returns a synthesised valid output for its declared output
 * schema). No skill stubs: this is the test that catches input-shape
 * mismatches between orchestrator state-handlers and the skills they
 * call.
 *
 * Why this layer exists:
 *   - Unit tests use stub skills (orchestrator-side) and stub orchestrator
 *     calls (skills-side). Neither exercises the contract between them.
 *   - The CLI command tests use a custom skill registry; they don't run
 *     the real one either.
 *   - The first time the real registry meets the real orchestrator is
 *     `qaira test` against a real LLM — too late to catch wiring bugs.
 *
 * Coverage:
 *   1. created → … → ready_to_run → completed (no --run flag)
 *   2. testType: web vs visual selects the right design.* skill
 *   3. Audit chain: workflow.created → state_changed (per transition)
 *      → artifact.created (per skill) → gate.passed (per gate) →
 *      workflow.completed
 *   4. Hash chain integrity end-to-end (verify() returns valid)
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLogger, Orchestrator, Storage, type OrchestratorEvent } from '@qaira/runtime';
import {
  MockLlmClient,
  generatedWriteResponse,
  installPlaywrightTypeFixture,
} from '@qaira/runtime/test-helpers';
import { DesignWebOutput, RequirementsIntakeOutput, RiskScoreOutput } from '@qaira/shared';
import { skills } from '@qaira/skills';

let tmpDir: string;
let storage: Storage;
let auditLogger: AuditLogger;
let llm: MockLlmClient;
let orchestrator: Orchestrator;
let events: OrchestratorEvent[];

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-generation-int-'));
  installPlaywrightTypeFixture(tmpDir);
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  llm = new MockLlmClient();
  orchestrator = new Orchestrator({
    storage,
    auditLogger,
    llm,
    skills,
  });
  events = [];
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

function eventNames(workflowId: string): string[] {
  return (
    storage.db
      .prepare('SELECT event FROM audit_log WHERE workflow_id = ? ORDER BY id')
      .all(workflowId) as Array<{ event: string }>
  ).map((r) => r.event);
}

describe('integration: full workflow happy path (real orchestrator + real skills)', () => {
  it('runs created → … → ready_to_run → completed for testType=web', async () => {
    // Schema-driven for each of the four LLM-bearing skills the FSM hits
    // on the no-run path: intake, risk, design.web, write.web. Gates are
    // stub auto-approve in W3-T5 — no LLM call.
    llm.enqueue(
      { fromSchema: RequirementsIntakeOutput },
      { fromSchema: RiskScoreOutput },
      { fromSchema: DesignWebOutput },
      generatedWriteResponse(),
    );

    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'TRUST',
      args: {
        cwd: tmpDir,
        description: 'login flow with email + password and remember-me checkbox',
        testType: 'web',
        baseUrl: 'http://localhost:3000',
        // These exercise the real LLM skill chain, not page capture — skip
        // 0.5 DOM grounding so they don't spawn a browser against a dead URL.
        noGround: true,
      },
      onEvent: (e) => events.push(e),
    });

    expect(result.reachedTerminal).toBe(true);
    expect(result.finalState).toBe('completed');
    expect(result.status).toBe('succeeded');

    // The four real skills produced outputs; orchestrator stored them on prior.
    expect(Object.keys(result.outputs).sort()).toEqual([
      'design.web',
      'requirements.intake',
      'risk.score',
      'write.web',
    ]);

    // Audit chain shape: every skill audited as artifact.created, every
    // gate as evaluated+passed, terminal as completed.
    const names = eventNames(result.workflowId);
    expect(names[0]).toBe('workflow.created');
    expect(names.filter((n) => n === 'artifact.created').length).toBe(4);
    expect(names.filter((n) => n === 'gate.evaluated').length).toBe(2);
    expect(names.filter((n) => n === 'gate.passed').length).toBe(2);
    expect(names.at(-1)).toBe('workflow.completed');

    // Hash chain valid end-to-end (the real test of integrity).
    const verification = auditLogger.verifyChain();
    expect(verification.valid).toBe(true);
    expect(verification.brokenAt).toBeUndefined();
    expect(verification.totalChecked).toBeGreaterThan(0);

    // Exactly 4 LLM calls (one per skill) — soft cost-cap target ≤ 5.
    expect(llm.callCount()).toBe(4);
  });

  it('rejects testType=visual through the test FSM with a clear error (visual lives in `qaira snapshot capture`)', async () => {
    // requirements.intake + risk.score still run; design step is where
    // we draw the line — design.visual produces `{snapshots}` not a
    // `designSpec`, and there's no visual writer in v0.1, so silently
    // proceeding leaves the workflow dying at write with a confusing
    // Zod stack. Fail-fast at the design boundary instead.
    llm.enqueue({ fromSchema: RequirementsIntakeOutput }, { fromSchema: RiskScoreOutput });

    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'TRUST',
      args: {
        cwd: tmpDir,
        description: 'pixel-perfect dashboard renders correctly across breakpoints',
        testType: 'visual',
        baseUrl: 'http://localhost:3000',
        // These exercise the real LLM skill chain, not page capture — skip
        // 0.5 DOM grounding so they don't spawn a browser against a dead URL.
        noGround: true,
      },
    });

    expect(result.finalState).toBe('failed');
    expect(result.status).toBe('failed');
    expect(result.blockedReason).toContain('testType="visual"');
    expect(result.blockedReason).toContain('qaira snapshot capture');

    // Audit chain remains valid even on the rejection path.
    expect(auditLogger.verifyChain().valid).toBe(true);
  });

  it('emits the orchestrator event stream in the canonical order', async () => {
    llm.enqueue(
      { fromSchema: RequirementsIntakeOutput },
      { fromSchema: RiskScoreOutput },
      { fromSchema: DesignWebOutput },
      generatedWriteResponse(),
    );

    await orchestrator.startWorkflow({
      command: 'test',
      mode: 'TRUST',
      args: {
        cwd: tmpDir,
        description: 'user can submit the contact form',
        testType: 'web',
        baseUrl: 'http://localhost:3000',
        // These exercise the real LLM skill chain, not page capture — skip
        // 0.5 DOM grounding so they don't spawn a browser against a dead URL.
        noGround: true,
      },
      onEvent: (e) => events.push(e),
    });

    // First event always workflow_started; last always workflow_finished.
    expect(events[0]?.kind).toBe('workflow_started');
    expect(events.at(-1)?.kind).toBe('workflow_finished');

    // Exactly four skill_completed events (the four LLM-bearing skills).
    const skillCompletes = events.filter((e) => e.kind === 'skill_completed');
    expect(skillCompletes.length).toBe(4);
    expect(skillCompletes.map((e) => (e as { skillId: string }).skillId)).toEqual([
      'requirements.intake',
      'risk.score',
      'design.web',
      'write.web',
    ]);

    // Two gate_evaluated events (design + writing review stubs).
    const gates = events.filter((e) => e.kind === 'gate_evaluated');
    expect(gates.length).toBe(2);
    expect(gates.map((e) => (e as { gateType: string }).gateType)).toEqual([
      'design_review',
      'writing_review',
    ]);
  });
});

describe('integration: orchestrator failure modes (real skills)', () => {
  it('transitions to failed when a skill throws after exhausting retries', async () => {
    // Queue a hard auth failure for the very first call. SkillRunner only
    // retries `rate_limit` / `server_error` / `timeout` style — auth is
    // user-fault and surfaces immediately.
    llm.failNext({ kind: 'auth', message: 'invalid API key' });

    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'TRUST',
      args: {
        cwd: tmpDir,
        description: 'login flow',
        testType: 'web',
        baseUrl: 'http://localhost:3000',
        // These exercise the real LLM skill chain, not page capture — skip
        // 0.5 DOM grounding so they don't spawn a browser against a dead URL.
        noGround: true,
      },
    });

    expect(result.finalState).toBe('failed');
    expect(result.status).toBe('failed');
    expect(result.blockedReason).toContain('invalid API key');

    const names = eventNames(result.workflowId);
    expect(names).toContain('workflow.failed');

    // Hash chain still valid even on failure path.
    expect(auditLogger.verifyChain().valid).toBe(true);
  });
});
