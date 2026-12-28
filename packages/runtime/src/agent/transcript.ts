/**
 * Session transcripts (docs/internal/QAIRA_Agent_Design.md §7.4): the
 * conversation of an agent session, redacted, in `.qaira/sessions/<id>.jsonl`,
 * so `qaira --continue` / `--resume <id>` can pick it up again. The audit log
 * stays the integrity record; a transcript is a convenience and is read
 * leniently (a torn last line from a crash is skipped).
 *
 * One file per session, named by the session's first workflow id. Each resume
 * runs as a new workflow and appends a `resume` line to the same file.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { QairaError } from '@qaira/shared';
import type { LlmContentPart, LlmMessage } from '../llm/types.js';
import { redactSecretsInText } from './shape.js';

export const TRANSCRIPT_VERSION = 1;

/** Session ids are workflow ULIDs; nothing else may name a transcript file. */
const SESSION_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/u;

export interface SessionMeta {
  id: string;
  createdAt: string;
  mode: string;
  provider: string;
  model: string;
}

const partSchema = z.union([
  z.object({ type: z.literal('text'), text: z.string() }),
  // `input` is optional: JSON drops an undefined one, and a saved session must still load.
  z.object({
    type: z.literal('tool_call'),
    id: z.string(),
    name: z.string(),
    input: z.unknown().optional(),
  }),
  z.object({
    type: z.literal('tool_result'),
    toolCallId: z.string(),
    content: z.string(),
    isError: z.boolean().optional(),
  }),
]);

const messageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.array(partSchema),
  providerData: z.object({ provider: z.string(), items: z.array(z.unknown()) }).optional(),
});

const lineSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('session'),
    v: z.number(),
    id: z.string(),
    createdAt: z.string(),
    mode: z.string(),
    provider: z.string(),
    model: z.string(),
  }),
  z.object({ type: z.literal('message'), at: z.string(), message: messageSchema }),
  z.object({ type: z.literal('clear'), at: z.string() }),
  z.object({ type: z.literal('resume'), at: z.string(), workflowId: z.string() }),
]);

/** A transcript that cannot be found or read. Codes: `qaira.agent.session_*`. */
export class TranscriptError extends QairaError {
  constructor(reason: 'invalid_id' | 'not_found' | 'unreadable', message: string) {
    super({ code: `qaira.agent.session_${reason}`, message });
    this.name = 'TranscriptError';
  }
}

/** Where a project's transcripts live. */
export function sessionsDir(projectRoot: string): string {
  return path.join(projectRoot, '.qaira', 'sessions');
}

/** The transcript file for a session id; rejects anything that is not a session id. */
export function transcriptPath(projectRoot: string, id: string): string {
  if (!SESSION_ID.test(id)) {
    throw new TranscriptError('invalid_id', `"${id}" is not a session id.`);
  }
  return path.join(sessionsDir(projectRoot), `${id}.jsonl`);
}

/** Redact every string in a value. */
function redactDeep(value: unknown): unknown {
  if (typeof value === 'string') return redactSecretsInText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  }
  return value;
}

function redactPart(part: LlmContentPart): LlmContentPart {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: redactSecretsInText(part.text) };
    case 'image':
      // Pictures are large and may show anything; the transcript keeps a marker.
      return { type: 'text', text: '[image omitted from the transcript]' };
    case 'tool_call':
      return { ...part, input: redactDeep(part.input) };
    case 'tool_result':
      return { ...part, content: redactSecretsInText(part.content) };
  }
}

/**
 * A message as it is stored. Provider data is kept only when redaction leaves
 * it unchanged: it is replayed verbatim (signed reasoning blocks must not be
 * edited), and without it the client rebuilds the turn from `content`.
 */
export function redactMessage(message: LlmMessage): LlmMessage {
  const out: LlmMessage = { role: message.role, content: message.content.map(redactPart) };
  if (message.providerData !== undefined) {
    const raw = JSON.stringify(message.providerData);
    if (JSON.stringify(redactDeep(message.providerData)) === raw) {
      out.providerData = message.providerData;
    }
  }
  return out;
}

/**
 * Writes a session's transcript as the conversation grows.
 *
 * A trailing user message is held back until the next turn: the session merges
 * the next request into it (after tool results), so it is written once, final.
 */
export class TranscriptRecorder {
  private saved = 0;

  private constructor(
    readonly file: string,
    private readonly now: () => string,
  ) {}

