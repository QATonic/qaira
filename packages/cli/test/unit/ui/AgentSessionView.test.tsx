/**
 * Qaira 0.2 ticket A7: the interactive agent session — state, keys, slash
 * commands and the Ink view.
 */
import { render } from 'ink-testing-library';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent, PermissionRequest, PromptAnswer, ToolCallReport } from '@qaira/runtime';
import {
  cleanForTerminal,
  dispatchKey,
  PROMPT_GUARD_MS,
  initialState,
  parseSlash,
  reduce,
  type SessionState,
} from '../../../src/agent/interactive-state.js';
import { AgentSessionView, type AgentBridge } from '../../../src/ui/AgentSessionView.js';

function report(over: Partial<ToolCallReport> = {}): ToolCallReport {
  return {
    toolCallId: 't1',
    tool: 'run_tests',
    summary: 'Run tests/checkout.spec.ts',
    outcome: 'ok',
    result: { content: '3 passed' },
    durationMs: 10,
    ...over,
  } as ToolCallReport;
}

function apply(events: AgentEvent[], state: SessionState = initialState): SessionState {
  return events.reduce((s, event) => reduce(s, { type: 'agent', event }), state);
}

const request: PermissionRequest = {
  tool: 'generate_tests',
  permission: 'write',
  input: {},
  summary: 'Write tests for "checkout"',
  preview: 'line 1\nline 2',
};

describe('interactive session state', () => {
  it('streams text, commits it before a tool line, and updates the tool line in place', () => {
    let s = reduce(initialState, { type: 'submit', text: 'run checkout' });
    expect(s.busy).toBe(true);
    s = apply(
      [
        { type: 'text_delta', text: 'Running ' },
        { type: 'text_delta', text: 'the suite.' },
      ],
      s,
    );
    expect(s.streaming).toBe('Running the suite.');
    s = apply([{ type: 'tool_call', toolCallId: 't1', tool: 'run_tests', input: {} }], s);
    expect(s.streaming).toBe('');
    expect(s.items.map((i) => [i.kind, i.text, i.status])).toEqual([
      ['user', 'run checkout', undefined],
      ['assistant', 'Running the suite.', undefined],
      ['tool', 'run_tests', 'running'],
    ]);
    s = apply([{ type: 'tool_result', report: report() }], s);
    expect(s.items[2]).toMatchObject({ text: 'Run tests/checkout.spec.ts', status: 'ok' });
  });

  it('shows why a tool failed or was refused', () => {
    let s = apply([{ type: 'tool_call', toolCallId: 't1', tool: 'run_tests', input: {} }]);
    s = apply(
      [
        {
          type: 'tool_result',
          report: report({
            outcome: 'denied',
            result: { content: 'The user declined.\nmore', isError: true },
          }),
        },
      ],
      s,
    );
    expect(s.items[0]).toMatchObject({
      status: 'denied',
      text: 'Run tests/checkout.spec.ts — The user declined.',
    });
  });

  it('ends a turn: commits text, goes idle, and explains a stop that is not end_turn', () => {
    let s = reduce(initialState, { type: 'submit', text: 'go' });
    s = apply(
      [
        { type: 'text_delta', text: 'Partial' },
        {
          type: 'turn_finished',
          result: {
            stopReason: 'budget',
            text: 'Partial',
            steps: 3,
            toolCalls: [],
            costUsdCents: 300,
            detail: 'The session budget of $3.00 is used up.',
          },
        },
      ],
      s,
    );
    expect(s.busy).toBe(false);
    expect(s.items.slice(-2).map((i) => [i.kind, i.text])).toEqual([
      ['assistant', 'Partial'],
      ['notice', 'The session budget of $3.00 is used up.'],
    ]);
  });

  it('tracks the session cost from model calls', () => {
    const s = apply([{ type: 'model_call', model: 'm', costUsdCents: 4, sessionCostUsdCents: 12 }]);
    expect(s.costUsdCents).toBe(12);
  });

  it('parses slash commands', () => {
    expect(parseSlash('/help')).toEqual({ kind: 'help' });
    expect(parseSlash('  /quit ')).toEqual({ kind: 'exit' });
    expect(parseSlash('/frobnicate')).toEqual({ kind: 'unknown', name: 'frobnicate' });
    expect(parseSlash('run /tests')).toBeNull();
  });
});

