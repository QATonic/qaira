import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Storage } from '../../../src/storage/db.js';

let s: Storage;
let logger: AuditLogger;
let workflowId: string;

beforeEach(() => {
  s = Storage.open(':memory:');
  workflowId = ulid();
  s.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-02T00:00:00Z', '2026-05-02T00:00:00Z');
  logger = new AuditLogger(s.db);
});

afterEach(() => {
  s.close();
});

const eventArb = fc.constantFrom(
  'workflow.created',
  'workflow.state_changed',
  'skill.invoked',
  'skill.completed',
  'gate.evaluated',
  'artifact.created',
);

const phaseArb = fc.constantFrom('REQUIREMENTS', 'DESIGN', 'WRITING', 'EXECUTION', 'SPECIALIZED');

const actorArb = fc.constantFrom('agent', 'human', 'system');

// Restrict payload to JSON-safe values; the canonicalizer drops `undefined`,
// and we don't want NaN/Infinity (not JSON-representable) skewing tests.
const payloadValueArb = fc.oneof(
  fc.string(),
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
  fc.array(fc.string(), { maxLength: 3 }),
);

const payloadArb = fc.dictionary(fc.string({ minLength: 1, maxLength: 8 }), payloadValueArb, {
  maxKeys: 5,
});
const nightly = process.env['QAIRA_NIGHTLY'] === '1';
const chainSequenceRuns = nightly ? 10_000 : 1000;
// Workspace test runners execute packages concurrently. On a loaded Windows
// host the 1k case can legitimately take just over 30s, while nightly runs do
// ten times the database setup and verification work. These bounds still catch
// a stuck property run without turning normal scheduler variance into a failure.
const chainPropertyTimeoutMs = nightly ? 600_000 : 90_000;

describe('AuditLogger property tests', () => {
  // BuildPlan W10-T1: "property-based tests for hash chain (1,000 random
  // sequences)". Each numRun generates a fresh sequence of 5–25 random
  // entries (different events/phases/payloads/actors), appends them, and
  // re-verifies. 1000 distinct sequences exercises canonicalization,
  // chain linkage, and JSON roundtrip variance well past any practical
  // input distribution we'd see in production.
  it(
    `${chainSequenceRuns} random sequences each produce a chain that verifies as valid`,
    () => {
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              phase: phaseArb,
              event: eventArb,
              actor: actorArb,
              payload: payloadArb,
            }),
            { minLength: 5, maxLength: 25 },
          ),
          (entries) => {
            // Fresh DB per sequence. ULIDs reused inside the workflow row
            // are fine because each :memory: db is independent.
            const localStorage = Storage.open(':memory:');
            localStorage.db
              .prepare(
                `INSERT INTO workflows
                (id, command, args_json, state, mode, status, created_at, updated_at)
               VALUES (?, 'test', '{}', 'created', 'LITE', 'running', ?, ?)`,
              )
              .run(workflowId, '2026-05-02T00:00:00Z', '2026-05-02T00:00:00Z');
            const localLogger = new AuditLogger(localStorage.db);

            for (const e of entries) {
              localLogger.append({
                workflowId,
                phase: e.phase,
                skillId: null,
                event: e.event,
                payload: e.payload,
                actor: e.actor,
              });
            }

            const result = localLogger.verifyChain();
            localStorage.close();
            return result.valid && result.totalChecked === entries.length;
          },
        ),
        // D7: nightly CI sets QAIRA_NIGHTLY=1 to crank to 10k runs.
        // Local + per-PR CI uses 1k. Both numbers complete in seconds
        // on a modern dev machine; 10k extends the upper bound of
        // detectable canonicalization bugs without paying for it on
        // every PR.
        { numRuns: chainSequenceRuns },
      );
    },
    chainPropertyTimeoutMs,
  );

  it('append + verify invariant on a single 1000-append run (per BuildPlan)', () => {
    const N = 1000;
    for (let i = 0; i < N; i++) {
      logger.append({
        workflowId,
        phase: 'EXECUTION',
        skillId: null,
        event: 'skill.invoked',
        payload: { i, marker: `entry-${i}` },
        actor: 'agent',
      });
    }
    const result = logger.verifyChain();
    expect(result.valid).toBe(true);
    expect(result.totalChecked).toBe(N);
  });

  it('mutating a random entry consistently breaks the chain at that entry', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 5, max: 30 }),
        fc.integer({ min: 0, max: 4 }),
        (chainLength, mutateOffset) => {
          const localStorage = Storage.open(':memory:');
          localStorage.db
            .prepare(
              `INSERT INTO workflows
                (id, command, args_json, state, mode, status, created_at, updated_at)
               VALUES (?, 'test', '{}', 'created', 'LITE', 'running', ?, ?)`,
            )
            .run(workflowId, '2026-05-02T00:00:00Z', '2026-05-02T00:00:00Z');
          const localLogger = new AuditLogger(localStorage.db);

          const ids: string[] = [];
          for (let i = 0; i < chainLength; i++) {
            ids.push(
              localLogger.append({
                workflowId,
                phase: 'DESIGN',
                skillId: null,
                event: 'skill.invoked',
                payload: { i },
                actor: 'agent',
              }).id,
            );
          }

          // Tamper with the entry at the chosen offset (clamped within range).
          const target = ids[mutateOffset % ids.length];
          if (target === undefined) return false;
          localStorage.db.exec('DROP TRIGGER audit_log_no_update;');
          localStorage.db
            .prepare('UPDATE audit_log SET payload_json = \'{"tampered":true}\' WHERE id = ?')
            .run(target);

          const result = localLogger.verifyChain();
          localStorage.close();

          // The chain must report invalid AND the brokenAt must be the
          // tampered entry (the first place verification diverges).
          return (
            result.valid === false &&
            result.brokenAt === target &&
            typeof result.reason === 'string'
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  // Third property: every appended entry's hash uniquely depends on its
  // payload content. If two entries have the same payload+phase+event+
  // actor at consecutive positions, their hashes MUST still differ
  // (because prevHash differs). This catches a class of canonicalization
  // bugs where the hash collapses to identical values for repeated work.
  it('consecutive identical payloads produce distinct hashes (prev_hash linkage)', () => {
    fc.assert(
      fc.property(
        fc.record({
          phase: phaseArb,
          event: eventArb,
          actor: actorArb,
          payload: payloadArb,
        }),
        fc.integer({ min: 2, max: 20 }),
        (entry, count) => {
          const localStorage = Storage.open(':memory:');
          localStorage.db
            .prepare(
              `INSERT INTO workflows
                (id, command, args_json, state, mode, status, created_at, updated_at)
               VALUES (?, 'test', '{}', 'created', 'LITE', 'running', ?, ?)`,
            )
            .run(workflowId, '2026-05-02T00:00:00Z', '2026-05-02T00:00:00Z');
          const localLogger = new AuditLogger(localStorage.db);

          const hashes = new Set<string>();
          for (let i = 0; i < count; i++) {
            const e = localLogger.append({
              workflowId,
              phase: entry.phase,
              skillId: null,
              event: entry.event,
              payload: entry.payload,
              actor: entry.actor,
            });
            hashes.add(e.hash);
          }

          const allDistinct = hashes.size === count;
          const verified = localLogger.verifyChain();
          localStorage.close();
          return allDistinct && verified.valid;
        },
      ),
      { numRuns: 50 },
    );
  });
});
