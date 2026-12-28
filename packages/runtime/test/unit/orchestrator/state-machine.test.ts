import { describe, expect, it } from 'vitest';
import { WorkflowState, type Phase } from '@qaira/shared';
import {
  STATE_TRANSITIONS,
  TERMINAL_STATES,
  isTerminal,
  isValidTransition,
  phaseForState,
} from '../../../src/orchestrator/state-machine.js';

describe('Orchestrator state machine — adjacency table', () => {
  it('declares an entry for every WorkflowState enum member', () => {
    const enumValues = WorkflowState.options;
    const tableKeys = Object.keys(STATE_TRANSITIONS).sort();
    expect(tableKeys).toEqual([...enumValues].sort());
  });

  it('lists only valid WorkflowState values as transition targets', () => {
    const validStates = new Set(WorkflowState.options);
    for (const [from, targets] of Object.entries(STATE_TRANSITIONS)) {
      for (const to of targets) {
        expect(
          validStates.has(to),
          `STATE_TRANSITIONS[${from}] contains unknown target "${to}"`,
        ).toBe(true);
      }
    }
  });

  it('terminal states have no outgoing edges', () => {
    expect(STATE_TRANSITIONS.completed).toEqual([]);
    expect(STATE_TRANSITIONS.failed).toEqual([]);
    expect(STATE_TRANSITIONS.cancelled).toEqual([]);
  });

  it('every non-terminal state can transition to failed and cancelled', () => {
    for (const state of WorkflowState.options) {
      if (TERMINAL_STATES.has(state)) continue;
      expect(STATE_TRANSITIONS[state], `non-terminal "${state}" missing 'failed' edge`).toContain(
        'failed',
      );
      expect(
        STATE_TRANSITIONS[state],
        `non-terminal "${state}" missing 'cancelled' edge`,
      ).toContain('cancelled');
    }
  });

  it('matches the canonical FSM happy path (post-A1 doc fix)', () => {
    // The chain prescribed by Architecture §5 + DataSchemas §2.1 (A1).
    expect(STATE_TRANSITIONS.created).toContain('requirements_intake');
    expect(STATE_TRANSITIONS.requirements_intake).toContain('risk_scoring');
    expect(STATE_TRANSITIONS.risk_scoring).toContain('design');
    expect(STATE_TRANSITIONS.design).toContain('design_gate');
    expect(STATE_TRANSITIONS.design_gate).toContain('writing');
    // design_gate may also loop back to design on rejection.
    expect(STATE_TRANSITIONS.design_gate).toContain('design');
    expect(STATE_TRANSITIONS.writing).toContain('writing_gate');
    expect(STATE_TRANSITIONS.writing_gate).toContain('ready_to_run');
    expect(STATE_TRANSITIONS.writing_gate).toContain('writing');
    expect(STATE_TRANSITIONS.ready_to_run).toContain('running');
    expect(STATE_TRANSITIONS.ready_to_run).toContain('completed');
    expect(STATE_TRANSITIONS.running).toContain('classifying');
    expect(STATE_TRANSITIONS.classifying).toContain('healing');
    expect(STATE_TRANSITIONS.classifying).toContain('defect_triage');
    expect(STATE_TRANSITIONS.classifying).toContain('completed');
    expect(STATE_TRANSITIONS.healing).toContain('running');
    expect(STATE_TRANSITIONS.healing).toContain('completed');
    expect(STATE_TRANSITIONS.defect_triage).toContain('completed');
  });
});

describe('isTerminal', () => {
  it('returns true for completed/failed/cancelled', () => {
    expect(isTerminal('completed')).toBe(true);
    expect(isTerminal('failed')).toBe(true);
    expect(isTerminal('cancelled')).toBe(true);
  });

  it('returns false for every non-terminal state', () => {
    for (const state of WorkflowState.options) {
      if (state === 'completed' || state === 'failed' || state === 'cancelled') continue;
      expect(isTerminal(state)).toBe(false);
    }
  });
});

describe('isValidTransition', () => {
  it('approves declared edges', () => {
    expect(isValidTransition('created', 'requirements_intake')).toBe(true);
    expect(isValidTransition('design_gate', 'design')).toBe(true); // loop-back
    expect(isValidTransition('ready_to_run', 'running')).toBe(true);
    expect(isValidTransition('healing', 'running')).toBe(true);
  });

  it('rejects undeclared edges', () => {
    expect(isValidTransition('created', 'design')).toBe(false);
    expect(isValidTransition('completed', 'created')).toBe(false);
    expect(isValidTransition('writing', 'classifying')).toBe(false);
    expect(isValidTransition('design', 'completed')).toBe(false);
  });

  it('rejects all outgoing edges from terminal states', () => {
    for (const terminal of ['completed', 'failed', 'cancelled'] as const) {
      for (const target of WorkflowState.options) {
        expect(
          isValidTransition(terminal, target),
          `terminal "${terminal}" should not allow transition to "${target}"`,
        ).toBe(false);
      }
    }
  });
});

describe('phaseForState', () => {
  it('maps every WorkflowState to a Phase (no unhandled cases)', () => {
    for (const state of WorkflowState.options) {
      const phase: Phase = phaseForState(state);
      expect(typeof phase).toBe('string');
      expect(phase.length).toBeGreaterThan(0);
    }
  });

  it('groups states under the right v4-framework phase', () => {
    expect(phaseForState('created')).toBe('ORCHESTRATION');
    expect(phaseForState('completed')).toBe('ORCHESTRATION');
    expect(phaseForState('failed')).toBe('ORCHESTRATION');
    expect(phaseForState('cancelled')).toBe('ORCHESTRATION');

    expect(phaseForState('requirements_intake')).toBe('REQUIREMENTS');
    expect(phaseForState('risk_scoring')).toBe('REQUIREMENTS');

    expect(phaseForState('design')).toBe('DESIGN');
    expect(phaseForState('design_gate')).toBe('DESIGN');

    expect(phaseForState('writing')).toBe('WRITING');
    expect(phaseForState('writing_gate')).toBe('WRITING');

    expect(phaseForState('ready_to_run')).toBe('EXECUTION');
    expect(phaseForState('running')).toBe('EXECUTION');
    expect(phaseForState('classifying')).toBe('EXECUTION');
    expect(phaseForState('healing')).toBe('EXECUTION');
    expect(phaseForState('defect_triage')).toBe('EXECUTION');
  });
});
