/**
 * Defect 20: a key the provider rejects gives one plain message (with the
 * request id kept for --verbose / --json), and `verifyProviderKey` tells a
 * rejected key from an unreachable network and a provider-side error.
 *
 * The real SDKs run against a mocked `fetch`, so error parsing is the SDKs' own.
 */
import { describe, expect, it } from 'vitest';
import { LlmError } from '@qaira/shared';
import { LlmClient } from '../../../src/llm/client.js';
import { OpenAiClient } from '../../../src/llm/openai-client.js';
import {
  classifyProviderError,
  providerUnavailableReason,
  toProviderError,
  verifyProviderKey,
  verifyProviderModel,
} from '../../../src/llm/provider-errors.js';

type Fetch = (input: unknown, init?: unknown) => Promise<Response>;

function respond(status: number, body: unknown, headers: Record<string, string> = {}): Fetch {
  return async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
}

const anthropic401 = respond(
  401,
  {
    type: 'error',
    error: { type: 'authentication_error', message: 'invalid x-api-key' },
    request_id: 'req_011ABC',
  },
  { 'request-id': 'req_011ABC' },
);
const anthropic403 = respond(403, {
  type: 'error',
  error: { type: 'permission_error', message: 'forbidden' },
  request_id: 'req_403',
});
const openai401 = respond(
  401,
  { error: { message: 'Incorrect API key provided: sk-bad.', code: 'invalid_api_key' } },
  { 'x-request-id': 'req_oai_1' },
);
const overloaded = respond(529, {
  type: 'error',
  error: { type: 'overloaded_error', message: 'Overloaded' },
});
const unreachable: Fetch = async () => {
  throw new TypeError('fetch failed');
};
const modelsOk = respond(200, { data: [{ id: 'm', type: 'model' }], has_more: false });

const CALL = { systemPrompt: 's', userPrompt: 'u' };

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected a rejection');
}

describe('provider auth errors from a call', () => {
  it('Anthropic 401 becomes one plain LlmError with the request id kept', async () => {
    const client = new LlmClient({ apiKey: 'sk-bad', fetch: anthropic401 });
    const err = (await rejection(client.call(CALL))) as LlmError;
    expect(err).toBeInstanceOf(LlmError);
    expect(err.code).toBe('qaira.llm.api_key_rejected');
    expect(err.message).toBe(
      'API key rejected by Anthropic (401). Check or rotate ANTHROPIC_API_KEY.',
    );
    expect(err.message).not.toContain('{');
    expect(err.context).toMatchObject({
      provider: 'anthropic',
      status: 401,
      requestId: 'req_011ABC',
    });
  });

  it('names the configured key variable and the 403 status', async () => {
    const client = new LlmClient({ apiKey: 'sk-bad', fetch: anthropic403, apiKeyEnv: 'MY_KEY' });
    const err = (await rejection(client.call(CALL))) as LlmError;
    expect(err.message).toBe('API key rejected by Anthropic (403). Check or rotate MY_KEY.');
    expect(err.context?.['requestId']).toBe('req_403');
  });

  it('OpenAI 401 gets the same wording', async () => {
    const client = new OpenAiClient({ apiKey: 'sk-bad', fetch: openai401 });
    const err = (await rejection(client.call(CALL))) as LlmError;
    expect(err.code).toBe('qaira.llm.api_key_rejected');
    expect(err.message).toBe('API key rejected by OpenAI (401). Check or rotate OPENAI_API_KEY.');
    expect(err.context?.['requestId']).toBe('req_oai_1');
  });

  it('leaves other provider errors as they were', async () => {
    const client = new LlmClient({ apiKey: 'sk-ok', fetch: overloaded, maxRetries: 0 });
    const err = await rejection(client.call(CALL));
    expect(err).not.toBeInstanceOf(LlmError);
    expect(classifyProviderError(err)).toMatchObject({ kind: 'provider', status: 529 });
  });
});

