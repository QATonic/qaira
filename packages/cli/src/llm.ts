import {
  type LlmClientLike,
  type LlmProvider,
  createLlmClient,
  readProviderApiKey,
} from '@qaira/runtime';
import { API_KEY_MISSING, API_KEY_REJECTED, isLlmFailure, isLlmKeyError } from './llm-errors.js';

export { API_KEY_MISSING, API_KEY_REJECTED, isLlmFailure, isLlmKeyError };

/** The provider-related fields a command reads off its loaded config. */
export interface LlmConfigSlice {
  provider?: LlmProvider | undefined;
  model?: string | undefined;
  apiKeyEnv?: string | undefined;
}

/**
 * Resolve the LLM client a command should use: an injected one (tests) wins;
 * otherwise build the configured provider's client via the runtime factory.
 *
 * Centralizes the `new LlmClient()` → `createLlmClient({ provider })` wiring so
 * all commands pick up resolved `llm.provider` / `llm.model` values identically.
 * Keeps commands provider-blind — they depend only on
 * `LlmClientLike`.
 */
export function resolveLlmClient(
  injected: LlmClientLike | undefined,
  llmConfig: LlmConfigSlice | undefined,
): LlmClientLike {
  if (injected !== undefined) return injected;
  const opts: Parameters<typeof createLlmClient>[0] = {};
  if (llmConfig?.provider !== undefined) opts.provider = llmConfig.provider;
  if (llmConfig?.model !== undefined) opts.model = llmConfig.model;
  // Read the key the same way `llmKeyCheck` and `qaira doctor` do, so
  // `llm.apiKeyEnv` is honoured by the client too.
  const apiKey = readProviderApiKey(opts.provider ?? 'anthropic', llmConfig?.apiKeyEnv);
  if (apiKey !== undefined) opts.apiKey = apiKey;
  // Named in the "key rejected" message (defect 20).
  if (llmConfig?.apiKeyEnv !== undefined) opts.apiKeyEnv = llmConfig.apiKeyEnv;
  return createLlmClient(opts);
}

/** Whether the configured provider has an API key, checked before any model work. */
export type LlmKeyCheck =
  | { ok: true }
  | { ok: false; provider: LlmProvider; envVar: string; warning: string; message: string };

const KEY_URL: Record<LlmProvider, string> = {
  anthropic: 'https://console.anthropic.com/settings/keys',
  openai: 'https://platform.openai.com/api-keys',
};

/**
 * Check for the provider's API key without building a client (defect 4).
 * An injected client (tests, embedding callers) always passes.
 */
export function llmKeyCheck(
  injected: LlmClientLike | undefined,
  llmConfig: LlmConfigSlice | undefined,
): LlmKeyCheck {
  if (injected !== undefined) return { ok: true };
  const provider = llmConfig?.provider ?? 'anthropic';
  if (readProviderApiKey(provider, llmConfig?.apiKeyEnv) !== undefined) return { ok: true };
  const envVar =
    llmConfig?.apiKeyEnv ?? (provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY');
  return {
    ok: false,
    provider,
    envVar,
    warning: `AI step skipped: no API key for provider ${provider}`,
    message: `No API key for provider ${provider}. Set ${envVar} (get one at ${KEY_URL[provider]}); \`qaira doctor\` checks it.`,
  };
}

/** Print the one-line "AI step skipped" warning to stderr. */
export function warnAiSkipped(check: LlmKeyCheck & { ok: false }): void {
  process.stderr.write(`⚠ ${check.warning}\n`);
}

/**
 * The error a command reports when its workflow failed on a key the provider
 * rejected (defect 20): the plain message plus the provider request id, read
 * from the run's `model.failed` audit entry. Null for any other failure.
 *
 * @param auditLogger The workflow's audit log.
 * @param workflowId The failed workflow.
 * @param reason The workflow's failure reason.
 */
export function keyRejectedError(
  auditLogger: {
    listEntries(filter: { workflowId: string }): Array<{ event: string; payload: unknown }>;
  },
  workflowId: string,
  reason: string | null | undefined,
): { code: string; message: string; requestId?: string } | null {
  if (reason === null || reason === undefined || !/API key rejected by/.test(reason)) return null;
  const failures = auditLogger
    .listEntries({ workflowId })
    .filter((e) => e.event === 'model.failed')
    .map((e) => e.payload as { requestId?: unknown });
  const requestId = failures.reverse().find((p) => typeof p.requestId === 'string')?.requestId;
  return {
    code: API_KEY_REJECTED,
    message: reason,
    ...(typeof requestId === 'string' ? { requestId } : {}),
  };
}

/**
 * The workflow cost cap the project configured (`llm.maxLlmCallsPerWorkflow`,
 * `llm.costAlertThresholdUsdCents`), for every command that calls a model.
 * Only `test` used to honour it (V6-05).
 */
export function capFromConfig(config: {
  llm: { maxLlmCallsPerWorkflow: number; costAlertThresholdUsdCents: number };
}): { maxCalls: number; maxUsdCents: number } {
  return {
    maxCalls: config.llm.maxLlmCallsPerWorkflow,
    maxUsdCents: config.llm.costAlertThresholdUsdCents,
  };
}