describe('interactive session keys', () => {
  const idle = initialState;
  const busy = { ...initialState, busy: true };
  const typed = { ...initialState, input: 'abc' };
  const prompting = { ...initialState, busy: true, prompt: request };

  it('edits, submits and ignores an empty line', () => {
    expect(dispatchKey(typed, 'd', {})).toEqual({ kind: 'edit', value: 'abcd' });
    expect(dispatchKey(typed, '', { backspace: true })).toEqual({ kind: 'edit', value: 'ab' });
    expect(dispatchKey(typed, '', { return: true })).toEqual({ kind: 'submit', text: 'abc' });
    expect(dispatchKey(idle, '', { return: true })).toEqual({ kind: 'ignore' });
    expect(dispatchKey(typed, 'x\ny', {})).toEqual({ kind: 'edit', value: 'abcx y' });
  });

  it('Ctrl+C stops a turn, clears a line, or quits; Ctrl+D quits only on an empty idle line', () => {
    expect(dispatchKey(busy, 'c', { ctrl: true })).toEqual({ kind: 'cancel_turn' });
    expect(dispatchKey(typed, 'c', { ctrl: true })).toEqual({ kind: 'edit', value: '' });
    expect(dispatchKey(idle, 'c', { ctrl: true })).toEqual({ kind: 'exit' });
    expect(dispatchKey(idle, 'd', { ctrl: true })).toEqual({ kind: 'exit' });
    expect(dispatchKey(typed, 'd', { ctrl: true })).toEqual({ kind: 'ignore' });
    expect(dispatchKey(busy, '', { return: true })).toEqual({ kind: 'ignore' });
  });

  it('offers no session grant for external actions and ignores keys right after a prompt', () => {
    const external = {
      ...initialState,
      busy: true,
      prompt: { ...request, permission: 'external' as const },
    };
    expect(dispatchKey(external, 's', {})).toEqual({ kind: 'ignore' });
    expect(dispatchKey(external, 'a', {})).toEqual({ kind: 'answer', answer: 'allow_once' });
    const fresh = { ...initialState, busy: true, prompt: request, promptAt: 1_000 };
    expect(dispatchKey(fresh, 'a', {}, 1_100)).toEqual({ kind: 'ignore' });
    expect(dispatchKey(fresh, 'c', { ctrl: true }, 1_100)).toEqual({
      kind: 'answer',
      answer: 'deny',
    });
    expect(dispatchKey(fresh, 'a', {}, 1_000 + PROMPT_GUARD_MS)).toEqual({
      kind: 'answer',
      answer: 'allow_once',
    });
  });

  it('strips terminal control sequences from model and app text', () => {
    expect(cleanForTerminal('ok\u001b[8mhidden\u001b[0m\r\nnext\tcol\u0007')).toBe(
      'okhidden\nnext\tcol',
    );
    const s = reduce(initialState, {
      type: 'agent',
      event: { type: 'text_delta', text: 'a\u001b]0;title\u0007b' },
    });
    expect(s.streaming).toBe('ab');
  });

  it('answers a permission prompt; Ctrl+C and Esc deny', () => {
    expect(dispatchKey(prompting, 'a', {})).toEqual({ kind: 'answer', answer: 'allow_once' });
    expect(dispatchKey(prompting, 'S', {})).toEqual({ kind: 'answer', answer: 'allow_session' });
    expect(dispatchKey(prompting, 'd', {})).toEqual({ kind: 'answer', answer: 'deny' });
    expect(dispatchKey(prompting, 'c', { ctrl: true })).toEqual({ kind: 'answer', answer: 'deny' });
    expect(dispatchKey(prompting, '', { escape: true })).toEqual({
      kind: 'answer',
      answer: 'deny',
    });
    expect(dispatchKey(prompting, 'v', {})).toEqual({ kind: 'toggle_preview' });
    expect(dispatchKey(prompting, 'x', {})).toEqual({ kind: 'ignore' });
  });
});

