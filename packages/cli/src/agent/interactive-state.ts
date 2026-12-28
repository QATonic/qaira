/**
 * State for the interactive agent session (`qaira`, Qaira 0.2): the transcript,
 * the input line, a pending permission prompt, and how keys and slash commands
 * map to actions. Pure, so it is tested without a terminal; the Ink component
 * only renders it and forwards keys.
 */
import type { AgentEvent, PermissionRequest } from '@qaira/runtime';

/**
 * Remove terminal control characters (escape sequences, carriage returns)
 * from text the model or the app wrote, keeping newlines and tabs: such text
 * must not move the cursor, recolour or hide what the user is approving.
 */
export function cleanForTerminal(text: string): string {
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(\u0007|\u001b\\)?|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu,
    '',
  );
}

/** Keys pressed this soon after a permission prompt appears are ignored. */
export const PROMPT_GUARD_MS = 400;

export type ItemKind = 'user' | 'assistant' | 'tool' | 'notice' | 'error';
export type ToolStatus = 'running' | 'ok' | 'error' | 'denied' | 'cancelled';

export interface TranscriptItem {
  id: number;
  kind: ItemKind;
  text: string;
  /** For tool lines. */
  toolCallId?: string;
  status?: ToolStatus;
}

export interface SessionState {
  items: TranscriptItem[];
  /** Assistant text streaming in, not yet committed to the transcript. */
  streaming: string;
  input: string;
  busy: boolean;
  /** A permission question waiting for the user. */
  prompt?: PermissionRequest;
  /** When the prompt appeared (ms), to ignore keystrokes meant for the input line. */
  promptAt?: number;
  showPreview: boolean;
  costUsdCents: number;
  nextId: number;
}

export const initialState: SessionState = {
  items: [],
  streaming: '',
  input: '',
  busy: false,
  showPreview: false,
  costUsdCents: 0,
  nextId: 1,
};

export type Action =
  | { type: 'agent'; event: AgentEvent }
  | { type: 'submit'; text: string }
  | { type: 'input'; value: string }
  | { type: 'notice'; text: string; error?: boolean }
  | { type: 'prompt'; request: PermissionRequest; at?: number }
  | { type: 'prompt_answered' }
  | { type: 'toggle_preview' }
  | { type: 'idle' };

function push(state: SessionState, item: Omit<TranscriptItem, 'id'>): SessionState {
  return {
    ...state,
    items: [...state.items, { ...item, text: cleanForTerminal(item.text), id: state.nextId }],
    nextId: state.nextId + 1,
  };
}

/** Commit streamed assistant text to the transcript. */
function flush(state: SessionState): SessionState {
  const text = state.streaming.trim();
  const next = { ...state, streaming: '' };
  return text.length > 0 ? push(next, { kind: 'assistant', text }) : next;
}

const OUTCOME_STATUS: Record<string, ToolStatus> = {
  ok: 'ok',
  denied: 'denied',
  cancelled: 'cancelled',
};

export function reduce(state: SessionState, action: Action): SessionState {
  switch (action.type) {
    case 'submit':
      return { ...push(state, { kind: 'user', text: action.text }), input: '', busy: true };
    case 'input':
      return { ...state, input: action.value };
    case 'notice':
      return push(state, { kind: action.error === true ? 'error' : 'notice', text: action.text });
    case 'prompt':
      return {
        ...state,
        prompt: action.request,
        showPreview: false,
        ...(action.at !== undefined ? { promptAt: action.at } : {}),
      };
    case 'prompt_answered': {
      const { prompt: _answered, promptAt: _at, ...rest } = state;
      return { ...rest, showPreview: false };
    }
    case 'toggle_preview':
      return { ...state, showPreview: !state.showPreview };
    case 'idle':
      return { ...flush(state), busy: false };
    case 'agent':
      return reduceEvent(state, action.event);
  }
}

