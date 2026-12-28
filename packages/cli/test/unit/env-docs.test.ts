/**
 * Live test: `doctor --env` printed only ANTHROPIC_API_KEY and settings such
 * as QAIRA_LLM_TIMEOUT_MS were undocumented. Every user-facing variable is
 * listed by `doctor --env` and documented in docs/commands.md.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV_SETTINGS } from '@qaira/runtime';
import { describe, expect, it } from 'vitest';
import { formatEnvSnapshot } from '../../src/commands/doctor.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const commandsDoc = readFileSync(path.resolve(here, '../../../../docs/commands.md'), 'utf-8');

describe('environment variables', () => {
  it('docs/commands.md documents every setting doctor --env lists', () => {
    for (const s of ENV_SETTINGS) expect(commandsDoc, s.name).toContain(`| \`${s.name}\``);
  });

  it('doctor --env text shows both keys and every setting, secrets by length only', () => {
    const text = formatEnvSnapshot({
      anthropicApiKey: { present: true, length: 106 },
      openaiApiKey: { present: false, length: 0 },
      settings: [
        { name: 'QAIRA_LLM_TIMEOUT_MS', description: 'idle', set: true, value: '300000' },
        { name: 'QAIRA_AUDIT_KEY', description: 'key', set: true, length: 64 },
        { name: 'QAIRA_PROFILE', description: 'profile', set: false },
      ],
    });
    expect(text).toContain('ANTHROPIC_API_KEY: set (length 106)');
    expect(text).toContain('OPENAI_API_KEY: not set');
    expect(text).toContain('QAIRA_LLM_TIMEOUT_MS: 300000');
    expect(text).toContain('QAIRA_AUDIT_KEY: set (length 64)');
    expect(text).toContain('QAIRA_PROFILE: not set');
  });
});
