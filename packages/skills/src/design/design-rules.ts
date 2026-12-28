import type { DesignSpec } from '@qaira/shared';

/**
 * Shared DesignSpec confidence rules used by BOTH design.web and
 * design.api, so the two can't silently diverge (the bug that left
 * design.api without an R-COV factor at all).
 *
 * The key property: coverage is verified against the ACTUAL scenarios
 * array, not the model's self-reported `requirementCoverage.scenarioIds`.
 * A requirement whose listed scenario ids don't exist in
 * `designSpec.scenarios` does NOT count as covered — otherwise a model
 * could claim full coverage with hallucinated ids.
 */

type Spec = Pick<DesignSpec, 'scenarios' | 'coverageNotes'>;

/**
 * R-COV: fraction of requirements genuinely covered. A requirement is
 * covered iff its `requirementCoverage` entry lists ≥1 scenario id that
 * actually exists in `designSpec.scenarios`. Returns 1 when there are no
 * requirements to cover.
 */
export function requirementCoverageFactor(
  designSpec: Spec,
  requirementIds: readonly string[],
): number {
  if (requirementIds.length === 0) return 1;
  const realScenarioIds = new Set(designSpec.scenarios.map((s) => s.id));
  const covered = new Set(
    designSpec.coverageNotes.requirementCoverage
      .filter((c) => c.scenarioIds.some((id) => realScenarioIds.has(id)))
      .map((c) => c.requirementId),
  );
  const hit = requirementIds.filter((id) => covered.has(id)).length;
  return hit / requirementIds.length;
}

/**
 * How many `requirementCoverage` entries reference scenario ids that do
 * NOT exist in the scenarios array. >0 means the coverage map is partly
 * fabricated — callers penalise on this.
 */
export function fabricatedCoverageCount(designSpec: Spec): number {
  const realScenarioIds = new Set(designSpec.scenarios.map((s) => s.id));
  let bad = 0;
  for (const c of designSpec.coverageNotes.requirementCoverage) {
    if (c.scenarioIds.length > 0 && !c.scenarioIds.some((id) => realScenarioIds.has(id))) bad++;
  }
  return bad;
}

type SpecScenario = DesignSpec['scenarios'][number];

/**
 * `--scope minimal` selection (live test: minimal still produced 7–22
 * scenarios). Returns the ids to keep, in original order:
 *
 *   1. `mustKeep` (design.api: one happy path + one negative per endpoint);
 *   2. greedily, the happy-path scenario covering the most still-uncovered
 *      requirements, until every requirement is covered (then any other
 *      non-negative type, then negatives, for requirements with no happy path);
 *   3. one negative scenario when none was kept yet, preferring
 *      `preferNegative` matches (an unauthorized path for auth features).
 */
export function minimalScenarioIds(
  scenarios: readonly SpecScenario[],
  requirementIds: readonly string[],
  opts: {
    mustKeep?: readonly string[];
    preferNegative?: (s: SpecScenario) => boolean;
  } = {},
): string[] {
  const kept = new Set(opts.mustKeep ?? []);
  const uncovered = new Set(
    requirementIds.length > 0 ? requirementIds : scenarios.flatMap((s) => s.requirementIds),
  );
  for (const s of scenarios) {
    if (kept.has(s.id)) for (const r of s.requirementIds) uncovered.delete(r);
  }
  const passes: Array<(s: SpecScenario) => boolean> = [
    (s) => s.testType === 'happy_path',
    (s) => s.testType !== 'negative',
    () => true,
  ];
  for (const eligible of passes) {
    for (;;) {
      let best: SpecScenario | undefined;
      let bestGain = 0;
      for (const s of scenarios) {
        if (kept.has(s.id) || !eligible(s)) continue;
        const gain = s.requirementIds.filter((r) => uncovered.has(r)).length;
        if (gain > bestGain) {
          best = s;
          bestGain = gain;
        }
      }
      if (best === undefined) break;
      kept.add(best.id);
      for (const r of best.requirementIds) uncovered.delete(r);
    }
  }
  const byId = new Map(scenarios.map((s) => [s.id, s]));
  if (![...kept].some((id) => byId.get(id)?.testType === 'negative')) {
    const negatives = scenarios.filter((s) => s.testType === 'negative');
    const negative = negatives.find((s) => opts.preferNegative?.(s) === true) ?? negatives[0];
    if (negative !== undefined) kept.add(negative.id);
  }
  return scenarios.filter((s) => kept.has(s.id)).map((s) => s.id);
}

/**
 * The spec restricted to `keepIds`: the coverage map lists only kept
 * scenarios (so it stays honest) and the technique list is recomputed.
 * Returns `spec` itself when nothing was dropped.
 */
export function restrictDesignSpec<S extends DesignSpec>(spec: S, keepIds: readonly string[]): S {
  if (keepIds.length === spec.scenarios.length) return spec;
  const keep = new Set(keepIds);
  const scenarios = spec.scenarios.filter((s) => keep.has(s.id));
  return {
    ...spec,
    scenarios,
    coverageNotes: {
      ...spec.coverageNotes,
      requirementCoverage: spec.coverageNotes.requirementCoverage.map((c) => ({
        requirementId: c.requirementId,
        scenarioIds: c.scenarioIds.filter((id) => keep.has(id)),
      })),
      designTechniquesUsed: [...new Set(scenarios.map((s) => s.designTechnique))],
    },
  };
}

/**
 * The spec with `featureName` set to the requested name (`--feature-name`, or
 * the detected one) so generated file names follow it; `spec` itself when it
 * already matches or no name was given.
 */
export function withFeatureName<S extends DesignSpec>(spec: S, featureName: string): S {
  const name = featureName.trim();
  return name.length === 0 || spec.featureName === name ? spec : { ...spec, featureName: name };
}
