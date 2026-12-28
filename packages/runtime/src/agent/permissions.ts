/**
 * Permission modes for agent sessions (Qaira 0.2, docs/internal/QAIRA_Agent_Design.md §6).
 * LITE, FULL and TRUST decide, per permission class, whether a tool call runs,
 * asks the user, or is refused. Text from the model, files or the app can never
 * change a decision: only the mode, the user's answers and explicit flags can.
 */
import type {
  PermissionBroker,
  PermissionClass,
  PermissionDecision,
  PermissionRequest,
} from './types.js';

export type AgentMode = 'LITE' | 'FULL' | 'TRUST';

/** `ask_once`: after the user allows it once, the tool stays allowed for the session. */
export type PolicyAction = 'allow' | 'ask' | 'ask_once';

/** The approved mode table (design §6.2). */
export const PERMISSION_POLICY: Record<AgentMode, Record<PermissionClass, PolicyAction>> = {
  LITE: { read: 'allow', observe: 'allow', write: 'ask', execute: 'ask_once', external: 'ask' },
  FULL: { read: 'allow', observe: 'ask_once', write: 'ask', execute: 'ask', external: 'ask' },
  TRUST: { read: 'allow', observe: 'allow', write: 'allow', execute: 'allow', external: 'ask' },
};

/** The user's answer to a permission prompt. */
export type PromptAnswer =
  | { kind: 'allow_once' }
  | { kind: 'allow_session' }
  | { kind: 'deny'; reason?: string };

/** Asks the user (the interactive session implements it; headless has none). */
export interface PermissionPrompter {
  ask(request: PermissionRequest): Promise<PromptAnswer>;
}

/** How an allowed call was allowed, recorded in the audit log. */
export type DecisionVia = 'mode' | 'flag' | 'session_grant' | 'user';

export interface CreateBrokerOptions {
  mode: AgentMode;
  /** Interactive prompts; without one, nothing can ask (headless). */
  prompter?: PermissionPrompter;
  /** Classes allowed without asking, from `--allow` (headless and interactive). */
  allow?: readonly PermissionClass[];
}

export interface ModeBroker extends PermissionBroker {
  decide(request: PermissionRequest): Promise<PermissionDecision & { via?: DecisionVia }>;
  /** Tools the user allowed for the rest of the session. */
  sessionGrants(): readonly string[];
}

/**
 * The permission broker for a session.
 *
 * @param opts.mode The permission mode.
 * @param opts.prompter Asks the user; omitted in headless mode, where a call the
 *   mode would ask about is refused unless `allow` covers its class.
 * @param opts.allow Classes allowed outright (`--allow write,execute`).
 */
export function createPermissionBroker(opts: CreateBrokerOptions): ModeBroker {
  const granted = new Set<string>();
  const allowed = new Set<PermissionClass>(opts.allow ?? []);
  return {
    sessionGrants: () => [...granted].map((k) => k.replace('\u0000', ' ').trim()),
    async decide(request) {
      const action = PERMISSION_POLICY[opts.mode][request.permission];
      if (action === 'allow') return { allowed: true, via: 'mode' };
      if (allowed.has(request.permission)) return { allowed: true, via: 'flag' };
      const key = `${request.tool}\u0000${request.grantScope ?? ''}`;
      if (granted.has(key)) return { allowed: true, via: 'session_grant' };
      if (opts.prompter === undefined) {
        return {
          allowed: false,
          reason:
            `${request.tool} needs ${request.permission} permission, which ${opts.mode} mode asks ` +
            `for and this session cannot ask. Re-run with --allow ${request.permission}` +
            (opts.mode === 'TRUST' ? '.' : ' or in TRUST mode.'),
        };
      }
      const answer = await opts.prompter.ask(request);
      if (answer.kind === 'deny') {
        return { allowed: false, reason: answer.reason ?? 'the user declined' };
      }
      // External actions are asked about every time (design §6.2): no session grant.
      if (
        request.permission !== 'external' &&
        (answer.kind === 'allow_session' || action === 'ask_once')
      ) {
        granted.add(key);
      }
      return { allowed: true, via: 'user' };
    },
  };
}
