import { describe, expect, it } from 'vitest';
import {
  MEMORY_SECTIONS_PER_SKILL,
  getMemorySectionsForSkill,
} from '../../../src/memory/sections-per-skill.js';

describe('MEMORY_SECTIONS_PER_SKILL', () => {
  it('covers every v0.1 skill id', () => {
    const v01Skills = [
      'requirements.intake',
      'risk.score',
      'design.web',
      'design.api',
      'design.visual',
      'write.web',
      'write.api',
      'execute.playwright',
      'classify.result',
      'heal.locator',
      'visual.diff',
      'explore.charter',
      'defect.create',
    ];
    for (const id of v01Skills) {
      expect(MEMORY_SECTIONS_PER_SKILL[id]).toBeDefined();
    }
  });

  it("design skills get the full file ('all') per Architecture §12", () => {
    expect(MEMORY_SECTIONS_PER_SKILL['design.web']).toBe('all');
    expect(MEMORY_SECTIONS_PER_SKILL['design.api']).toBe('all');
    expect(MEMORY_SECTIONS_PER_SKILL['design.visual']).toBe('all');
  });

  it('write skills get conventions + known flakiness (per the doc)', () => {
    const w = MEMORY_SECTIONS_PER_SKILL['write.web'];
    expect(Array.isArray(w)).toBe(true);
    expect(w).toContain('Test Conventions');
    expect(w).toContain('Known Flakiness');
    expect(MEMORY_SECTIONS_PER_SKILL['write.api']).toContain('Test Conventions');
    expect(MEMORY_SECTIONS_PER_SKILL['write.api']).toContain('Known Flakiness');
  });

  it('classify.result gets oracles (per the doc)', () => {
    const c = MEMORY_SECTIONS_PER_SKILL['classify.result'];
    expect(Array.isArray(c)).toBe(true);
    expect(c).toContain('Domain Oracles');
  });

  // Defect 19: QAIRA.md's oracles are not evidence for a specific failure;
  // defect.create took the template's example oracle as fact.
  it('defect.create does not get Domain Oracles', () => {
    expect(MEMORY_SECTIONS_PER_SKILL['defect.create']).toEqual(['Project Overview']);
  });

  it("explore.charter gets the full file ('all')", () => {
    expect(MEMORY_SECTIONS_PER_SKILL['explore.charter']).toBe('all');
  });
});

describe('getMemorySectionsForSkill', () => {
  it('returns the documented section list for known ids', () => {
    expect(getMemorySectionsForSkill('design.web')).toBe('all');
    expect(getMemorySectionsForSkill('write.web')).toContain('Test Conventions');
  });

  it("falls back to 'all' for unknown skill ids (safe default)", () => {
    expect(getMemorySectionsForSkill('not.a.skill')).toBe('all');
    expect(getMemorySectionsForSkill('')).toBe('all');
  });
});
