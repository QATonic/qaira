import { describe, expect, it } from 'vitest';
import { validationReportIsNew, type ShownValidation } from '../../../src/commands/test.js';

const warning = { code: 'qaira.validation.base_url_unconfigured', message: 'no baseURL' };

// OpenAI live run: `test --run` printed "generation.validation ✓ passed" twice —
// the pre-execution report lacks the generation-only warning, so it differed.
describe('validationReportIsNew', () => {
  it('skips a later report with the same status and nothing new', () => {
    const shown: ShownValidation = { diagnostics: new Set() };
    expect(validationReportIsNew({ status: 'passed', diagnostics: [warning] }, shown)).toBe(true);
    expect(validationReportIsNew({ status: 'passed', diagnostics: [] }, shown)).toBe(false);
    expect(validationReportIsNew({ status: 'passed', diagnostics: [warning] }, shown)).toBe(false);
  });

  it('prints a report whose status changed or that adds a diagnostic', () => {
    const shown: ShownValidation = { diagnostics: new Set() };
    validationReportIsNew({ status: 'failed', diagnostics: [warning] }, shown);
    expect(validationReportIsNew({ status: 'passed', diagnostics: [] }, shown)).toBe(true);
    expect(
      validationReportIsNew(
        { status: 'passed', diagnostics: [{ code: 'x', message: 'new problem' }] },
        shown,
      ),
    ).toBe(true);
  });
});