function reduceEvent(state: SessionState, event: AgentEvent): SessionState {
  switch (event.type) {
    case 'text_delta':
      return { ...state, streaming: state.streaming + cleanForTerminal(event.text) };
    case 'model_call':
      return { ...state, costUsdCents: event.sessionCostUsdCents };
    case 'tool_call':
      return push(flush(state), {
        kind: 'tool',
        text: event.tool,
        toolCallId: event.toolCallId,
        status: 'running',
      });
    case 'tool_result': {
      const r = event.report;
      return {
        ...state,
        items: state.items.map((item) =>
          item.kind === 'tool' && item.toolCallId === r.toolCallId
            ? {
                ...item,
                text: cleanForTerminal(
                  r.outcome === 'ok'
                    ? r.summary
                    : `${r.summary} — ${r.result.content.split('\n')[0]!.slice(0, 160)}`,
                ),
                status: OUTCOME_STATUS[r.outcome] ?? 'error',
              }
            : item,
        ),
      };
    }
    case 'turn_finished': {
      const done = { ...flush(state), busy: false };
      const r = event.result;
      return r.stopReason === 'end_turn' || r.detail === undefined
        ? done
        : push(done, { kind: r.stopReason === 'error' ? 'error' : 'notice', text: r.detail });
    }
  }
}

/** A line starting with `/`. */
export type SlashCommand =
  | { kind: 'help' }
  | { kind: 'cost' }
  | { kind: 'mode' }
  | { kind: 'clear' }
  | { kind: 'history' }
  | { kind: 'exit' }
  | { kind: 'unknown'; name: string };

export function parseSlash(text: string): SlashCommand | null {
  const match = /^\/([a-z]+)\b/u.exec(text.trim());
  if (match === null) return null;
  const name = match[1]!;
  switch (name) {
    case 'help':
    case 'cost':
    case 'mode':
    case 'clear':
    case 'history':
    case 'exit':
      return { kind: name };
    case 'quit':
      return { kind: 'exit' };
    default:
      return { kind: 'unknown', name };
  }
}

export const HELP_TEXT = [
  'Ask Qaira for QA work in plain words, e.g. "run the checkout tests and explain any failure".',
  'Commands: /cost  /mode  /history  /clear (start a new conversation)  /exit',
  'Keys: Ctrl+C stops the current step (twice to quit) · Ctrl+D quits on an empty line',
  'Permission prompts: a allow once · s allow for this session (not for external actions) · d deny · v show details',
].join('\n');

export interface KeyInfo {
  ctrl?: boolean;
  return?: boolean;
  backspace?: boolean;
  delete?: boolean;
  escape?: boolean;
}

/** What a keypress means in the current state. */
export type KeyIntent =
  | { kind: 'answer'; answer: 'allow_once' | 'allow_session' | 'deny' }
  | { kind: 'toggle_preview' }
  | { kind: 'submit'; text: string }
  | { kind: 'edit'; value: string }
  | { kind: 'cancel_turn' }
  | { kind: 'exit' }
  | { kind: 'ignore' };

export function dispatchKey(
  state: SessionState,
  input: string,
  key: KeyInfo,
  now: number = Date.now(),
): KeyIntent {
  if (state.prompt !== undefined) {
    if (key.ctrl === true && input === 'c') return { kind: 'answer', answer: 'deny' };
    if (key.escape === true) return { kind: 'answer', answer: 'deny' };
    // A key typed for the input line just as the prompt appeared must not answer it.
    if (state.promptAt !== undefined && now - state.promptAt < PROMPT_GUARD_MS) {
      return { kind: 'ignore' };
    }
    switch (input.toLowerCase()) {
      case 'a':
        return { kind: 'answer', answer: 'allow_once' };
      case 's':
        // External actions are approved one at a time.
        return state.prompt.permission === 'external'
          ? { kind: 'ignore' }
          : { kind: 'answer', answer: 'allow_session' };
      case 'd':
        return { kind: 'answer', answer: 'deny' };
      case 'v':
        return { kind: 'toggle_preview' };
      default:
        return { kind: 'ignore' };
    }
  }
  if (key.ctrl === true && input === 'c') {
    if (state.busy) return { kind: 'cancel_turn' };
    return state.input.length > 0 ? { kind: 'edit', value: '' } : { kind: 'exit' };
  }
  if (key.ctrl === true && input === 'd') {
    return state.input.length === 0 && !state.busy ? { kind: 'exit' } : { kind: 'ignore' };
  }
  if (key.return === true) {
    const text = state.input.trim();
    return text.length === 0 || state.busy ? { kind: 'ignore' } : { kind: 'submit', text };
  }
  if (key.backspace === true || key.delete === true) {
    return { kind: 'edit', value: state.input.slice(0, -1) };
  }
  if (key.ctrl === true || input.length === 0) return { kind: 'ignore' };
  // Typed or pasted text; newlines in a paste become spaces.
  return { kind: 'edit', value: state.input + input.replace(/\r?\n/gu, ' ') };
}
