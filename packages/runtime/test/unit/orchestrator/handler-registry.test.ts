/**
 * Regression test for A3 (orchestrator state-handlers split).
 *
 * After splitting the 665-line state-handlers.ts into a directory, the
 * highest-blast-radius failure mode is "a handler got moved out of
 * the registry by accident." This test enumerates every WorkflowState
 * and asserts a handler is registered, so the symptom would surface
 * loudly + immediately rather than at runtime when a workflow lands
 * in the orphaned state.
 */
import { describe, expect, it } from 'vitest';
import { WorkflowState } from '@qaira/shared';
import { STATE_HANDLERS } from '../../../src/orchestrator/state-handlers/index.js';

describe('STATE_HANDLERS registry — exhaustive coverage', () => {
  it('every WorkflowState has a registered handler', () => {
    const stateNames = WorkflowState.options;
    for (const s of stateNames) {
      expect(
        STATE_HANDLERS[s],
        `STATE_HANDLERS missing entry for "${s}" — likely dropped during the A3 split`,
      ).toBeDefined();
      expect(typeof STATE_HANDLERS[s]).toBe('function');
    }
  });

  it('terminal states have handlers that resolve to nextState=null', async () => {
    // Synthetic deps suffice — terminal handlers don't touch any of them.

    const deps = {} as any;
    for (const s of ['completed', 'failed', 'cancelled'] as const) {
      const r = await STATE_HANDLERS[s](deps);
      expect(r.nextState).toBeNull();
    }
  });

  it('the registry is the same shape as the WorkflowState enum (no extras)', () => {
    const stateNames = new Set(WorkflowState.options as string[]);
    const handlerKeys = new Set(Object.keys(STATE_HANDLERS));
    expect(handlerKeys).toEqual(stateNames);
  });
});
