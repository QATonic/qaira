import type { SectionSelector } from './parse.js';

/**
 * Per-skill project-memory slicing rules. Architecture §12 + SkillPrompt
 * Library "Cross-skill conventions": "The full file is included in
 * design skills; only conventions + flakiness in writing skills; only
 * oracles in classify.result; etc."
 *
 * Each entry maps a v0.1 skill id to either:
 *   - `'all'`: inject the entire raw QAIRA.md
 *   - `string[]`: inject only these sections, in this order
 *
 * Section names match the QAIRA.md template emitted by `qaira init`
 * (W1-T6). Unknown sections are silently dropped by sliceProjectMemory,
 * so users with custom QAIRA.md layouts won't error — they just get
 * less context until they add the named sections.
 *
 * Unknown skill ids fall back to `'all'` (safe default).
 */
export const MEMORY_SECTIONS_PER_SKILL: Readonly<Record<string, SectionSelector>> = {
  // Phase 1 — Requirements & Risk
  'requirements.intake': 'all',
  'risk.score': ['Risk Hotspots', 'Domain Oracles', 'Project Overview'],

  // Phase 2 — Design (full context — designers see everything)
  'design.web': 'all',
  'design.api': 'all',
  'design.visual': 'all',

  // Phase 3 — Writing (conventions + flakiness, per the doc)
  'write.web': ['Test Conventions', 'Known Flakiness', 'Test Data'],
  'write.api': ['Test Conventions', 'Known Flakiness', 'Test Data'],

  // Phase 5 — Execution & Triage
  'execute.playwright': ['Test Conventions', 'CI Context'],
  'classify.result': ['Domain Oracles', 'Known Flakiness'],
  'heal.locator': ['Test Conventions', 'Known Flakiness'],
  // No Domain Oracles: a report states what this failure showed, and the
  // oracles (often still the `qaira init` examples) are not evidence of it (defect 19).
  'defect.create': ['Project Overview'],

  // Phase 8A — Specialized
  'visual.diff': ['Domain Oracles', 'Risk Hotspots', 'Known Flakiness'],
  'explore.charter': 'all',
};

/**
 * Resolve the section selector for a skill. Defaults to `'all'` so a new
 * skill that hasn't yet been added to the table still gets full context
 * (safe default — better to over-include than to silently inject nothing).
 */
export function getMemorySectionsForSkill(skillId: string): SectionSelector {
  return MEMORY_SECTIONS_PER_SKILL[skillId] ?? 'all';
}