  /** Start a new transcript. */
  static create(
    projectRoot: string,
    meta: SessionMeta,
    now: () => string = () => new Date().toISOString(),
  ): TranscriptRecorder {
    const file = transcriptPath(projectRoot, meta.id);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const recorder = new TranscriptRecorder(file, now);
    recorder.write({ type: 'session', v: TRANSCRIPT_VERSION, ...meta });
    return recorder;
  }

  /**
   * Continue an existing transcript for a new workflow.
   *
   * @param alreadySaved How many messages the file already holds (the resumed
   *   conversation), so they are not written twice.
   */
  static resume(
    projectRoot: string,
    sessionId: string,
    workflowId: string,
    alreadySaved: number,
    now: () => string = () => new Date().toISOString(),
  ): TranscriptRecorder {
    const recorder = new TranscriptRecorder(transcriptPath(projectRoot, sessionId), now);
    recorder.saved = alreadySaved;
    recorder.write({ type: 'resume', at: now(), workflowId });
    return recorder;
  }

  /**
   * Write messages not yet saved.
   *
   * @param final Also write a trailing user message (the session is ending).
   */
  sync(messages: readonly LlmMessage[], final = false): void {
    let upto = messages.length;
    if (!final && upto > 0 && messages[upto - 1]!.role === 'user') upto -= 1;
    for (let i = this.saved; i < upto; i++) {
      this.write({ type: 'message', at: this.now(), message: redactMessage(messages[i]!) });
    }
    this.saved = Math.max(this.saved, upto);
  }

  /** The conversation was cleared (`/clear`): save what is pending, then mark it. */
  clear(messages: readonly LlmMessage[]): void {
    this.sync(messages, true);
    this.write({ type: 'clear', at: this.now() });
    this.saved = 0;
  }

  private write(line: { type: string } & Record<string, unknown>): void {
    appendFileSync(this.file, `${JSON.stringify(line)}\n`, { encoding: 'utf-8', mode: 0o600 });
  }
}

export interface LoadedTranscript {
  meta: SessionMeta;
  /** The conversation since the last `/clear`. */
  messages: LlmMessage[];
  /** Workflows that ran this session, first one first. */
  workflowIds: string[];
}

/** Read a session's transcript. */
export function loadTranscript(projectRoot: string, id: string): LoadedTranscript {
  const file = transcriptPath(projectRoot, id);
  if (!existsSync(file)) {
    throw new TranscriptError('not_found', `No saved session ${id} in this project.`);
  }
  const lines = readFileSync(file, 'utf-8').split('\n');
  let meta: SessionMeta | undefined;
  let messages: LlmMessage[] = [];
  const workflowIds: string[] = [];
  lines.forEach((text, index) => {
    if (text.trim().length === 0) return;
    let parsed;
    try {
      parsed = lineSchema.parse(JSON.parse(text));
    } catch {
      // A crash can tear the last line; anything else is a damaged file.
      if (index >= lines.length - 2) return;
      throw new TranscriptError('unreadable', `Session ${id} has a damaged line ${index + 1}.`);
    }
    switch (parsed.type) {
      case 'session': {
        const { type: _t, v: _v, ...rest } = parsed;
        meta = rest;
        workflowIds.push(rest.id);
        break;
      }
      case 'message':
        messages.push(parsed.message as LlmMessage);
        break;
      case 'clear':
        messages = [];
        break;
      case 'resume':
        workflowIds.push(parsed.workflowId);
        break;
    }
  });
  if (meta === undefined) {
    throw new TranscriptError('unreadable', `Session ${id} has no header.`);
  }
  return { meta, messages, workflowIds };
}

/** The most recently used session in a project, or null. */
export function latestSessionId(projectRoot: string): string | null {
  const dir = sessionsDir(projectRoot);
  if (!existsSync(dir)) return null;
  let best: { id: string; mtime: number } | null = null;
  for (const name of readdirSync(dir)) {
    const id = name.replace(/\.jsonl$/u, '');
    if (!name.endsWith('.jsonl') || !SESSION_ID.test(id)) continue;
    const mtime = statSync(path.join(dir, name)).mtimeMs;
    // Same mtime: the later ULID wins.
    if (best === null || mtime > best.mtime || (mtime === best.mtime && id > best.id)) {
      best = { id, mtime };
    }
  }
  return best?.id ?? null;
}
