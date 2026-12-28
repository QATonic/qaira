/**
 * Per-skill p50 expected cost in USD cents, used by the F3 pre-flight
 * cost-cap check. Values calibrated from the live-API E2E run on
 * Anthropic Sonnet 4.6:
 *
 *   requirements.intake   ¢4    (2147 in / 2033 out)
 *   risk.score            ¢3    (2331 in / 1033 out)
 *   design.web            ¢14   (4530 in / 7954 out)
 *   design.api            ¢25   (~7000 in / ~15000 out)
 *   write.web             ¢20   (9333 in / 11413 out)
 *   write.api             ¢25   (~10000 in / ~15000 out)
 *   classify.result       ¢2    (small failure-block input)
 *   heal.locator          ¢8    (medium DOM)
 *   defect.create         ¢3
 *   explore.charter       ¢15   (multi-turn but small per turn)
 *   visual.diff           ¢2
 *
 * Unknown skill ids fall back to `DEFAULT_EXPECTED_CENTS` (¢10) — a
 * conservative middle value. The pre-flight is a hint, not a hard
 * boundary; `CostTracker.enforce` post-completion is the real
 * tamper-evident enforcement (per CLAUDE.md hard-rule §7).
 *
 * Recalibrate when:
 *   - Switching tier-2 models (e.g. Sonnet → Haiku for cheap skills)
 *   - A skill's prompt grows materially (more tokens → higher cost)
 *
 * Anchor the calibration to a live run by sorting the audit log's
 * `model.called` events by skill_id and reading the cost column.
 */

export const EXPECTED_COST_BY_SKILL_CENTS: Readonly<Record<string, number>> = {
  'requirements.intake': 4,
  'risk.score': 3,
  'design.web': 14,
  'design.api': 25,
  'design.visual': 10,
  'write.web': 20,
  'write.api': 25,
  'classify.result': 2,
  'heal.locator': 8,
  'defect.create': 3,
  'explore.charter': 15,
  'visual.diff': 2,
};

export const DEFAULT_EXPECTED_CENTS = 10;

/** Look up the p50 expected cost for a skill id. */
export function expectedCostCents(skillId: string): number {
  return EXPECTED_COST_BY_SKILL_CENTS[skillId] ?? DEFAULT_EXPECTED_CENTS;
}
