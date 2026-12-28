/**
 * Agent core ticket A6: the agent's system prompt.
 */
import { describe, expect, it } from 'vitest';
import { buildAgentSystemPrompt } from '../../../src/agent/system-prompt.js';
import type { ProjectFacts } from '../../../src/agent/tools/read.js';

const facts: ProjectFacts = {
  baseUrl: 'http://127.0.0.1:4318',
  origins: ['http://127.0.0.1:4318'],
  testDir: 'tests',
  mode: 'LITE',
  provider: 'openai',
  model: 'gpt-6.1-sol',
  fixtures: 'tests/fixtures.ts',
};

describe('buildAgentSystemPrompt', () => {
  it('states the core rules, the project facts and the untrusted-content rule', () => {
    const prompt = buildAgentSystemPrompt({ facts, mode: 'LITE', interactive: true });
    expect(prompt).toContain('Verdicts come only from run_tests');
    expect(prompt).toContain('Never invent URLs, routes, test accounts');
    expect(prompt).toContain('App base URL: http://127.0.0.1:4318');
    expect(prompt).toContain('Fixtures module: tests/fixtures.ts');
    expect(prompt).toContain('Model: gpt-6.1-sol (openai)');
    expect(prompt).toMatch(/<untrusted-content> tags/);
  });

  it('describes each mode’s permissions as the policy table does', () => {
    expect(buildAgentSystemPrompt({ facts, mode: 'LITE', interactive: true })).toContain(
      "writing test files is asked every time; running tests and requests that change the app's data are asked once per session",
    );
    expect(buildAgentSystemPrompt({ facts, mode: 'TRUST', interactive: true })).toContain(
      'writing test files is allowed',
    );
  });

  it('tells a headless session that no one can answer, so it reports instead of asking', () => {
    const prompt = buildAgentSystemPrompt({ facts, mode: 'LITE', interactive: false });
    expect(prompt).toContain('No one can answer questions or prompts in this session');
    expect(prompt).not.toContain('can answer questions; ask when a choice is theirs');
  });

  it('includes the project memory, and says when no base URL is configured', () => {
    const { baseUrl: _b, ...noUrl } = facts;
    const prompt = buildAgentSystemPrompt({
      facts: { ...noUrl, origins: [] },
      mode: 'FULL',
      interactive: true,
      projectMemory: '## Conventions\nUse data-testid.',
    });
    expect(prompt).toContain('App base URL: not configured');
    expect(prompt).toContain('Use data-testid.');
  });
});
