/**
 * F5 regression: project memory → write.* skill prompt threading.
 *
 * The live-API E2E observation that triggered this test: the
 * sample-web-app has `data-testid="page-title"` and other testids
 * on its login/signup pages. We added them in B7. The generated
 * Playwright spec invented its own selectors (`#email`,
 * `[name="email"]`) instead of using the data-testid hints from
 * QAIRA.md's "Test Conventions" section.
 *
 * The threading SHOULD be:
 *
 *   CLI loads QAIRA.md  →  loadProjectMemory()  →  ProjectMemory
 *     ↓ passed via startOpts.qairaMemoryFull
 *   Orchestrator builds skillCtx with qairaMemoryFull set
 *     ↓
 *   SkillRunner.run sees qairaMemoryFull → calls sliceProjectMemory
 *     with the skill's section selector (write.web gets
 *     ['Test Conventions', 'Known Flakiness', 'Test Data'])
 *     ↓
 *   The skill's systemPrompt(effectiveCtx, input) renders the
 *     sliced memory verbatim into its prompt text.
 *
 * This test asserts every step in that chain by rendering the
 * write.web system prompt against a synthetic QAIRA.md and
 * looking for the locator-preference hint.
 */
import { describe, expect, it } from 'vitest';
import { parseProjectMemory, sliceProjectMemory } from '../../../src/memory/parse.js';
import { getMemorySectionsForSkill } from '../../../src/memory/sections-per-skill.js';

const SAMPLE_QAIRA_MD = `# Qaira Project Memory

## Project Overview

qaira-demo-app — a tiny todo app for the live E2E.

## Stack

- **Frontend:** vanilla HTML
- **Test framework:** Playwright

## Test Conventions

- **Test directory:** \`tests/\`
- **Spec naming:** \`<feature>.spec.ts\`
- **Locator preference:** \`data-testid\` > \`role\` > \`text\`
- **Avoid:** CSS class selectors (volatile), absolute XPath

## Risk Hotspots

- Authentication flow (PII, lockout logic)

## Known Flakiness

- _(none yet)_

## Test Data

- **PII rule:** never use real emails — always \`*@qaira.test\`
`;

describe('F5 — project memory slice for write.web', () => {
  it('parses the canonical QAIRA.md template sections', () => {
    const parsed = parseProjectMemory(SAMPLE_QAIRA_MD);
    // The five sections our template defines.
    expect([...parsed.sections.keys()].sort()).toEqual(
      [
        'Known Flakiness',
        'Project Overview',
        'Risk Hotspots',
        'Stack',
        'Test Conventions',
        'Test Data',
      ].sort(),
    );
  });

  it('routes write.web to ["Test Conventions", "Known Flakiness", "Test Data"]', () => {
    expect(getMemorySectionsForSkill('write.web')).toEqual([
      'Test Conventions',
      'Known Flakiness',
      'Test Data',
    ]);
  });

  it('sliceProjectMemory keeps Locator preference verbatim for write.web', () => {
    const parsed = parseProjectMemory(SAMPLE_QAIRA_MD);
    const slice = sliceProjectMemory(parsed, getMemorySectionsForSkill('write.web'));
    expect(slice).toContain('Test Conventions');
    expect(slice).toContain('Locator preference');
    expect(slice).toContain('data-testid');
    expect(slice).toMatch(/data-testid.*role.*text/);
    // The slice MUST also drop sections the skill doesn't need (no
    // Project Overview leakage; that's only for design + defect.create).
    expect(slice).not.toContain('Project Overview');
    expect(slice).not.toContain('Authentication flow');
  });

  it('design.web receives the full file (slice="all")', () => {
    expect(getMemorySectionsForSkill('design.web')).toBe('all');
    const parsed = parseProjectMemory(SAMPLE_QAIRA_MD);
    const slice = sliceProjectMemory(parsed, getMemorySectionsForSkill('design.web'));
    // 'all' returns the raw file verbatim.
    expect(slice).toBe(SAMPLE_QAIRA_MD);
    expect(slice).toContain('Project Overview');
    expect(slice).toContain('Risk Hotspots');
    expect(slice).toContain('Locator preference');
  });
});

// The skills-side system-prompt round-trip lives in
// packages/skills/test/unit/writing/web.test.ts to avoid the
// runtime→skills import cycle (skills depends on runtime types).
// The slice → prompt-text join is exercised there with the
// `projectMemory` slice as input.
