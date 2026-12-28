import { describe, expect, it } from 'vitest';
import { writeApiSkill } from '../../../src/writing/api.js';

const ctx = { workflowId: 'wf', projectMemory: '', prior: {} } as never;
const input = { apiContext: { authScheme: 'bearer' } } as never;

// OpenAI live run (O9): with API_BASE_URL=https://host/v9, `request.get('/users')`
// resolved to https://host/users — Playwright resolves paths with `new URL()`,
// so a leading slash (or a base without a trailing slash) drops the base path.
describe('write.api prompt — base URL with a path', () => {
  const prompt = writeApiSkill.systemPrompt(ctx, input);

  it('keeps a trailing slash on the base URL', () => {
    expect(prompt).toContain(".replace(/\\/?$/, '/')");
  });

  it('asks for request paths without a leading slash', () => {
    expect(prompt).toMatch(/without a leading slash/);
    expect(prompt).not.toMatch(/request\.get\('\/products'\)/);
    expect(prompt).not.toMatch(/request\.post\("\//);
  });

  // OpenAI live run (O19): an unset token produced "Authorization: Bearer undefined".
  it('fails clearly when the token variable is unset', () => {
    expect(prompt).toMatch(/Bearer undefined/);
  });
});

// v0.6 live benchmark: Sonnet 5.5 and GPT-6.1 Sol read expected values from
// environment variables nobody sets, so every generated test failed at once.
describe('writer prompts — test data must be supplied', () => {
  it('tells write.api and write.web to assert the contract instead of demanding data', async () => {
    const { writeWebSkill } = await import('../../../src/writing/web.js');
    const web = writeWebSkill.systemPrompt(ctx, {
      designSpec: { featureName: 'f', suiteName: 's', scenarios: [] },
      appContext: {
        locatorPreference: [],
        knownSelectors: [],
        testIdAttribute: 'data-testid',
        framework: 'playwright',
        pomMode: 'auto',
      },
      testDir: 'tests',
    } as never);
    for (const prompt of [writeApiSkill.systemPrompt(ctx, input), web]) {
      expect(prompt).toContain('Never make a test depend on an environment variable');
      expect(prompt).toContain('assert what is known');
    }
  });
});
