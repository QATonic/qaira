/**
 * Provider error handling shared by the Anthropic and OpenAI clients
 * (defect 20).
 *
 * A key the provider rejects used to surface as the SDK's raw text
 * (`401 {"type":"error","error":{"type":"authentication_error",…}}`). Every
 * auth failure now becomes one plain `LlmError` — "API key rejected by
 * Anthropic (401). Check or rotate ANTHROPIC_API_KEY." — with the status and
 * request id kept in `context` for --verbose / --json. `verifyProviderKey`
 * backs `qaira doctor`'s live key check.
 */
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { LlmError } from '@qaira/shared';
import type { LlmProvider } from './factory.js';

/** `fetch` as the provider SDKs accept it (for proxies and tests). */
export type ProviderFetch = (input: never, init?: never) => Promise<Response>;

export type ProviderErrorKind = 'auth' | 'network' | 'provider' | 'other';

export const API_KEY_REJECTED = 'qaira.llm.api_key_rejected';

/** An LLM call hit Qaira's idle or overall time limit (skills/runner.ts). */
export const LLM_TIMEOUT = 'qaira.llm.timeout';

/** The provider could not be reached at all (DNS, refused, TLS, proxy). */
export const PROVIDER_UNREACHABLE = 'qaira.llm.provider_unreachable';

const PROVIDER_NAME: Record<LlmProvider, string> = { anthropic: 'Anthropic', openai: 'OpenAI' };
const PROVIDER_HOST: Record<LlmProvider, string> = {
  anthropic: 'api.anthropic.com',
  openai: 'api.openai.com',
};
const DEFAULT_KEY_ENV: Record<LlmProvider, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
};

function headerOf(headers: unknown, name: string): string | undefined {
  if (headers === null || typeof headers !== 'object') return undefined;
  const h = headers as { get?: (n: string) => string | null } & Record<string, unknown>;
  if (typeof h.get === 'function') return h.get(name) ?? undefined;
  const v = h[name];
  return typeof v === 'string' ? v : undefined;
}

/**
 * Sort an error thrown by a provider SDK: `auth` (401/403), `network` (no
 * response: DNS, refused, timeout), `provider` (any other HTTP status), or
 * `other` (not a provider error). Also extracts the request id when present.
 */
export function classifyProviderError(err: unknown): {
  kind: ProviderErrorKind;
  status?: number;
  requestId?: string;
} {
  if (err === null || typeof err !== 'object') return { kind: 'other' };
  const e = err as {
    status?: unknown;
    name?: unknown;
    message?: unknown;
    requestID?: unknown;
    request_id?: unknown;
    headers?: unknown;
    error?: { request_id?: unknown };
  };
  const message = typeof e.message === 'string' ? e.message : '';
  const requestId =
    (typeof e.requestID === 'string' && e.requestID) ||
    (typeof e.request_id === 'string' && e.request_id) ||
    headerOf(e.headers, 'request-id') ||
    headerOf(e.headers, 'x-request-id') ||
    (typeof e.error?.request_id === 'string' && e.error.request_id) ||
    /"request_id"\s*:\s*"([^"]+)"/.exec(message)?.[1] ||
    undefined;
  const withId = requestId !== undefined ? { requestId } : {};
  const status = typeof e.status === 'number' ? e.status : undefined;
  if (status === 401 || status === 403) return { kind: 'auth', status, ...withId };
  if (status !== undefined) return { kind: 'provider', status, ...withId };
  const name = typeof e.name === 'string' ? e.name : '';
  if (/APIConnection|AbortError|TimeoutError/.test(name) || /^Connection error/.test(message)) {
    return { kind: 'network', ...withId };
  }
  return { kind: 'other' };
}

/** The one message every command shows for a rejected key. */
export function apiKeyRejectedMessage(
  provider: LlmProvider,
  status: number,
  apiKeyEnv?: string,
): string {
  const envVar = apiKeyEnv ?? DEFAULT_KEY_ENV[provider];
  return `API key rejected by ${PROVIDER_NAME[provider]} (${status}). Check or rotate ${envVar}.`;
}

/**
 * Map a provider SDK error for callers: a 401/403 becomes a plain
 * `LlmError(qaira.llm.api_key_rejected)`; anything else is returned unchanged.
 *
 * @param err The error the SDK threw.
 * @param provider Which provider was called.
 * @param apiKeyEnv The configured key variable, when not the provider default.
 */
export function toProviderError(err: unknown, provider: LlmProvider, apiKeyEnv?: string): unknown {
  const c = classifyProviderError(err);
  // "Connection error." alone named neither the host nor a next step (V6-18).
  if (c.kind === 'network' && !(err instanceof Error && err.name === 'AbortError')) {
    return new LlmError({
      code: PROVIDER_UNREACHABLE,
      message:
        `Could not reach ${PROVIDER_NAME[provider]} (${PROVIDER_HOST[provider]}): ` +
        `${err instanceof Error ? err.message : String(err)} Check the network, proxy or ` +
        'firewall, and run `qaira doctor`.',
      cause: err,
      context: { provider, host: PROVIDER_HOST[provider] },
    });
  }
  if (c.kind !== 'auth' || c.status === undefined) return err;
  return new LlmError({
    code: API_KEY_REJECTED,
    message: apiKeyRejectedMessage(provider, c.status, apiKeyEnv),
    cause: err,
    context: {
      provider,
      status: c.status,
      ...(c.requestId !== undefined ? { requestId: c.requestId } : {}),
    },
  });
}

export type ProviderKeyStatus = 'ok' | 'rejected' | 'unreachable' | 'provider_error';

