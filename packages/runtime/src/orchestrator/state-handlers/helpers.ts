/**
 * Helpers shared by per-state handlers. Extracted from the original
 * monolithic state-handlers.ts (A3 in IMPROVEMENT_PLAN.md).
 *
 * Three buckets:
 *   1. Skill-runtime helpers: requireSkill, runSkill.
 *   2. Gate-engine bridge: findResolvedGate, runGateEngine,
 *      readConfidence, readRiskLevel, buildGatePayload.
 *   3. Skill-input shaping: pickDesignSkill, pickWriteSkill,
 *      stringArrayArg, buildAppContext.
 *   4. Misc: notImplemented (used to stub out future-week states).
 */
import { type GateType, type RiskLevel, type WorkflowState } from '@qaira/shared';
import type { Skill } from '../../skills/types.js';
import { costCapError, expectedCostCents } from '../../cost/index.js';
import { evaluateGate, blockedReasonFor, type GateDecision } from '../../gates/index.js';
import { gateProposal } from '../../review/proposals.js';
import { reviewStateFor } from '../../review/review-records.js';
import { ReviewRecordsRepository } from '../../storage/repositories/review-records.js';
import { OrchestratorError } from '../errors.js';
import type { Handler, HandlerDeps, HandlerResult, SkillRegistry } from './types.js';

export function requireSkill(
  skills: SkillRegistry,
  id: string,
  workflowId: string,
): Skill<unknown, unknown> {
  const skill = skills[id];
  if (!skill) {
    throw new OrchestratorError(
      'qaira.orchestrator.skill_not_registered',
      `Skill "${id}" is not registered in the orchestrator's registry.`,
      { workflowId, context: { skillId: id } },
    );
  }
  return skill as Skill<unknown, unknown>;
}

