/**
 * Ink TUI for the interactive agent session (`qaira`, Qaira 0.2): the
 * transcript, streamed answers, tool lines, permission prompts and the input
 * line. State and key handling live in `agent/interactive-state.ts`; the
 * session itself is reached through an `AgentBridge`, so tests drive this
 * view with a fake.
 */
import { Box, Static, Text, useApp, useInput } from 'ink';
import React, { useCallback, useEffect, useReducer, useRef } from 'react';
import type { AgentEvent, PermissionRequest, PromptAnswer } from '@qaira/runtime';
import {
  cleanForTerminal,
  dispatchKey,
  HELP_TEXT,
  initialState,
  parseSlash,
  reduce,
  type SessionState,
  type TranscriptItem,
} from '../agent/interactive-state.js';

/** What the view needs from the running session. */
export interface AgentBridge {
  /** Called once the view is mounted; events and prompts arrive through it. */
  connect(handlers: {
    onEvent: (event: AgentEvent) => void;
    onPrompt: (request: PermissionRequest, answer: (a: PromptAnswer) => void) => void;
    /** Something the user should know that is not part of a turn. */
    onNotice: (text: string) => void;
  }): void;
  send(text: string, signal: AbortSignal): Promise<unknown>;
  /** Forget the conversation (`/clear`). */
  reset(): void;
  costUsdCents(): number;
}

export interface AgentSessionViewProps {
  bridge: AgentBridge;
  workflowId: string;
  /** The saved session (its first workflow id); differs from `workflowId` after a resume. */
  sessionId: string;
  /** Set when continuing a saved session. */
  resumed?: { messages: number; lastRequest?: string };
  mode: string;
  model: string;
  project: string;
  budgetUsdCents: number;
  version: string;
  onExit: () => void;
}

const PREVIEW_LINES = 30;

function oneLine(text: string, max = 80): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

const TOOL_MARK: Record<string, { mark: string; color: string }> = {
  running: { mark: '●', color: 'cyan' },
  ok: { mark: '✓', color: 'green' },
  error: { mark: '✗', color: 'red' },
  denied: { mark: '⊘', color: 'yellow' },
  cancelled: { mark: '⊘', color: 'gray' },
};

function Item({ item }: { item: TranscriptItem }): React.ReactElement {
  switch (item.kind) {
    case 'user':
      return (
        <Box marginTop={1}>
          <Text color="magenta">› </Text>
          <Text bold>{item.text}</Text>
        </Box>
      );
    case 'assistant':
      return (
        <Box marginTop={1}>
          <Text>{item.text}</Text>
        </Box>
      );
    case 'tool': {
      const m = TOOL_MARK[item.status ?? 'running']!;
      return (
        <Box>
          <Text color={m.color}>{`  ${m.mark} `}</Text>
          <Text dimColor={item.status === 'ok'}>{item.text}</Text>
        </Box>
      );
    }
    case 'notice':
      return <Text color="gray">{item.text}</Text>;
    case 'error':
      return <Text color="red">{item.text}</Text>;
  }
}

function PermissionPanel({
  request,
  showPreview,
}: {
  request: PermissionRequest;
  showPreview: boolean;
}): React.ReactElement {
  const preview =
    request.preview !== undefined ? cleanForTerminal(request.preview).split('\n') : [];
  const sessionGrant = request.permission !== 'external';
  const shown = preview.slice(0, PREVIEW_LINES);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1} marginTop={1}>
      <Text bold>Allow this?</Text>
      <Text>{cleanForTerminal(request.summary)}</Text>
      <Text color="gray">{`${request.tool} · ${request.permission}`}</Text>
      {showPreview && shown.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          {shown.map((line, i) => (
            <Text key={i} color="gray">
              {line}
            </Text>
          ))}
          {preview.length > PREVIEW_LINES ? (
            <Text color="gray">{`… ${preview.length - PREVIEW_LINES} more lines`}</Text>
          ) : null}
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text>
          <Text color="green">a</Text> allow once
          {sessionGrant ? (
            <Text>
              {' '}
              · <Text color="green">s</Text> allow{' '}
              {request.grantScope !== undefined
                ? cleanForTerminal(request.grantScope)
                : 'this tool'}{' '}
              for this session
            </Text>
          ) : null}{' '}
          · <Text color="red">d</Text> deny
          {preview.length > 0 ? (
            <Text>
              {' '}
              · <Text color="cyan">v</Text> {showPreview ? 'hide' : 'show'} details
            </Text>
          ) : null}
        </Text>
      </Box>
    </Box>
  );
}

/** Items before the first running tool are final and go to `<Static>`. */
function splitFinal(state: SessionState): [TranscriptItem[], TranscriptItem[]] {
  const firstLive = state.items.findIndex((i) => i.kind === 'tool' && i.status === 'running');
  return firstLive === -1
    ? [state.items, []]
    : [state.items.slice(0, firstLive), state.items.slice(firstLive)];
}

