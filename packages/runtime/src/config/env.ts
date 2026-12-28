/**
 * Single source of truth for env-var reads in the Qaira runtime
 * (B4 in IMPROVEMENT_PLAN.md).
 *
 * If you're adding a new env-var-driven behavior, declare it here so
 * `qaira doctor --env` can surface it. Anything reading
 * `process.env[…]` outside this file should have a clear reason
 * (CLI-only env vars like `EDITOR`/`VISUAL` belong in cli code, not
 * runtime).
 *
 * Why a single module: beta users frequently ask "does Qaira pick up
 * $X?" — having one file to answer that question with a flat list is
 * much clearer than `git grep process.env`.
 */

/** Read an env var, treating whitespace-only as absent. */
function readKey(name: string): string | undefined {
  const v = process.env[name];
  if (typeof v !== 'string') return undefined;
  return v.trim().length > 0 ? v : undefined;
}

/** ANTHROPIC_API_KEY — required when `llm.provider` is `anthropic`. */
export function readAnthropicApiKey(): string | undefined {
  return readKey('ANTHROPIC_API_KEY');
}

/** OPENAI_API_KEY — required when `llm.provider` is `openai`. */
export function readOpenAiApiKey(): string | undefined {
  return readKey('OPENAI_API_KEY');
}

/** QAIRA_AUDIT_KEY — audit-chain signing key (hex or base64, ≥ 32 bytes); intended for CI. */
export function readAuditKeyEnv(): string | undefined {
  return readKey('QAIRA_AUDIT_KEY');
}

/** QAIRA_AUDIT_KEY_FILE — overrides the audit key file path (default ~/.config/qaira/audit.key). */
export function readAuditKeyFileEnv(): string | undefined {
  return readKey('QAIRA_AUDIT_KEY_FILE');
}

/**
 * Read the API key for a provider, honoring an optional config override of
 * the env-var name (`llm.apiKeyEnv`). Falls back to the provider's
 * conventional variable.
 */
export function readProviderApiKey(
  provider: 'anthropic' | 'openai',
  apiKeyEnvOverride?: string,
): string | undefined {
  if (apiKeyEnvOverride !== undefined && apiKeyEnvOverride.trim().length > 0) {
    return readKey(apiKeyEnvOverride);
  }
  return provider === 'openai' ? readOpenAiApiKey() : readAnthropicApiKey();
}

/** An environment variable a user may set to change Qaira behaviour. */
export interface EnvSetting {
  name: string;
  /** Secret values are reported as present + length, never the value. */
  secret: boolean;
  description: string;
}

/**
 * Every user-facing environment variable Qaira reads besides the provider
 * keys. `qaira doctor --env` lists them and docs/commands.md documents them;
 * a test keeps the two in step.
 */
export const ENV_SETTINGS: readonly EnvSetting[] = [
  {
    name: 'QAIRA_LLM_TIMEOUT_MS',
    secret: false,
    description:
      'Abort a model call after this long with no response data (default 120000; 0 disables).',
  },
  {
    name: 'QAIRA_LLM_MAX_CALL_MS',
    secret: false,
    description:
      'Abort a model call that runs longer than this overall (default 900000; 0 disables).',
  },
  {
    name: 'QAIRA_CONFIG_OVERRIDES',
    secret: false,
    description: 'JSON object applied as the environment configuration layer.',
  },
  {
    name: 'QAIRA_ORG_CONFIG',
    secret: false,
    description: 'Organization config file (same as --org-config).',
  },
  { name: 'QAIRA_PROFILE', secret: false, description: 'Config profile name (same as --profile).' },
  {
    name: 'QAIRA_AUDIT_KEY',
    secret: true,
    description: 'Audit-chain signing key (hex or base64, at least 32 bytes); for CI.',
  },
  {
    name: 'QAIRA_AUDIT_KEY_FILE',
    secret: false,
    description: 'Audit key file path (default ~/.config/qaira/audit.key).',
  },
  {
    name: 'QAIRA_CAPTURE_WAIT_UNTIL',
    secret: false,
    description:
      'Page-load event for grounding and heal page captures: load, domcontentloaded or networkidle.',
  },
  {
    name: 'QAIRA_AXE_WAIT_UNTIL',
    secret: false,
    description: 'Page-load event before qaira a11y scans: load, domcontentloaded or networkidle.',
  },
  {
    name: 'QAIRA_SCREENSHOT_WAIT_UNTIL',
    secret: false,
    description: 'Page-load event before snapshot screenshots (default networkidle).',
  },
];

/** QAIRA_LLM_TIMEOUT_MS / QAIRA_LLM_MAX_CALL_MS as a non-negative integer, else `fallback`. */
export function readMsSetting(
  name: 'QAIRA_LLM_TIMEOUT_MS' | 'QAIRA_LLM_MAX_CALL_MS',
  fallback: number,
): number {
  const raw = readKey(name);
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Snapshot of every env var Qaira reads, as a serializable object.
 * `qaira doctor --env` prints this; a beta-user friction report can
 * paste it directly without leaking the actual key value (we report
 * presence + length, never the key itself).
 */
export interface EnvSnapshot {
  anthropicApiKey: { present: boolean; length: number };
  openaiApiKey: { present: boolean; length: number };
  /** ENV_SETTINGS in order: the value when set, or presence + length for secrets. */
  settings: Array<{
    name: string;
    description: string;
    set: boolean;
    value?: string;
    length?: number;
  }>;
}

export function snapshotEnv(): EnvSnapshot {
  const a = readAnthropicApiKey();
  const o = readOpenAiApiKey();
  return {
    anthropicApiKey: { present: a !== undefined, length: a?.length ?? 0 },
    openaiApiKey: { present: o !== undefined, length: o?.length ?? 0 },
    settings: ENV_SETTINGS.map(({ name, secret, description }) => {
      const v = readKey(name);
      if (v === undefined) return { name, description, set: false };
      return secret
        ? { name, description, set: true, length: v.length }
        : { name, description, set: true, value: v };
    }),
  };
}