export async function runSkill(
  deps: HandlerDeps,
  skillId: string,
  input: unknown,
  nextState: WorkflowState,
  /** `reuseDurable: false` always calls the model — a repair of the stored result. */
  opts: { reuseDurable?: boolean } = {},
): Promise<HandlerResult> {
  const skill = requireSkill(deps.skills, skillId, deps.workflow.id);

  // A validated output is persisted before the handler returns. If the process stopped before the
  // state transition, resume reuses that exact result instead of repeating a paid model call. A
  // later transition out of this state proves the result was already consumed; that distinction is
  // important for repeatable states such as healing, where a new attempt must run the skill again.
  const entries = deps.auditLogger.listEntries({ workflowId: deps.workflow.id });
  let durableIndex = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const payload = entry.payload as Record<string, unknown>;
    if (
      entry.event === 'artifact.created' &&
      entry.skillId === skillId &&
      payload['kind'] === 'skill_output' &&
      payload['durable'] === true &&
      typeof payload['confidence'] === 'number' &&
      payload['output'] !== undefined
    ) {
      durableIndex = index;
      break;
    }
  }
  if (durableIndex >= 0 && opts.reuseDurable !== false) {
    const alreadyConsumed = entries.slice(durableIndex + 1).some((entry) => {
      const payload = entry.payload as Record<string, unknown>;
      return entry.event === 'workflow.state_changed' && payload['from'] === deps.workflow.state;
    });
    const payload = entries[durableIndex]!.payload as Record<string, unknown>;
    if (!alreadyConsumed) {
      const confidence = payload['confidence'] as number;
      return {
        nextState,
        skillExecution: {
          skillId,
          output: payload['output'],
          confidence,
          cost: { inputTokens: 0, outputTokens: 0, usdCents: 0 },
          persisted: true,
        },
      };
    }
  }

  // F3 pre-flight cost-cap check. Skips when costTracker/costCap
  // weren't supplied (e.g. unit tests, opt-out workflows). The
  // check is conservative — it uses the skill's p50 expected cost
  // (per EXPECTED_COST_BY_SKILL_CENTS). A skill that runs hotter
  // than its p50 still gets caught by the post-skill `enforce()`
  // in runUntilTerminal.
  if (deps.costTracker !== undefined && deps.costCap !== undefined && deps.costCap !== null) {
    const expectedCents = expectedCostCents(skillId);
    const breach = deps.costTracker.wouldExceed(deps.workflow.id, deps.costCap, expectedCents);
    if (breach !== null) {
      const snap = deps.costTracker.current(deps.workflow.id);
      // Audit the pre-flight abort so `qaira history --workflow <id>`
      // tells the user why the workflow stopped where it did.
      deps.auditLogger.append({
        workflowId: deps.workflow.id,
        phase: skill.phase,
        skillId,
        event: 'workflow.cost_cap_exceeded',
        payload: {
          kind: 'preflight',
          breach,
          expectedCents,
          ...snap,
          cap: deps.costCap,
        },
        actor: 'system',
      });
      throw costCapError(
        deps.workflow.id,
        breach,
        snap,
        deps.costCap,
        { skillId, expectedCents },
        typeof deps.args['scope'] === 'string' ? { scope: deps.args['scope'] } : {},
      );
    }
  }

  const result = await deps.skillRunner.run(skill, deps.skillCtx, input);
  deps.auditLogger.append({
    workflowId: deps.workflow.id,
    phase: skill.phase,
    skillId,
    event: 'artifact.created',
    payload: {
      kind: 'skill_output',
      skillId,
      output: result.output as Record<string, unknown>,
      confidence: result.confidence,
      durable: true,
    },
    actor: 'system',
  });
  // Cost is approximated by token count for now; the LLM client computes
  // the per-call cost in cents and passes it back via modelMeta — the
  // orchestrator already audited it during SkillRunner.run, but we also
  // track it in prior for the cumulative-cost cap (W9-T3).
  return {
    nextState,
    skillExecution: {
      skillId,
      output: result.output,
      // The sanity-adjusted confidence — safety gates (heal auto-apply)
      // must read THIS, not the raw self-reported value in the output.
      confidence: result.confidence,
      persisted: true,
      cost: {
        inputTokens: result.modelMeta.usage.inputTokens,
        outputTokens: result.modelMeta.usage.outputTokens,
        // SkillRunner doesn't surface the per-call costUsdCents directly;
        // the audit log has it. For prior-output bookkeeping we store 0
        // here and rely on the audit log as the source of truth for the
        // workflow-level cost (rolled up in W9-T3 cost cap).
        usdCents: 0,
      },
    },
  };
}

/**
 * Resume short-circuit: when re-running a workflow whose gate was
 * already approved/rejected via `qaira review`, the gate handler
 * looks up the gates table and proceeds without re-evaluating. The
 * matrix evaluation (engine.evaluateGate) only fires when no row
 * exists yet for (workflowId, gateType).
 */
export function findResolvedGate(
  deps: HandlerDeps,
  gateType: GateType,
): { status: 'approved' | 'rejected' | 'expired'; gateId: string; reason: string } | null {
  const rows = deps.gatesRepo.listAllForWorkflow?.(deps.workflow.id) ?? [];
  const reviews =
    deps.storage !== undefined ? new ReviewRecordsRepository(deps.storage.db) : undefined;
  for (const g of rows) {
    if (g.gateType !== gateType) continue;
    if (g.status === 'pending') continue;
    // An approval whose proposal changed no longer counts (v0.6 review records).
    if (reviews?.isSuperseded('gate', g.id) === true) continue;
    return {
      status: g.status,
      gateId: g.id,
      reason: g.resolutionReason ?? '',
    };
  }
  return null;
}

/**
 * Run the gate engine for a given gateType + skill that produced the
 * artifact. Translates the GateDecision into a HandlerResult: pass
 * → next state, block → blocked, reject → fail, expire → fail.
 *
 * The skill-id used as the `triggeringSkill` comes from prior outputs
 * (the most recent skill in the relevant phase). Confidence is the
 * runner's adjusted value (see `gateConfidence`); a missing value falls back
 * to 0, which routes the matrix toward the strictest action.
 */
