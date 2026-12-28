/**
 * Qaira 0.2 ticket A8: session transcripts.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  latestSessionId,
  loadTranscript,
  redactMessage,
  TranscriptError,
  TranscriptRecorder,
  transcriptPath,
} from '../../../src/agent/transcript.js';
import type { LlmMessage } from '../../../src/llm/types.js';

const ID = '01JAXQ0000000000000000000A';
const meta = {
  id: ID,
  createdAt: '2026-10-26T00:00:00Z',
  mode: 'LITE',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
};
const now = (): string => '2026-10-26T00:00:01Z';
const user = (text: string): LlmMessage => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (text: string): LlmMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'qaira-transcript-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function lines(id = ID): Array<{ type: string }> {
  return readFileSync(transcriptPath(root, id), 'utf-8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { type: string });
}

describe('TranscriptRecorder', () => {
  it('writes messages once, holding back a trailing user message until it is final', () => {
    const r = TranscriptRecorder.create(root, meta, now);
    const messages: LlmMessage[] = [user('hi'), assistant('hello')];
    r.sync(messages);
    // Tool results end the turn on a user message the next request merges into.
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', toolCallId: 't1', content: 'cancelled' }],
    });
    r.sync(messages);
    expect(lines().map((l) => l.type)).toEqual(['session', 'message', 'message']);
    messages[2]!.content.push({ type: 'text', text: 'next request' });
    r.sync(messages, true);
    const loaded = loadTranscript(root, ID);
    expect(loaded.meta).toEqual(meta);
    expect(loaded.messages).toEqual(messages);
  });

  it('loads a tool call whose undefined input JSON dropped', () => {
    const r = TranscriptRecorder.create(root, meta, now);
    r.sync([
      user('go'),
      {
        role: 'assistant',
        content: [{ type: 'tool_call', id: 'c', name: 'read_project', input: undefined }],
      },
    ]);
    expect(loadTranscript(root, ID).messages[1]!.content[0]).toMatchObject({ id: 'c' });
  });

  it('starts over after /clear and appends a resume to the same file', () => {
    const r = TranscriptRecorder.create(root, meta, now);
    r.sync([user('old'), assistant('old answer')]);
    r.clear([user('old'), assistant('old answer')]);
    r.sync([user('new'), assistant('new answer')]);
    const loaded = loadTranscript(root, ID);
    expect(loaded.messages).toEqual([user('new'), assistant('new answer')]);

    const next = '01JAXQ0000000000000000000B';
    const resumed = TranscriptRecorder.resume(root, ID, next, loaded.messages.length, now);
    resumed.sync([...loaded.messages, user('more'), assistant('more answer')]);
    const again = loadTranscript(root, ID);
    expect(again.workflowIds).toEqual([ID, next]);
    expect(again.messages.map((m) => (m.content[0] as { text: string }).text)).toEqual([
      'new',
      'new answer',
      'more',
      'more answer',
    ]);
  });

  it('skips a torn last line but refuses a damaged one in the middle', () => {
    const r = TranscriptRecorder.create(root, meta, now);
    r.sync([user('hi'), assistant('hello')]);
    const file = transcriptPath(root, ID);
    appendFileSync(file, '{"type":"message","at":"x","mess');
    expect(loadTranscript(root, ID).messages).toHaveLength(2);

    const other = '01JAXQ0000000000000000000C';
    const r2 = TranscriptRecorder.create(root, { ...meta, id: other }, now);
    appendFileSync(transcriptPath(root, other), 'not json\n');
    r2.sync([user('hi'), assistant('hello')]);
    expect(() => loadTranscript(root, other)).toThrow(/damaged line 2/u);
  });
});

describe('redactMessage', () => {
  it('redacts secrets in text, tool input and tool results, and drops pictures', () => {
    const out = redactMessage({
      role: 'user',
      content: [
        { type: 'text', text: 'key sk-abcdefghijklmnop1234' },
        { type: 'tool_result', toolCallId: 't', content: 'Authorization: Bearer abc.def' },
        { type: 'image', image: { mediaType: 'image/png', data: 'AAAA' } } as never,
      ],
    });
    expect(JSON.stringify(out)).not.toMatch(/sk-abcdefghijklmnop1234|Bearer abc/u);
    expect(out.content[2]).toEqual({ type: 'text', text: '[image omitted from the transcript]' });
    const call = redactMessage({
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          id: 'c',
          name: 'http_request',
          input: { body: { token: 'ghp_abcdefghijklmnopqrstuvwx' } },
        },
      ],
    });
    expect(JSON.stringify(call)).not.toContain('ghp_abcdefghijklmnopqrstuvwx');
  });

  it('keeps provider data only when redaction leaves it unchanged', () => {
    const clean = { provider: 'anthropic', items: [{ type: 'text', text: 'fine' }] };
    expect(redactMessage({ ...assistant('fine'), providerData: clean }).providerData).toEqual(
      clean,
    );
    const leaky = {
      provider: 'anthropic',
      items: [{ type: 'text', text: 'sk-abcdefghijklmnop1234' }],
    };
    expect(redactMessage({ ...assistant('x'), providerData: leaky }).providerData).toBeUndefined();
  });
});

describe('finding sessions', () => {
  it('rejects ids that are not session ids', () => {
    expect(() => transcriptPath(root, '../secrets')).toThrow(TranscriptError);
    expect(() => loadTranscript(root, ID)).toThrow(/No saved session/u);
  });

  it('picks the most recently used session', () => {
    expect(latestSessionId(root)).toBeNull();
    const older = '01JAXQ0000000000000000000D';
    TranscriptRecorder.create(root, meta, now);
    TranscriptRecorder.create(root, { ...meta, id: older }, now);
    utimesSync(transcriptPath(root, ID), new Date(1_000_000), new Date(1_000_000));
    expect(latestSessionId(root)).toBe(older);
  });
});
