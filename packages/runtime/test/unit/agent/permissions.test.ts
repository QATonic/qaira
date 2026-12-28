/**
 * Agent core ticket A4: permission modes and the boundaries no mode can lift.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertAllowedOrigin,
  resolveReadablePath,
  resolveWritablePath,
} from '../../../src/agent/boundaries.js';
import {
  type AgentMode,
  createPermissionBroker,
  PERMISSION_POLICY,
  type PromptAnswer,
} from '../../../src/agent/permissions.js';
import type { PermissionClass, PermissionRequest } from '../../../src/agent/types.js';

const request = (permission: PermissionClass, tool = `tool_${permission}`): PermissionRequest => ({
  tool,
  permission,
  input: {},
  summary: `${tool} does something`,
});

const CLASSES: PermissionClass[] = ['read', 'observe', 'write', 'execute', 'external'];
const MODES: AgentMode[] = ['LITE', 'FULL', 'TRUST'];

describe('the approved mode table (design §6.2)', () => {
  it('matches the design exactly', () => {
    expect(PERMISSION_POLICY).toEqual({
      LITE: { read: 'allow', observe: 'allow', write: 'ask', execute: 'ask_once', external: 'ask' },
      FULL: { read: 'allow', observe: 'ask_once', write: 'ask', execute: 'ask', external: 'ask' },
      TRUST: { read: 'allow', observe: 'allow', write: 'allow', execute: 'allow', external: 'ask' },
    });
  });
});

describe('headless sessions (no prompter)', () => {
  for (const mode of MODES) {
    for (const permission of CLASSES) {
      const action = PERMISSION_POLICY[mode][permission];
      it(`${mode} + ${permission}: ${action === 'allow' ? 'allowed' : 'refused, with how to allow it'}`, async () => {
        const decision = await createPermissionBroker({ mode }).decide(request(permission));
        if (action === 'allow') {
          expect(decision).toEqual({ allowed: true, via: 'mode' });
        } else {
          expect(decision.allowed).toBe(false);
          expect(!decision.allowed && decision.reason).toContain(`--allow ${permission}`);
        }
      });
    }
  }

  it('allows a class named by --allow, and only that class', async () => {
    const broker = createPermissionBroker({ mode: 'LITE', allow: ['write', 'execute'] });
    expect(await broker.decide(request('write'))).toEqual({ allowed: true, via: 'flag' });
    expect(await broker.decide(request('execute'))).toEqual({ allowed: true, via: 'flag' });
    expect((await broker.decide(request('external'))).allowed).toBe(false);
  });
});

describe('interactive sessions', () => {
  function prompter(...answers: PromptAnswer[]) {
    const asked: PermissionRequest[] = [];
    return {
      asked,
      prompter: {
        ask: async (r: PermissionRequest) => {
          asked.push(r);
          return answers.shift() ?? { kind: 'deny' as const };
        },
      },
    };
  }

  it('asks for every write until the user allows the tool for the session', async () => {
    const p = prompter({ kind: 'allow_once' }, { kind: 'allow_session' });
    const broker = createPermissionBroker({ mode: 'LITE', prompter: p.prompter });
    expect(await broker.decide(request('write'))).toEqual({ allowed: true, via: 'user' });
    expect(await broker.decide(request('write'))).toEqual({ allowed: true, via: 'user' });
    expect(await broker.decide(request('write'))).toEqual({ allowed: true, via: 'session_grant' });
    expect(p.asked).toHaveLength(2);
    expect(broker.sessionGrants()).toEqual(['tool_write']);
  });

  it('asks once per session for running tests in LITE', async () => {
    const p = prompter({ kind: 'allow_once' });
    const broker = createPermissionBroker({ mode: 'LITE', prompter: p.prompter });
    await broker.decide(request('execute'));
    expect(await broker.decide(request('execute'))).toEqual({
      allowed: true,
      via: 'session_grant',
    });
    expect(p.asked).toHaveLength(1);
  });

  it('asks every time for running tests in FULL, and keeps a grant per tool', async () => {
    const p = prompter({ kind: 'allow_once' }, { kind: 'allow_once' });
    const broker = createPermissionBroker({ mode: 'FULL', prompter: p.prompter });
    await broker.decide(request('execute'));
    await broker.decide(request('execute'));
    expect(p.asked).toHaveLength(2);
  });

  it('records the user’s reason when they decline', async () => {
    const p = prompter({ kind: 'deny', reason: 'not on production' });
    const decision = await createPermissionBroker({ mode: 'TRUST', prompter: p.prompter }).decide(
      request('external'),
    );
    expect(decision).toEqual({ allowed: false, reason: 'not on production' });
  });

  it('never asks about reads, in any mode', async () => {
    for (const mode of MODES) {
      const p = prompter();
      await createPermissionBroker({ mode, prompter: p.prompter }).decide(request('read'));
      expect(p.asked).toHaveLength(0);
    }
  });
});

describe('boundaries (design §6.3)', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qaira-bounds-'));
    mkdirSync(path.join(root, 'tests'), { recursive: true });
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'app.ts'), 'x');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('reads project files but never outside the project or through an absolute path', () => {
    expect(resolveReadablePath(root, 'src/app.ts')).toMatch(/app\.ts$/);
    expect(() => resolveReadablePath(root, '../outside.txt')).toThrow(/outside the project/);
    expect(() => resolveReadablePath(root, path.join(root, 'src', 'app.ts'))).toThrow(
      /project-relative/,
    );
  });

  it.each(['.env', '.env.local', 'config/id_rsa', 'certs/server.pem', '.npmrc', 'secrets.json'])(
    'never reads the secret file %s',
    (file) => {
      expect(() => resolveReadablePath(root, file)).toThrow(/secret|credentials/);
    },
  );

  it.each(['.git/config', 'node_modules/pkg/index.js'])('never reads %s', (file) => {
    expect(() => resolveReadablePath(root, file)).toThrow(/not readable/);
  });

  it('refuses a symlink that leads out of the project', () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'qaira-outside-'));
    try {
      symlinkSync(outside, path.join(root, 'linked'), 'junction');
      expect(() => resolveReadablePath(root, 'linked/file.txt')).toThrow(/outside the project/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('writes only inside the test directory and .qaira/', () => {
    expect(resolveWritablePath(root, 'tests', 'tests/login/login.spec.ts')).toMatch(
      /login\.spec\.ts$/,
    );
    expect(resolveWritablePath(root, 'tests', '.qaira/sessions/s.jsonl')).toMatch(/s\.jsonl$/);
    expect(() => resolveWritablePath(root, 'tests', 'src/app.ts')).toThrow(/outside tests\//);
    expect(() => resolveWritablePath(root, 'tests', 'tests/../src/app.ts')).toThrow(
      /outside tests\//,
    );
  });

  it('sends requests only to the app’s origins, over http(s)', () => {
    const origins = ['http://127.0.0.1:4318/'];
    expect(assertAllowedOrigin('http://127.0.0.1:4318/api/orders', origins).pathname).toBe(
      '/api/orders',
    );
    expect(() => assertAllowedOrigin('https://evil.example/steal', origins)).toThrow(
      /not the app under test/,
    );
    expect(() => assertAllowedOrigin('file:///etc/passwd', origins)).toThrow(/http and https/);
    expect(() => assertAllowedOrigin('http://127.0.0.1:4318/', [])).toThrow(
      /no app\.baseUrl configured/,
    );
  });
});