export function runGateEngine(args: {
  deps: HandlerDeps;
  gateType: GateType;
  triggeringSkill: string;
  phase: 'DESIGN' | 'WRITING' | 'EXECUTION';
  output: unknown;
  nextStateOnPass: WorkflowState;
}): HandlerResult {
  // Resume case first.
  let resolved = findResolvedGate(args.deps, args.gateType);
  // The approval is bound to the gated output it was given for: if that output
  // changed since, the approval is dropped and the gate is evaluated afresh.
  if (resolved?.status === 'approved' && args.deps.storage !== undefined) {
    const review = reviewStateFor({
      storage: args.deps.storage,
      kind: 'gate',
      subjectId: resolved.gateId,
      currentProposal: gateProposal(args.gateType, args.triggeringSkill, args.output),
    });
    if (review.state === 'changed' && review.record !== null) {
      new ReviewRecordsRepository(args.deps.storage.db).supersede(
        review.record.id,
        new Date().toISOString(),
      );
      args.deps.auditLogger.append({
        workflowId: args.deps.workflow.id,
        phase: args.phase,
        skillId: args.triggeringSkill,
        event: 'gate.evaluated',
        payload: {
          gateType: args.gateType,
          gateId: resolved.gateId,
          decision: 'approval_invalidated',
          reason: 'the gated output changed after it was approved',
        },
        actor: 'system',
      });
      resolved = findResolvedGate(args.deps, args.gateType);
    }
  }
  if (resolved !== null) {
    if (resolved.status === 'approved') {
      args.deps.auditLogger.append({
        workflowId: args.deps.workflow.id,
        phase: args.phase,
        skillId: args.triggeringSkill,
        event: 'gate.passed',
        payload: {
          gateType: args.gateType,
          gateId: resolved.gateId,
          resumed: true,
          reason: resolved.reason,
        },
        actor: 'system',
      });
      args.deps.events?.emitGateEvaluated(
        args.deps.workflow.id,
        args.gateType === 'design_review' ? 'design_review' : 'writing_review',
        'pass',
      );
      return { nextState: args.nextStateOnPass };
    }
    if (resolved.status === 'rejected' || resolved.status === 'expired') {
      const reason = `gate ${args.gateType} ${resolved.status}: ${resolved.reason || '(no reason)'}`;
      // `qaira review` already logged a human rejection; don't log it twice.
      const alreadyLogged = args.deps.auditLogger
        .listEntries({ workflowId: args.deps.workflow.id })
        .some(
          (e) =>
            e.event === 'gate.rejected' &&
            (e.payload as Record<string, unknown> | null)?.['gateId'] === resolved.gateId,
        );
      if (!alreadyLogged) {
        args.deps.auditLogger.append({
          workflowId: args.deps.workflow.id,
          phase: args.phase,
          skillId: args.triggeringSkill,
          event: 'gate.rejected',
          payload: { gateType: args.gateType, gateId: resolved.gateId, reason },
          actor: 'system',
        });
      }
      // Code first, as on a fresh rejection, so the CLI exits 1 (a user
      // decision) instead of 5 when the workflow is resumed.
      throw new OrchestratorError(
        'qaira.orchestrator.gate_rejected',
        `qaira.orchestrator.gate_rejected: ${reason}`,
        {
          workflowId: args.deps.workflow.id,
          context: { gateType: args.gateType },
        },
      );
    }
  }

  // Fresh evaluation.
  const confidence = gateConfidence(args.deps, args.triggeringSkill, args.output);
  const riskLevel = readRiskLevel(args.deps.prior);
  const payload = buildGatePayload(args.gateType, args.deps.prior);

  const decision: GateDecision = evaluateGate({
    workflowId: args.deps.workflow.id,
    skillId: args.triggeringSkill,
    gateType: args.gateType,
    phase: args.phase,
    mode: args.deps.workflow.mode,
    riskLevel,
    confidence,
    payload,
    gatesRepo: args.deps.gatesRepo,
    auditLogger: args.deps.auditLogger,
    proposal: args.output,
    ...(args.deps.storage !== undefined ? { storage: args.deps.storage } : {}),
    ...(args.deps.gateConfig?.reviewSigning !== undefined
      ? { reviewSigning: args.deps.gateConfig.reviewSigning }
      : {}),
    ...(args.deps.gateConfig?.policy !== undefined ? { policy: args.deps.gateConfig.policy } : {}),
    ...(args.deps.gateConfig?.nonInteractive !== undefined
      ? { nonInteractive: args.deps.gateConfig.nonInteractive }
      : {}),
    ...(args.deps.gateConfig?.autoExpireOnTimeout !== undefined
      ? { autoExpireOnTimeout: args.deps.gateConfig.autoExpireOnTimeout }
      : {}),
    ...(args.deps.gateConfig?.approvedBy !== undefined
      ? { approvedBy: args.deps.gateConfig.approvedBy }
      : {}),
  });

  // Surface the real decision for streaming output (CLI shows ✓ for a
  // pass, ⏸ for a block, ✗ for a rejection — a rejection used to read as
  // "blocked", live test). 'fail' throws below and is reported as blocked.
  args.deps.events?.emitGateEvaluated(
    args.deps.workflow.id,
    args.gateType === 'design_review' ? 'design_review' : 'writing_review',
    decision.kind === 'pass' ? 'pass' : decision.kind === 'reject' ? 'rejected' : 'blocked',
    decision.reason,
  );

  if (decision.kind === 'pass') return { nextState: args.nextStateOnPass };
  if (decision.kind === 'block') {
    return {
      nextState: null,
      blocked: {
        reason: blockedReasonFor(args.gateType, decision.gateId),
        gateId: decision.gateId,
      },
    };
  }
  if (decision.kind === 'reject') {
    throw new OrchestratorError(
      'qaira.orchestrator.gate_rejected',
      // Code first so the stored reason keeps it: the CLI reports a rejected
      // gate as a user decision (exit 1), not an internal error.
      `qaira.orchestrator.gate_rejected: gate ${args.gateType} rejected: ${decision.reason}`,
      {
        workflowId: args.deps.workflow.id,
        context: { gateType: args.gateType, gateId: decision.gateId },
      },
    );
  }
  // 'fail'
  throw new OrchestratorError('qaira.orchestrator.gate_evaluation_failed', decision.reason, {
    workflowId: args.deps.workflow.id,
    context: { gateType: args.gateType },
  });
}

