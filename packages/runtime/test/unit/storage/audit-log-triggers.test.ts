import { describe, expect, it } from 'vitest';
import { Storage } from '../../../src/storage/db.js';

function freshStorage(): Storage {
  return Storage.open(':memory:');
}

function insertWorkflow(s: Storage, id: string): void {
  s.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'created', 'LITE', 'running', '2026-05-02T00:00:00Z', '2026-05-02T00:00:00Z')`,
    )
    .run(id);
}

function insertAudit(s: Storage, id: string, workflowId: string): void {
  s.db
    .prepare(
      `INSERT INTO audit_log
        (id, workflow_id, phase, skill_id, event, payload_json,
         model_call_json, prev_hash, hash, timestamp, actor, actor_id)
       VALUES (?, ?, 'DESIGN', NULL, 'workflow.created', '{}', NULL,
        ${"'" + '0'.repeat(64) + "'"}, 'a${'b'.repeat(63)}', '2026-05-02T00:00:00Z', 'system', NULL)`,
    )
    .run(id, workflowId);
}

describe('audit_log immutability triggers', () => {
  it('INSERT is allowed', () => {
    const s = freshStorage();
    insertWorkflow(s, '01W');
    expect(() => insertAudit(s, '01A', '01W')).not.toThrow();

    const count = (
      s.db.prepare('SELECT COUNT(*) as count FROM audit_log').get() as { count: number }
    ).count;
    expect(count).toBe(1);
    s.close();
  });

  it('UPDATE is rejected by trigger with the documented message', () => {
    const s = freshStorage();
    insertWorkflow(s, '01W');
    insertAudit(s, '01A', '01W');

    expect(() =>
      s.db.prepare('UPDATE audit_log SET payload_json = \'{"x":1}\' WHERE id = ?').run('01A'),
    ).toThrowError(/audit_log is append-only/);
    s.close();
  });

  it('DELETE is rejected by trigger', () => {
    const s = freshStorage();
    insertWorkflow(s, '01W');
    insertAudit(s, '01A', '01W');

    expect(() => s.db.prepare('DELETE FROM audit_log WHERE id = ?').run('01A')).toThrowError(
      /audit_log is append-only/,
    );

    const count = (
      s.db.prepare('SELECT COUNT(*) as count FROM audit_log').get() as { count: number }
    ).count;
    expect(count).toBe(1);
    s.close();
  });
});