describe('verifyProviderKey', () => {
  const base = { provider: 'anthropic' as const, apiKey: 'sk-x', envVar: 'ANTHROPIC_API_KEY' };

  it('ok when the provider accepts the key', async () => {
    expect(await verifyProviderKey({ ...base, fetch: modelsOk })).toMatchObject({ status: 'ok' });
  });

  it('rejected (with status and request id) on 401', async () => {
    const r = await verifyProviderKey({ ...base, fetch: anthropic401 });
    expect(r).toMatchObject({ status: 'rejected', httpStatus: 401, requestId: 'req_011ABC' });
    expect(r.detail).toBe(
      'API key rejected by Anthropic (401). Check or rotate ANTHROPIC_API_KEY.',
    );
  });

  it('unreachable when the network fails', async () => {
    const r = await verifyProviderKey({ ...base, fetch: unreachable });
    expect(r.status).toBe('unreachable');
    expect(r.detail).toMatch(/could not reach Anthropic/);
  });

  it('provider_error on a 5xx', async () => {
    const r = await verifyProviderKey({ ...base, fetch: overloaded });
    expect(r).toMatchObject({ status: 'provider_error', httpStatus: 529 });
  });

  it('times out as unreachable', async () => {
    const never: Fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        (init as { signal?: AbortSignal } | undefined)?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    const r = await verifyProviderKey({ ...base, fetch: never, timeoutMs: 50 });
    expect(r.status).toBe('unreachable');
  });

  it('works for OpenAI', async () => {
    const r = await verifyProviderKey({
      provider: 'openai',
      apiKey: 'sk-bad',
      envVar: 'OPENAI_API_KEY',
      fetch: openai401,
    });
    expect(r).toMatchObject({ status: 'rejected', requestId: 'req_oai_1' });
  });
});

// v0.6 doctor: "detect unavailable model IDs without exposing API keys".
describe('verifyProviderModel', () => {
  const base = { apiKey: 'sk-x', envVar: 'OPENAI_API_KEY' };

  it('ok when the provider knows the model', async () => {
    const r = await verifyProviderModel({
      ...base,
      provider: 'openai',
      model: 'gpt-4o',
      fetch: respond(200, { id: 'gpt-4o', object: 'model', owned_by: 'openai', created: 1 }),
    });
    expect(r).toMatchObject({ status: 'ok' });
    expect(r.detail).toContain('gpt-4o');
  });

  it('unavailable on 404, naming the model and not the key', async () => {
    const r = await verifyProviderModel({
      ...base,
      provider: 'anthropic',
      model: 'claude-nope-9',
      fetch: respond(404, {
        type: 'error',
        error: { type: 'not_found_error', message: 'model: claude-nope-9' },
      }),
    });
    expect(r.status).toBe('unavailable');
    expect(r.detail).toMatch(/claude-nope-9/);
    expect(r.detail).not.toMatch(/sk-x/);
  });

  it('rejected when the key itself is refused', async () => {
    const r = await verifyProviderModel({
      ...base,
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      fetch: anthropic401,
    });
    expect(r.status).toBe('rejected');
  });
});

// V6-06 / V6-18: an unreachable provider names its host, and is recognised as
// an outage that `run` can finish without.
describe('provider outages', () => {
  const connectionError = Object.assign(new Error('Connection error.'), {
    name: 'APIConnectionError',
  });

  it('turns a connection error into an LlmError naming the host and a next step', () => {
    const err = toProviderError(connectionError, 'openai') as LlmError;
    expect(err).toBeInstanceOf(LlmError);
    expect(err.code).toBe('qaira.llm.provider_unreachable');
    expect(err.message).toContain('api.openai.com');
    expect(err.message).toContain('qaira doctor');
  });

  it.each([
    ['an unreachable provider', toProviderError(connectionError, 'anthropic')],
    ['a timeout', new LlmError({ code: 'qaira.llm.timeout', message: 'timed out' })],
    ['a 503', Object.assign(new Error('unavailable'), { status: 503 })],
    ['a 429', Object.assign(new Error('rate limited'), { status: 429 })],
    ['a wrapped outage', new Error('skill failed', { cause: connectionError })],
  ])('recognises %s as an outage', (_name, err) => {
    expect(providerUnavailableReason(err)).not.toBeNull();
  });

  it.each([
    ['a rejected key', new LlmError({ code: 'qaira.llm.api_key_rejected', message: 'rejected' })],
    ['a bad request', Object.assign(new Error('bad'), { status: 400 })],
    ['a plain bug', new TypeError('x is undefined')],
  ])('does not treat %s as an outage', (_name, err) => {
    expect(providerUnavailableReason(err)).toBeNull();
  });
});
