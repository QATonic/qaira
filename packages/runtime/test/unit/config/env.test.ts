import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ENV_SETTINGS,
  readAnthropicApiKey,
  readMsSetting,
  readOpenAiApiKey,
  readProviderApiKey,
  snapshotEnv,
} from '../../../src/config/env.js';

let originalAnthropic: string | undefined;
let originalOpenai: string | undefined;
beforeEach(() => {
  originalAnthropic = process.env['ANTHROPIC_API_KEY'];
  originalOpenai = process.env['OPENAI_API_KEY'];
  // Snapshot tests assert an exact shape, so clear OPENAI by default.
  delete process.env['OPENAI_API_KEY'];
});
afterEach(() => {
  const restore = (name: string, val: string | undefined): void => {
    if (val === undefined) delete process.env[name];
    else process.env[name] = val;
  };
  restore('ANTHROPIC_API_KEY', originalAnthropic);
  restore('OPENAI_API_KEY', originalOpenai);
});

describe('readAnthropicApiKey', () => {
  it('returns the env value when set', () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test-1234';
    expect(readAnthropicApiKey()).toBe('sk-ant-test-1234');
  });

  it('returns undefined when env var is unset', () => {
    delete process.env['ANTHROPIC_API_KEY'];
    expect(readAnthropicApiKey()).toBeUndefined();
  });

  it('returns undefined when env var is empty', () => {
    process.env['ANTHROPIC_API_KEY'] = '';
    expect(readAnthropicApiKey()).toBeUndefined();
  });

  it('returns undefined when env var is only whitespace', () => {
    process.env['ANTHROPIC_API_KEY'] = '   ';
    expect(readAnthropicApiKey()).toBeUndefined();
  });
});

describe('readOpenAiApiKey', () => {
  it('returns the env value when set, undefined when unset/blank', () => {
    process.env['OPENAI_API_KEY'] = 'sk-openai-test';
    expect(readOpenAiApiKey()).toBe('sk-openai-test');
    process.env['OPENAI_API_KEY'] = '   ';
    expect(readOpenAiApiKey()).toBeUndefined();
    delete process.env['OPENAI_API_KEY'];
    expect(readOpenAiApiKey()).toBeUndefined();
  });
});

describe('readProviderApiKey', () => {
  it('reads the provider-conventional var', () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-x';
    process.env['OPENAI_API_KEY'] = 'sk-openai-y';
    expect(readProviderApiKey('anthropic')).toBe('sk-ant-x');
    expect(readProviderApiKey('openai')).toBe('sk-openai-y');
  });

  it('honors an explicit env-var name override', () => {
    process.env['MY_CUSTOM_KEY'] = 'sk-custom';
    try {
      expect(readProviderApiKey('openai', 'MY_CUSTOM_KEY')).toBe('sk-custom');
    } finally {
      delete process.env['MY_CUSTOM_KEY'];
    }
  });
});

describe('snapshotEnv', () => {
  it('reports anthropicApiKey.present=true with the right length when set', () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test-1234';
    expect(snapshotEnv()).toMatchObject({
      anthropicApiKey: { present: true, length: 16 },
      openaiApiKey: { present: false, length: 0 },
    });
  });

  it('reports both keys present=false with length=0 when unset', () => {
    delete process.env['ANTHROPIC_API_KEY'];
    expect(snapshotEnv()).toMatchObject({
      anthropicApiKey: { present: false, length: 0 },
      openaiApiKey: { present: false, length: 0 },
    });
  });

  it('reports openaiApiKey when OPENAI_API_KEY is set', () => {
    delete process.env['ANTHROPIC_API_KEY'];
    process.env['OPENAI_API_KEY'] = 'sk-openai-123';
    expect(snapshotEnv()).toMatchObject({
      anthropicApiKey: { present: false, length: 0 },
      openaiApiKey: { present: true, length: 13 },
    });
  });

  it('never includes the actual key value (redaction guarantee)', () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-secret-do-not-leak';
    const snap = snapshotEnv();
    const json = JSON.stringify(snap);
    expect(json).not.toContain('sk-ant-secret-do-not-leak');
    expect(json).not.toContain('sk-ant');
  });
});

describe('snapshotEnv — settings (live test: doctor --env omitted variables)', () => {
  const NAMES = ['QAIRA_LLM_TIMEOUT_MS', 'QAIRA_AUDIT_KEY'] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const n of NAMES) saved[n] = process.env[n];
  });
  afterEach(() => {
    for (const n of NAMES) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  });

  it('lists every user-facing setting, with values for plain ones and length only for secrets', () => {
    process.env['QAIRA_LLM_TIMEOUT_MS'] = '300000';
    process.env['QAIRA_AUDIT_KEY'] = 'a'.repeat(64);
    const snap = snapshotEnv();
    expect(snap.settings.map((s) => s.name)).toEqual(ENV_SETTINGS.map((s) => s.name));
    expect(snap.settings.find((s) => s.name === 'QAIRA_LLM_TIMEOUT_MS')).toMatchObject({
      set: true,
      value: '300000',
    });
    const audit = snap.settings.find((s) => s.name === 'QAIRA_AUDIT_KEY');
    expect(audit).toMatchObject({ set: true, length: 64 });
    expect(audit).not.toHaveProperty('value');
    expect(JSON.stringify(snap)).not.toContain('a'.repeat(64));
  });

  it('readMsSetting falls back on a missing or invalid value', () => {
    delete process.env['QAIRA_LLM_TIMEOUT_MS'];
    expect(readMsSetting('QAIRA_LLM_TIMEOUT_MS', 5)).toBe(5);
    process.env['QAIRA_LLM_TIMEOUT_MS'] = 'abc';
    expect(readMsSetting('QAIRA_LLM_TIMEOUT_MS', 5)).toBe(5);
    process.env['QAIRA_LLM_TIMEOUT_MS'] = '0';
    expect(readMsSetting('QAIRA_LLM_TIMEOUT_MS', 5)).toBe(0);
  });
});