/**
 * The confidence a gate decides on: the runner's adjusted confidence for the
 * skill that produced the artifact (its latest `skill.completed`, so a repair
 * counts), falling back to the model's self-reported value. Gating on the raw
 * self-report let a model that always says 0.90 pass every FULL-mode gate
 * (OpenAI live run).
 *
 * @param deps Handler deps (workflow id + audit log).
 * @param skillId The skill that produced the gated artifact.
 * @param output That skill's output.
 */
export function gateConfidence(deps: HandlerDeps, skillId: string, output: unknown): number {
  const entries = deps.auditLogger.listEntries({ workflowId: deps.workflow.id });
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.event !== 'skill.completed' || e.skillId !== skillId) continue;
    const c = (e.payload as Record<string, unknown> | null)?.['confidence'];
    if (typeof c === 'number') return c;
  }
  return readConfidence(output);
}

export function readConfidence(output: unknown): number {
  if (!output || typeof output !== 'object') return 0;
  const c = (output as Record<string, unknown>)['selfReportedConfidence'];
  return typeof c === 'number' ? c : 0;
}

export function readRiskLevel(prior: Record<string, unknown>): RiskLevel {
  const risk = prior['risk.score'] as Record<string, unknown> | undefined;
  if (risk === undefined) return 'MEDIUM';
  const overall = risk['overallLevel'];
  if (overall === 'LOW' || overall === 'MEDIUM' || overall === 'HIGH' || overall === 'CRITICAL') {
    return overall;
  }
  return 'MEDIUM';
}

