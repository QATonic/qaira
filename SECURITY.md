# Security policy

## Supported versions

| Version | Supported   |
| ------- | ----------- |
| `0.3.x` | ✓ (current) |
| `<0.3`  | ✗           |

Once we reach 1.0, the most recent minor and the previous minor will
both receive security backports.

## Reporting a vulnerability

**Do not file public GitHub issues for security bugs.** Use GitHub's
[private vulnerability report](https://github.com/qatonic/qaira/security/advisories/new)
instead; only the maintainers can see it. Include:

- A description of the issue and its impact.
- Steps to reproduce, or a proof-of-concept.
- Your assessment of severity (informational / low / medium / high /
  critical) and why.
- Whether you'd like public credit in the eventual disclosure.

We commit to:

1. **Acknowledge within 72h.** Same business day for anything we
   read as P0/P1.
2. **A first triage decision within 7 days** (accept / dispute /
   need more info).
3. **A fix or mitigation timeline** communicated within 14 days of
   accepting the report.
4. **Coordinated disclosure** — we ship the fix, then publish the
   advisory + credit. We won't sit on a fix to milk a CVE; we
   also won't publicly disclose before users have a way to upgrade.

## In-scope

- The `qaira` CLI and all bundled `@qaira/*` runtime code.
- Generated test files (e.g. a generated spec that, if executed,
  exfiltrates secrets — that's a security bug in the skill).
- The MCP integration layer — including how `allowedTools` is
  enforced.
- The audit log: any way to silently mutate or forge a hash-chained
  entry is critical-severity.
- The cost cap: any way for a workflow to bypass
  `min(20 calls, $1.00)` is a security bug.
- The `qaira init` template files.

## Out of scope

- Vulnerabilities in third-party dependencies — please report those
  directly to the upstream project. We'll patch quickly once the
  upstream advisory is public.
- Denial-of-service via deliberately malformed config / OpenAPI /
  test files — Qaira is a local-first CLI, not a network service;
  if you can DoS your own machine that's a UX bug.
- Issues that require an attacker to already have local code
  execution on the user's machine (we don't claim to defend
  against that — at that point Qaira is the least of your
  problems).
- Anthropic API issues — report to Anthropic.

## Hardening guidance for users

Qaira itself does not need elevated permissions, network access, or
data outside the project directory.

- **API keys:** keep `ANTHROPIC_API_KEY` in your shell environment
  or your OS keychain. **Never** put it in `.qaira/config.yaml` or
  any committed file. The `qaira doctor` check confirms it's
  reachable but won't print it.
- **Generated test files:** treat them as code. Read them before
  committing. Qaira adds a header that includes the workflow ID +
  DesignSpec path so you can audit the generation provenance.
- **Audit log integrity:** `qaira history --verify` walks the chain
  and reports the first tampered entry. CI-runnable, no LLM cost.
- **MCP servers:** the `allowedTools` allow-list is enforced at
  the runtime layer. If you add a custom MCP server, audit which
  skills can call it via `qaira mcp test <server>`.

## Known security-relevant decisions

- **Audit log is append-only** at the SQL trigger level
  (`audit_log_no_update`, `audit_log_no_delete`). Bypassing requires
  dropping the triggers, which `verifyChain` will then catch.
- **No outbound network from skills except** Anthropic API + the
  MCP servers you've explicitly configured. There is no telemetry
  in v0.1, opt-in or otherwise.
- **Generated test files are inert until you run them.** `qaira test`
  produces files; only `qaira run` executes them.
- **Cost cap is enforced from the audit log.** A skill cannot
  bypass it without forging audit entries (which `verifyChain`
  catches).

## What leaves your machine (data flow)

Qaira is local-first. The **only** outbound network calls are:

1. **Your configured LLM provider** — Anthropic (`https://api.anthropic.com`,
   default) or OpenAI (`https://api.openai.com`) per `llm.provider`,
   authenticated with that provider's key (`ANTHROPIC_API_KEY` /
   `OPENAI_API_KEY`). Qaira talks to the provider directly; it does **not**
   proxy your requests through any Qaira-operated service. Only the configured
   provider is contacted — switching providers changes the outbound host.
2. **MCP servers you explicitly configure** (`qaira mcp add ...`) — e.g.
   GitHub or Jira. Nothing is sent to an MCP server unless you added it
   and a skill's `allowedTools` permits the call.
3. **Subprocess tools you installed** — Playwright launches a browser that
   navigates to the **URLs you target** (your app/staging). axe-core runs
   in-browser, locally.

There is **no usage telemetry** or telemetry command in the current release.

### What is included in prompts sent to Anthropic

Depending on the command, a prompt may contain:

- **Your natural-language description** (`qaira test "..."`) and the project
  context block from `QAIRA.md`.
- For API testing: the **OpenAPI spec** you point at.
- For self-healing (`qaira fix`): a **truncated HTML snapshot** (~50 KB) and
  the **accessibility tree** of the page being healed, plus the failing
  locator and error message.
- For exploratory/a11y triage: the **page's captured HTML** / the structured
  **axe-core findings** (rule IDs, impacted selectors, failure summaries).
- **Generated and existing test code** when a skill needs to reason about it.

In short: if a page's DOM, your test code, or an OpenAPI spec is needed to do
the QA task, that content is sent to Anthropic as part of the prompt. **Screenshots
(PNG baselines) are NOT sent to the LLM in v0.1** — visual diffs are computed
locally with pixelmatch.

### Secrets and redaction

- Your **API key is never placed in a prompt** — it's only an `Authorization`
  header to Anthropic.
- Qaira does **not** currently scrub secrets that may appear in a page's DOM,
  a captured network value, or test data before including them in a prompt.
  **Treat prompts as leaving your trust boundary**: if you run Qaira against a
  page that renders live secrets/PII, that content can be sent to Anthropic.
  Automatic redaction is on the roadmap; until then, prefer staging
  environments with non-production data for `fix`/`explore`/`a11y`.
- Per Anthropic's API terms, API inputs/outputs are **not used to train
  models**; see Anthropic's data-usage and retention policies for specifics.

## Credits

Security researchers acknowledged here once we have any to credit.
