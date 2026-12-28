import { describe, expect, it } from 'vitest';
import {
  capturedChildEnv,
  isWithheldFromChildren,
  withholdFromChildProcesses,
} from '../../../src/internal/child-env.js';

// Defect 6: captured Playwright children run without colour.
describe('capturedChildEnv', () => {
  it('forces colour off, drops NO_COLOR and keeps everything else', () => {
    const parent = { PATH: '/bin', NO_COLOR: '1', FORCE_COLOR: '3', HOME: '/h' };
    const env = capturedChildEnv({ QAIRA_CAPTURE_URL: 'http://x' }, parent);
    expect(env).toEqual({
      PATH: '/bin',
      HOME: '/h',
      QAIRA_CAPTURE_URL: 'http://x',
      FORCE_COLOR: '0',
    });
    // The parent environment is not modified.
    expect(parent.NO_COLOR).toBe('1');
  });

  it('a caller cannot turn colour back on', () => {
    expect(capturedChildEnv({ FORCE_COLOR: '1' }, {}).FORCE_COLOR).toBe('0');
  });
});

// Generated tests run with this environment; Qaira's own credentials must not reach them.
describe('capturedChildEnv withholds the credentials Qaira holds', () => {
  it('drops provider, Qaira and integration keys but keeps the app credentials tests read', () => {
    const parent = {
      PATH: '/bin',
      ANTHROPIC_API_KEY: 'sk-ant-x',
      OPENAI_API_KEY: 'sk-x',
      OPENAI_ORG_KEY: 'org-x',
      QAIRA_AUDIT_KEY: 'audit',
      QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY: 'pem',
      GITHUB_TOKEN: 'ghp_x',
      JIRA_API_TOKEN: 'jira',
      // Generated API tests and users' own tests read these; they must survive.
      QAIRA_BEARER_TOKEN: 'app-token',
      QAIRA_API_KEY: 'app-key',
      TEST_USER_PASSWORD: 'hunter2',
      QAIRA_AUDIT_KEY_FILE: '/k',
    };
    const env = capturedChildEnv({}, parent);
    expect(Object.keys(env).sort()).toEqual(
      [
        'FORCE_COLOR',
        'PATH',
        'QAIRA_API_KEY',
        'QAIRA_AUDIT_KEY_FILE',
        'QAIRA_BEARER_TOKEN',
        'TEST_USER_PASSWORD',
      ].sort(),
    );
  });

  it('withholds the names the resolved config points at, case-insensitively', () => {
    withholdFromChildProcesses(['MY_CLAUDE_KEY', '  ']);
    expect(isWithheldFromChildren('my_claude_key')).toBe(true);
    expect(capturedChildEnv({}, { MY_CLAUDE_KEY: 'k', PATH: '/bin' })).not.toHaveProperty(
      'MY_CLAUDE_KEY',
    );
  });

  it('never withholds what the caller sets explicitly', () => {
    expect(capturedChildEnv({ GITHUB_TOKEN: 'set-by-qaira' }, {}).GITHUB_TOKEN).toBe(
      'set-by-qaira',
    );
  });
});
