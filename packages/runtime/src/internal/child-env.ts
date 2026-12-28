/**
 * Credentials Qaira itself holds, which no test, page capture or axe run needs: the provider
 * keys, Qaira's audit and signing keys, and the integration tokens defect filing uses. Generated
 * test code runs as real Node code with this environment, so a test written from hostile page
 * content could otherwise read them and send them off the machine.
 *
 * This is a denylist on purpose. `qaira run` also runs the user's own hand-written tests, which
 * may legitimately need any other variable (account passwords, database URLs); an allowlist
 * would break them. Generated code is also checked statically for the ways it could send data
 * off the machine (see `exfiltration` checks in validation/static-checks.ts). Neither is a
 * sandbox: run suites from untrusted apps in a container or VM.
 */
const ALWAYS_WITHHELD = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'QAIRA_AUDIT_KEY',
  'QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_PERSONAL_ACCESS_TOKEN',
  'JIRA_API_TOKEN',
  'JIRA_TOKEN',
  'ATLASSIAN_API_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
] as const;

/**
 * Provider credentials under another name. Deliberately not `QAIRA_*`: generated API tests read
 * the app's own credentials from `QAIRA_BEARER_TOKEN` / `QAIRA_API_KEY`, which must reach them;
 * Qaira's own secrets are listed by name above.
 */
const WITHHELD_PATTERNS = [/^(ANTHROPIC|OPENAI|AZURE_OPENAI)_[A-Z0-9_]*(KEY|TOKEN|SECRET)$/i];

/** Names the resolved config adds (`llm.apiKeyEnv`, the signing key env), per process. */
const configuredWithheld = new Set<string>();

/**
 * Withhold these variables from every child process `capturedChildEnv` builds from now on.
 * The CLI calls it with the credential names the resolved config points at.
 * @param names Environment variable names; blank names are ignored.
 */
export function withholdFromChildProcesses(names: readonly string[]): void {
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed.length > 0) configuredWithheld.add(trimmed.toUpperCase());
  }
}

/** True when `name` holds a credential Qaira keeps from child processes. */
export function isWithheldFromChildren(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    (ALWAYS_WITHHELD as readonly string[]).includes(upper) ||
    configuredWithheld.has(upper) ||
    WITHHELD_PATTERNS.some((pattern) => pattern.test(name))
  );
}

/**
 * Environment for a Playwright child process whose output Qaira captures
 * (defect 6): the test runner, page capture, screenshots and axe.
 *
 * - Qaira's own credentials are withheld (see `ALWAYS_WITHHELD`); generated tests run here.
 * - `FORCE_COLOR=0` keeps terminal colour codes out of the text Qaira reads
 *   back (error messages, call logs), which ends up in storage, `--json`
 *   output and prompts.
 * - `NO_COLOR` is dropped: Playwright sets FORCE_COLOR for its workers, and
 *   Node then warns in every worker that NO_COLOR is ignored. FORCE_COLOR=0
 *   already means "no colour".
 *
 * Playwright's JSON reporter colours error text regardless, so report
 * parsing also strips escapes (see execution/playwright-report.ts).
 *
 * @param extra Variables to set on top of the parent environment; never withheld.
 * @param parent The environment to inherit (defaults to `process.env`).
 */
export function capturedChildEnv(
  extra: NodeJS.ProcessEnv = {},
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(parent)) {
    if (!isWithheldFromChildren(name)) inherited[name] = value;
  }
  const env: NodeJS.ProcessEnv = { ...inherited, ...extra, FORCE_COLOR: '0' };
  delete env['NO_COLOR'];
  return env;
}