export type ProviderKeyCheck = {
  status: ProviderKeyStatus;
  detail: string;
  httpStatus?: number;
  requestId?: string;
};

/**
 * One cheap authenticated call (list models, no retries, short timeout) to
 * tell whether the provider accepts the key.
 *
 * @param opts.provider Which provider to call.
 * @param opts.apiKey The key to check.
 * @param opts.envVar The variable the key came from, for messages.
 * @param opts.timeoutMs Overall timeout (default 5000).
 * @param opts.fetch Custom fetch (tests, proxies).
 */
export async function verifyProviderKey(opts: {
  provider: LlmProvider;
  apiKey: string;
  envVar?: string;
  timeoutMs?: number;
  fetch?: ProviderFetch;
}): Promise<ProviderKeyCheck> {
  const timeout = opts.timeoutMs ?? 5_000;
  const name = PROVIDER_NAME[opts.provider];
  const sdkOpts = {
    apiKey: opts.apiKey,
    maxRetries: 0,
    timeout,
    ...(opts.fetch !== undefined ? { fetch: opts.fetch as never } : {}),
  };
  try {
    if (opts.provider === 'openai') {
      await new OpenAI(sdkOpts).models.list();
    } else {
      await new Anthropic(sdkOpts).models.list({ limit: 1 });
    }
    return { status: 'ok', detail: `accepted by ${name}` };
  } catch (err) {
    const c = classifyProviderError(err);
    const extra = {
      ...(c.status !== undefined ? { httpStatus: c.status } : {}),
      ...(c.requestId !== undefined ? { requestId: c.requestId } : {}),
    };
    if (c.kind === 'auth') {
      return {
        status: 'rejected',
        detail: apiKeyRejectedMessage(opts.provider, c.status ?? 401, opts.envVar),
        ...extra,
      };
    }
    if (c.kind === 'provider') {
      return {
        status: 'provider_error',
        detail: `${name} returned HTTP ${c.status}; the key could not be checked. Try again later.`,
        ...extra,
      };
    }
    return {
      status: 'unreachable',
      detail: `could not reach ${name} (${(err as Error).message ?? 'network error'}); the key was not checked.`,
      ...extra,
    };
  }
}

export type ProviderModelCheck = {
  status: 'ok' | 'unavailable' | Exclude<ProviderKeyStatus, 'ok'>;
  detail: string;
  httpStatus?: number;
  requestId?: string;
};

/**
 * Whether the provider serves `model` to this key: one authenticated lookup
 * of that model (no retries, short timeout). A model the key cannot use
 * otherwise fails only mid-workflow. The key never appears in the detail.
 *
 * @param opts.model The model id Qaira will call (config llm.model or the provider default).
 */
export async function verifyProviderModel(opts: {
  provider: LlmProvider;
  apiKey: string;
  model: string;
  envVar?: string;
  timeoutMs?: number;
  fetch?: ProviderFetch;
}): Promise<ProviderModelCheck> {
  const timeout = opts.timeoutMs ?? 5_000;
  const name = PROVIDER_NAME[opts.provider];
  const sdkOpts = {
    apiKey: opts.apiKey,
    maxRetries: 0,
    timeout,
    ...(opts.fetch !== undefined ? { fetch: opts.fetch as never } : {}),
  };
  try {
    if (opts.provider === 'openai') {
      await new OpenAI(sdkOpts).models.retrieve(opts.model);
    } else {
      await new Anthropic(sdkOpts).models.retrieve(opts.model);
    }
    return { status: 'ok', detail: `model ${opts.model} is available from ${name}` };
  } catch (err) {
    const c = classifyProviderError(err);
    const extra = {
      ...(c.status !== undefined ? { httpStatus: c.status } : {}),
      ...(c.requestId !== undefined ? { requestId: c.requestId } : {}),
    };
    if (c.status === 404) {
      return {
        status: 'unavailable',
        detail: `model ${opts.model} is not available from ${name} for this key`,
        ...extra,
      };
    }
    if (c.kind === 'auth') {
      return {
        status: 'rejected',
        detail: apiKeyRejectedMessage(opts.provider, c.status ?? 401, opts.envVar),
        ...extra,
      };
    }
    if (c.kind === 'provider') {
      return {
        status: 'provider_error',
        detail: `${name} returned HTTP ${c.status}; model ${opts.model} could not be checked.`,
        ...extra,
      };
    }
    return {
      status: 'unreachable',
      detail: `could not reach ${name} (${(err as Error).message ?? 'network error'}); model ${opts.model} was not checked.`,
      ...extra,
    };
  }
}

/**
 * Why AI is unavailable for the rest of a command, when `err` (or an error it
 * wraps) says the provider cannot serve requests right now: unreachable, timed
 * out, rate-limited, overloaded or failing (5xx). Commands that can finish
 * without AI (`run`) stop calling the model and report this instead of failing
 * (V6-06). Null for anything else, including a rejected key.
 */
export function providerUnavailableReason(err: unknown): string | null {
  for (let e: unknown = err, depth = 0; e !== null && e !== undefined && depth < 5; depth++) {
    const code = (e as { code?: unknown }).code;
    const message = e instanceof Error ? e.message : String(e);
    if (code === PROVIDER_UNREACHABLE || code === LLM_TIMEOUT) return message;
    const c = classifyProviderError(e);
    if (c.kind === 'network') return message;
    if (
      c.kind === 'provider' &&
      c.status !== undefined &&
      (c.status === 429 || c.status === 529 || c.status >= 500)
    ) {
      return `the provider answered ${c.status}: ${message}`;
    }
    e = (e as { cause?: unknown }).cause;
  }
  return null;
}