export function AgentSessionView(props: AgentSessionViewProps): React.ReactElement {
  const { bridge } = props;
  const app = useApp();
  const [state, dispatch] = useReducer(reduce, initialState, (s) =>
    reduce(s, {
      type: 'notice',
      text:
        `Qaira ${props.version} · ${props.project}\n` +
        `Session ${props.sessionId} · ${props.mode} mode · ${props.model}\n` +
        (props.resumed !== undefined
          ? `Continuing: ${props.resumed.messages} earlier messages` +
            (props.resumed.lastRequest !== undefined
              ? `; last request "${oneLine(props.resumed.lastRequest)}".`
              : '.')
          : 'Ask for QA work in plain words. /help for commands.'),
    }),
  );
  const turn = useRef<AbortController | null>(null);
  const answer = useRef<((a: PromptAnswer) => void) | null>(null);
  // useInput's handler sees the state of the render it was created in.
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    bridge.connect({
      onEvent: (event) => dispatch({ type: 'agent', event }),
      onPrompt: (request, resolve) => {
        answer.current = resolve;
        dispatch({ type: 'prompt', request, at: Date.now() });
      },
      onNotice: (text) => dispatch({ type: 'notice', text, error: true }),
    });
  }, [bridge]);

  const exit = useCallback(() => {
    turn.current?.abort();
    answer.current?.({ kind: 'deny', reason: 'The session ended.' });
    props.onExit();
    app.exit();
  }, [app, props]);

  const runSlash = (text: string): boolean => {
    const slash = parseSlash(text);
    if (slash === null) return false;
    dispatch({ type: 'input', value: '' });
    switch (slash.kind) {
      case 'help':
        dispatch({ type: 'notice', text: HELP_TEXT });
        break;
      case 'cost':
        dispatch({
          type: 'notice',
          text: `Spent ${dollars(bridge.costUsdCents())} of the ${dollars(props.budgetUsdCents)} session budget.`,
        });
        break;
      case 'mode':
        dispatch({
          type: 'notice',
          text:
            `Permission mode: ${props.mode}. To change it, restart with --mode LITE|FULL|TRUST ` +
            'or run `qaira config set mode <MODE>`.',
        });
        break;
      case 'history':
        dispatch({
          type: 'notice',
          text:
            `Session ${props.sessionId}; resume it later with qaira --resume ${props.sessionId}.\n` +
            `This run's audit trail: qaira history --workflow ${props.workflowId}`,
        });
        break;
      case 'clear':
        bridge.reset();
        dispatch({
          type: 'notice',
          text: 'Started a new conversation. Spending so far still counts toward the budget.',
        });
        break;
      case 'exit':
        exit();
        break;
      case 'unknown':
        dispatch({
          type: 'notice',
          text: `Unknown command /${slash.name}. /help lists them.`,
          error: true,
        });
        break;
    }
    return true;
  };

  useInput((input, key) => {
    const current = stateRef.current;
    const intent = dispatchKey(current, input, key);
    switch (intent.kind) {
      case 'answer': {
        const resolve = answer.current;
        answer.current = null;
        dispatch({ type: 'prompt_answered' });
        resolve?.(
          intent.answer === 'deny'
            ? { kind: 'deny', reason: 'The user declined.' }
            : { kind: intent.answer },
        );
        break;
      }
      case 'toggle_preview':
        dispatch({ type: 'toggle_preview' });
        break;
      case 'edit':
        dispatch({ type: 'input', value: intent.value });
        break;
      case 'cancel_turn':
        turn.current?.abort();
        dispatch({ type: 'notice', text: 'Stopping…' });
        break;
      case 'exit':
        exit();
        break;
      case 'submit': {
        if (runSlash(intent.text)) break;
        dispatch({ type: 'submit', text: intent.text });
        const controller = new AbortController();
        turn.current = controller;
        bridge
          .send(intent.text, controller.signal)
          .catch((err: unknown) => {
            dispatch({
              type: 'notice',
              text: `The session failed: ${(err as Error).message}`,
              error: true,
            });
            dispatch({ type: 'idle' });
          })
          .finally(() => {
            if (turn.current === controller) turn.current = null;
          });
        break;
      }
      case 'ignore':
        break;
    }
  });

  const [final, live] = splitFinal(state);
  return (
    <Box flexDirection="column">
      <Static items={final}>{(item) => <Item key={item.id} item={item} />}</Static>
      {live.map((item) => (
        <Item key={item.id} item={item} />
      ))}
      {state.streaming.length > 0 ? (
        <Box marginTop={1}>
          <Text>{state.streaming}</Text>
        </Box>
      ) : null}
      {state.prompt !== undefined ? (
        <PermissionPanel request={state.prompt} showPreview={state.showPreview} />
      ) : (
        <Box marginTop={1}>
          {state.busy ? (
            <Text color="gray">Working… Ctrl+C to stop</Text>
          ) : (
            <Text>
              <Text color="magenta">› </Text>
              {state.input}
              <Text inverse> </Text>
            </Text>
          )}
        </Box>
      )}
      <Text color="gray">{`${props.mode} · ${props.model} · ${dollars(state.costUsdCents)} · /help`}</Text>
    </Box>
  );
}