export function buildGatePayload(
  gateType: GateType,
  prior: Record<string, unknown>,
): Record<string, unknown> {
  // The payload is what `qaira review` renders in the gate-preview
  // block. For v0.1 we surface a tight summary of the relevant
  // artifact: design.* output for design_review, write.* output for
  // writing_review. Anything richer can be hydrated by the review
  // command from the full audit log.
  if (gateType === 'design_review') {
    const designKey = Object.keys(prior).find((k) => k.startsWith('design.'));
    const design = designKey !== undefined ? (prior[designKey] as Record<string, unknown>) : null;
    const designSpec = design?.['designSpec'] as Record<string, unknown> | undefined;
    return {
      designSkill: designKey ?? null,
      featureName: designSpec?.['featureName'] ?? null,
      suiteName: designSpec?.['suiteName'] ?? null,
      scenarioCount: Array.isArray(designSpec?.['scenarios'])
        ? (designSpec['scenarios'] as unknown[]).length
        : null,
      reasoning: design?.['reasoning'] ?? null,
    };
  }
  if (gateType === 'writing_review') {
    const writeKey = Object.keys(prior).find((k) => k.startsWith('write.'));
    const write = writeKey !== undefined ? (prior[writeKey] as Record<string, unknown>) : null;
    const files = Array.isArray(write?.['files']) ? (write['files'] as unknown[]) : [];
    return {
      writeSkill: writeKey ?? null,
      fileCount: files.length,
      qairaMdSuggestionCount: Array.isArray(write?.['qairaMdSuggestions'])
        ? (write['qairaMdSuggestions'] as unknown[]).length
        : 0,
      reasoning: write?.['reasoning'] ?? null,
    };
  }
  return {};
}

export function notImplemented(state: WorkflowState, ticket: string): Handler {
  return async (deps) => {
    throw new OrchestratorError(
      'qaira.orchestrator.state_not_implemented',
      `Workflow state "${state}" is not yet wired up (lands in ${ticket}).`,
      { workflowId: deps.workflow.id, context: { state } },
    );
  };
}

// ── Helpers for design.* / write.* picking ──────────────────────────

export function pickDesignSkill(testType: string): string {
  if (testType === 'api') return 'design.api';
  if (testType === 'visual') return 'design.visual';
  return 'design.web';
}

export function pickWriteSkill(testType: string): string {
  if (testType === 'api') return 'write.api';
  return 'write.web';
}

// ── Helpers for skill-input construction ────────────────────────────

export function stringArrayArg(args: Record<string, unknown>, key: string): string[] {
  const v = args[key];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return [];
}

/**
 * Build the appContext object shared by design.* and write.* inputs.
 * Pulls baseUrl / knownSelectors / locatorPreference from workflow.args
 * with the v0.1 defaults: locatorPreference falls back to
 * `[data-testid, role, text]` per the SkillPromptLibrary defaults.
 */
export function buildAppContext(args: Record<string, unknown>): Record<string, unknown> {
  const ctx: Record<string, unknown> = {
    knownSelectors: stringArrayArg(args, 'knownSelectors'),
    locatorPreference: (() => {
      const v = args['locatorPreference'];
      if (Array.isArray(v)) {
        const filtered = v.filter((x): x is string => typeof x === 'string');
        if (filtered.length > 0) return filtered;
      }
      return ['data-testid', 'role', 'text'];
    })(),
    // The attribute getByTestId() resolves against (default data-testid).
    // write.web emits a `test.use({ testIdAttribute })` when this differs
    // so generated specs run regardless of the user's playwright.config.
    testIdAttribute:
      typeof args['testIdAttribute'] === 'string' ? args['testIdAttribute'] : 'data-testid',
  };
  if (typeof args['baseUrl'] === 'string') ctx['baseUrl'] = args['baseUrl'];
  // The project's fixtures module, inspected by `qaira test` (v0.6).
  const fixtures = args['projectFixtures'];
  if (fixtures !== null && typeof fixtures === 'object') ctx['projectFixtures'] = fixtures;
  // The project's helper modules, read from their types by `qaira test`.
  if (Array.isArray(args['projectHelpers'])) ctx['projectHelpers'] = args['projectHelpers'];
  return ctx;
}
