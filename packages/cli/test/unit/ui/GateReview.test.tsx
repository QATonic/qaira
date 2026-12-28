import { describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import React from 'react';
import type { Gate } from '@qaira/shared';
import { dispatchGateKeypress, GateReview } from '../../../src/ui/GateReview.js';

function gate(overrides: Partial<Gate> = {}): Gate {
  return {
    id: '01GATE0000000000000000000',
    workflowId: '01WORKFLOW0000000000000000',
    gateType: 'design_review',
    skillId: 'design.web',
    riskLevel: 'HIGH',
    confidence: 0.82,
    requiredAction: 'review',
    payload: {},
    status: 'pending',
    resolvedBy: null,
    resolvedAt: null,
    createdAt: '2026-08-23T00:00:00.000Z',
    ...overrides,
  };
}

describe('GateReview rendering', () => {
  it('renders the empty state', () => {
    const { lastFrame } = render(<GateReview gates={[]} onDecide={() => {}} onExit={() => {}} />);
    expect(lastFrame()).toContain('No pending gates');
  });

  it('renders design metadata, confidence, reasoning, and shortcuts', () => {
    const { lastFrame } = render(
      <GateReview
        gates={[
          gate({
            riskLevel: 'CRITICAL',
            payload: {
              featureName: 'checkout',
              suiteName: 'purchase flow',
              scenarioCount: 4,
              reasoning: 'Payment behavior changed at a trust boundary.',
            },
          }),
        ]}
        onDecide={() => {}}
        onExit={() => {}}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('design_review');
    expect(frame).toContain('Risk: CRITICAL');
    expect(frame).toContain('Confidence: 0.82');
    expect(frame).toContain('feature: checkout');
    expect(frame).toContain('suite: purchase flow');
    expect(frame).toContain('scenarios: 4');
    expect(frame).toContain('Payment behavior changed');
    expect(frame).toContain('[a]pprove');
  });

  it('renders writing metadata and truncates long reasoning', () => {
    const reasoning = 'x'.repeat(260);
    const { lastFrame } = render(
      <GateReview
        gates={[
          gate({
            gateType: 'writing_review',
            riskLevel: 'MEDIUM',
            skillId: 'write.web',
            payload: { fileCount: 2, qairaMdSuggestionCount: 3, reasoning },
          }),
        ]}
        onDecide={() => {}}
        onExit={() => {}}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('files: 2');
    expect(frame).toContain('review notes: 3');
    expect(frame.replace(/\s/g, '')).toContain(`${'x'.repeat(240)}…`);
  });

  it.each(['HIGH', 'LOW'] as const)(
    'renders %s risk gates without optional preview data',
    (risk) => {
      const { lastFrame } = render(
        <GateReview
          gates={[gate({ riskLevel: risk, payload: { reasoning: null } })]}
          onDecide={() => {}}
          onExit={() => {}}
        />,
      );
      expect(lastFrame()).toContain(`Risk: ${risk}`);
    },
  );

  it('walks multiple decisions and exits when the queue is complete', async () => {
    const onDecide = vi.fn();
    const onExit = vi.fn();
    const { stdin, lastFrame } = render(
      <GateReview
        gates={[gate(), gate({ id: '01GATE0000000000000000001', gateType: 'writing_review' })]}
        onDecide={onDecide}
        onExit={onExit}
      />,
    );
    await vi.waitFor(() => expect(stdin.listenerCount('readable')).toBeGreaterThan(0));
    await new Promise<void>((resolve) => setImmediate(resolve));
    stdin.write('r');
    await vi.waitFor(() => {
      expect(onDecide).toHaveBeenCalledTimes(1);
      expect(lastFrame()).toContain('(2/2)');
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    stdin.write('s');
    await vi.waitFor(() => {
      expect(onDecide.mock.calls.map((call) => call[1])).toEqual(['reject', 'skip']);
      expect(onExit).toHaveBeenCalledWith('completed');
    });
  });

  it('exits without deciding when the user quits', async () => {
    const onDecide = vi.fn();
    const onExit = vi.fn();
    const { stdin } = render(<GateReview gates={[gate()]} onDecide={onDecide} onExit={onExit} />);
    await vi.waitFor(() => expect(stdin.listenerCount('readable')).toBeGreaterThan(0));
    await new Promise<void>((resolve) => setImmediate(resolve));
    stdin.write('q');
    await vi.waitFor(() => {
      expect(onDecide).not.toHaveBeenCalled();
      expect(onExit).toHaveBeenCalledWith('quit');
    });
  });
});

describe('dispatchGateKeypress', () => {
  it.each([
    ['a', { kind: 'decide', action: 'approve' }],
    ['R', { kind: 'decide', action: 'reject' }],
    ['s', { kind: 'decide', action: 'skip' }],
    ['q', { kind: 'quit' }],
  ] as const)('maps %s to its review intent', (input, expected) => {
    expect(dispatchGateKeypress(input)).toEqual(expected);
  });

  it('maps Ctrl-C to quit and ignores unrelated input', () => {
    expect(dispatchGateKeypress('c', true)).toEqual({ kind: 'quit' });
    expect(dispatchGateKeypress('c')).toEqual({ kind: 'ignore' });
    expect(dispatchGateKeypress('')).toEqual({ kind: 'ignore' });
  });
});