/** A fake session the test drives by hand. */
function fakeBridge(): AgentBridge & {
  emit: (event: AgentEvent) => void;
  prompt: (r: PermissionRequest) => Promise<PromptAnswer>;
  notice: (text: string) => void;
  sent: string[];
} {
  let handlers: Parameters<AgentBridge['connect']>[0] | null = null;
  const sent: string[] = [];
  return {
    sent,
    connect: (h) => {
      handlers = h;
    },
    send: (text) => {
      sent.push(text);
      return new Promise(() => {});
    },
    reset: vi.fn(),
    costUsdCents: () => 42,
    emit: (event) => handlers!.onEvent(event),
    prompt: (r) => new Promise((resolve) => handlers!.onPrompt(r, resolve)),
    notice: (text) => handlers!.onNotice(text),
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

function view(
  bridge: AgentBridge,
  onExit = (): void => {},
  extra: { resumed?: { messages: number; lastRequest?: string } } = {},
): ReturnType<typeof render> {
  return render(
    <AgentSessionView
      {...extra}
      bridge={bridge}
      workflowId="01RUN"
      sessionId="01SESSION"
      mode="LITE"
      model="claude-sonnet-5-5"
      project="shop"
      budgetUsdCents={300}
      version="0.2.0"
      onExit={onExit}
    />,
  );
}

describe('AgentSessionView', () => {
  it('shows the banner and status line', () => {
    const { lastFrame } = view(fakeBridge());
    const frame = lastFrame()!;
    expect(frame).toContain('Qaira 0.2.0 · shop');
    expect(frame).toContain('Session 01SESSION · LITE mode · claude-sonnet-5-5');
    expect(frame).toContain('LITE · claude-sonnet-5-5 · $0.00 · /help');
  });

  it('sends a typed message and renders streamed text and tool lines', async () => {
    const bridge = fakeBridge();
    const { stdin, lastFrame } = view(bridge);
    await tick();
    stdin.write('run checkout');
    await tick();
    stdin.write('\r');
    await tick();
    expect(bridge.sent).toEqual(['run checkout']);
    expect(lastFrame()).toContain('Working… Ctrl+C to stop');
    bridge.emit({ type: 'text_delta', text: 'Running it.' });
    bridge.emit({ type: 'tool_call', toolCallId: 't1', tool: 'run_tests', input: {} });
    await tick();
    expect(lastFrame()).toContain('● run_tests');
    bridge.emit({ type: 'tool_result', report: report() });
    await tick();
    expect(lastFrame()).toContain('✓ Run tests/checkout.spec.ts');
    expect(lastFrame()).toContain('Running it.');
  });

  it('asks permission and returns the answer', async () => {
    const bridge = fakeBridge();
    const { stdin, lastFrame } = view(bridge);
    await tick();
    const answer = bridge.prompt(request);
    await tick();
    expect(lastFrame()).toContain('Allow this?');
    expect(lastFrame()).toContain('Write tests for "checkout"');
    expect(lastFrame()).toContain('allow this tool for this session');
    // A key typed for the input line as the prompt appears does not answer it.
    stdin.write('a');
    await tick();
    expect(lastFrame()).toContain('Allow this?');
    await new Promise((resolve) => setTimeout(resolve, PROMPT_GUARD_MS));
    stdin.write('v');
    await tick();
    expect(lastFrame()).toContain('line 2');
    stdin.write('s');
    await expect(answer).resolves.toEqual({ kind: 'allow_session' });
    await tick();
    expect(lastFrame()).not.toContain('Allow this?');
  });

  it('runs slash commands without calling the model', async () => {
    const bridge = fakeBridge();
    const onExit = vi.fn();
    const { stdin, lastFrame } = view(bridge, onExit);
    await tick();
    for (const command of ['/cost', '/clear', '/nope']) {
      stdin.write(command);
      await tick();
      stdin.write('\r');
      await tick();
    }
    expect(bridge.sent).toEqual([]);
    expect(bridge.reset).toHaveBeenCalledOnce();
    const frame = lastFrame()!;
    expect(frame).toContain('Spent $0.42 of the $3.00 session budget.');
    expect(frame).toContain('Started a new conversation.');
    expect(frame).toContain('Unknown command /nope.');
    stdin.write('/exit');
    await tick();
    stdin.write('\r');
    await tick();
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('shows a resumed session, /history and notices from the session', async () => {
    const bridge = fakeBridge();
    const { stdin, lastFrame } = view(bridge, () => {}, {
      resumed: { messages: 4, lastRequest: 'run the checkout\n tests' },
    });
    expect(lastFrame()).toContain(
      'Continuing: 4 earlier messages; last request "run the checkout tests".',
    );
    await tick();
    stdin.write('/history');
    await tick();
    stdin.write('\r');
    await tick();
    expect(lastFrame()).toContain('resume it later with qaira --resume 01SESSION');
    expect(lastFrame()).toContain('qaira history --workflow 01RUN');
    bridge.notice('Could not save the session transcript');
    await tick();
    expect(lastFrame()).toContain('Could not save the session transcript');
  });
});
