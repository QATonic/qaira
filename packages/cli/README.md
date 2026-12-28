# Qaira

> **AI QA engineer in your terminal.** Designs, writes, runs, heals, and explores tests for web UI and APIs — with tamper-evident local history.

[![npm version](https://img.shields.io/npm/v/qaira.svg)](https://www.npmjs.com/package/qaira)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/qatonic/qaira/blob/main/LICENSE)
[![Node](https://img.shields.io/node/v/qaira.svg)](https://nodejs.org)

Qaira acts like a QA engineer on your team. Point it at a feature description or an OpenAPI spec; it produces a test design, generates Playwright code, runs the tests, classifies failures, heals broken locators, files defects, scans for accessibility issues, and keeps a hash-chained audit log of every decision.

**Mental model: Claude Code, but for QA work instead of feature coding.**

> **Status: pre-1.0** ([changelog](https://github.com/qatonic/qaira/blob/main/CHANGELOG.md)). Core flows — `init`, `doctor`, test design
> & generation, Playwright execution, self-healing, accessibility, and the
> audit log — work today. Expect rough edges and please
> [report issues](https://github.com/qatonic/qaira/issues). After installing,
> a quick smoke test confirms everything resolves:
>
> ```bash
> qaira --version
> qaira --help
> qaira doctor          # checks Node, API key, Playwright, config
> ```

---

## Install

```bash
npm install -g qaira
# or:  pnpm add -g qaira
```

The package and the **command** are both **`qaira`**.

### Requirements

- **Node.js 22.13 or newer.** Qaira uses Node's **built-in** SQLite
  (`node:sqlite`) for its local audit log — **no native module to compile**,
  so `npm install` is just a download. `node:sqlite` loads without a flag from
  Node 22.13; before that it isn't available, so upgrade Node. Node 22 still
  labels it experimental; Qaira hides that one warning.
- An **LLM provider API key.** Qaira uses **Anthropic** by default — get a key
  at [console.anthropic.com](https://console.anthropic.com/settings/keys) and
  export it:
  ```bash
  export ANTHROPIC_API_KEY=sk-ant-...      # macOS/Linux
  setx ANTHROPIC_API_KEY "sk-ant-..."      # Windows (open a NEW shell after)
  ```
  Prefer **OpenAI**? Set `llm.provider: openai` and export `OPENAI_API_KEY`
  instead — see [Choose your LLM provider](#choose-your-llm-provider) below.
  Keys are read from the **environment** (`process.env`) and **never written to
  disk** by Qaira. Qaira does not auto-load a `.env` file — export the key in
  your shell (or use a `.env` runner like `dotenv-cli`) before running.
- **Playwright** in your project, for `qaira run` / `snapshot` / `explore` / `a11y`:
  ```bash
  npm i -D @playwright/test && npx playwright install
  ```
  (`@playwright/test` is for `run`; `explore`/`a11y` use the `playwright`
  package, which it pulls in.)
- For `qaira a11y`, also: `npm i -D @axe-core/playwright`

### Install troubleshooting

Qaira has **no native dependencies** — it uses Node's built-in SQLite — so
install is friction-free. If `qaira init` reports a SQLite/`node:sqlite` error,
your Node is too old: run `node -v` and upgrade to **Node 22.13 or newer**.

`qaira doctor` will tell you exactly which check failed and what to run.

---

## 60-second quick start

```bash
cd my-app
qaira init                       # creates .qaira/, QAIRA.md; detects Playwright
qaira doctor                     # verify your environment is ready

# Generate tests from plain English, then run them:
qaira test "user can log in with email and password" --run
```

`qaira test` produces a DesignSpec, a Playwright spec, and a Page Object — then (`--run`) executes them. That's the core loop.

```text
workflow: 01JTZ1MV7Q8X3R2WFP9D5K8YRH

▸ requirements.intake   ✓  (2 reqs,  confidence 0.85)
▸ risk.score            ✓  (overall HIGH — touches PII)
▸ design.web            ✓  (4 scenarios, confidence 0.84)
▸ write.web             ✓  (1 spec, 4 tests, 1 page object)

Generated:
  tests/auth/login.spec.ts          (4 tests)
  tests/auth/LoginPage.po.ts
  .qaira/specs/01JTZ1…/DesignSpec.json

Cost: 11,403 tokens · $0.06 (3 of 20 LLM calls used)
```

> **Gates:** on HIGH/CRITICAL-risk features Qaira pauses for review. Approve interactively with `qaira review`, or pass `--yes` to auto-approve for a non-interactive run.

---

## What each command does

| Command                                              | What it does                                                                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `qaira init [path]`                                  | Bootstrap a project: create `.qaira/`, `QAIRA.md`, run migrations.                                                          |
| `qaira doctor`                                       | Health-check your environment. Use `--deep` for read-only Chromium/MCP probes and `--json` for stable CI diagnostics.       |
| `qaira test <description>`                           | Design + generate tests from natural language. `--type api` for OpenAPI. `--run` to execute. `--yes` to auto-approve gates. |
| `qaira run [pattern]`                                | Execute Playwright tests, classify failures (real / flaky / locator drift), auto-heal locator breaks, file defects.         |
| `qaira fix [target]`                                 | Self-heal a broken locator. `--last-failure` to target the most recent failure, `--auto` to apply, `--dry-run` to preview.  |
| `qaira explore <url>`                                | Charter + unverified hypotheses from one page snapshot (no browser session). `--focus`, `--file-hypotheses`.                |
| `qaira a11y <url>`                                   | Deterministic axe-core accessibility scan + AI triage. `--wcag-level A\|AA\|AAA`. Exits 7 on real violations (CI-gateable). |
| `qaira snapshot capture\|check\|review`              | Visual regression: capture baselines, diff, and triage AI-classified diffs.                                                 |
| `qaira review`                                       | Walk pending human-review gates and approve/reject; resumes the workflow.                                                   |
| `qaira history [--verify]`                           | List workflows, inspect the audit log, and verify the hash chain.                                                           |
| `qaira config get\|set\|show\|edit`                  | Read/write `.qaira/config.yaml` (schema-validated).                                                                         |
| `qaira mcp list\|add\|remove\|enable\|disable\|test` | Manage stdio MCP servers (GitHub, Jira, custom).                                                                            |

Run `qaira <command> --help` for the full option list of any command.

### Common workflows

```bash
# Generate API tests from an OpenAPI spec
qaira test --type api --api-spec ./openapi.yaml "exercise the /orders endpoints"

# Run a suite; Qaira classifies failures and self-heals locator drift
qaira run

# Heal a specific broken test, previewing the patch first
qaira fix tests/auth/login.spec.ts --last-failure --dry-run

# Accessibility scan, gate CI on real WCAG violations
qaira a11y https://staging.myapp.com --wcag-level AA

# Exploration charter + unverified hypotheses (no browser session)
qaira explore https://staging.myapp.com --duration 900 --focus "checkout flow"

# Visual regression
qaira snapshot capture        # baseline
# ...change CSS...
qaira snapshot check          # diff
qaira snapshot review         # triage interactively
```

---

## Configuration

Config lives in `.qaira/config.yaml` (created by `qaira init`):

```yaml
version: 1
mode: LITE # LITE | FULL | TRUST
app:
  baseUrl: https://staging.myapp.com
llm:
  provider: anthropic # anthropic | openai
  maxLlmCallsPerWorkflow: 15
  costAlertThresholdUsdCents: 50
testing:
  framework: playwright
  testDir: tests
  testIdAttribute: data-testid # e.g. set to 'data-test' for some apps
  # fixtures: tests/fixtures.ts # optional: your `base.extend(...)` test; generated specs use it
  locatorPreference: [data-testid, role, text]
gates:
  autoExpireOnTimeout: abort # abort | auto_approve | auto_reject
defects:
  target: stdout # stdout | github | jira
  reproduceBeforeFiling: true # GitHub/Jira only get failures that fail again on a re-run
```

`qaira config show` prints the resolved config; `qaira config set <key> <value>` validates against the schema before writing. **API keys are never written to config** — they come from environment variables.

### Choose your LLM provider

Qaira works with **Anthropic** (default) or **OpenAI**. Set the provider in
`.qaira/config.yaml` and export that provider's key:

```yaml
# Anthropic (default)
llm:
  provider: anthropic # reads ANTHROPIC_API_KEY
```

```yaml
# OpenAI
llm:
  provider: openai # reads OPENAI_API_KEY
  model: gpt-6.1-sol # optional; the default (try gpt-6-luna for lower cost)
```

```bash
export OPENAI_API_KEY=sk-...
qaira doctor   # confirms the provider accepts your key (add --offline to skip the call)
```

The rest of Qaira is provider-blind — every command (`test`, `run`, `fix`,
`explore`, `a11y`, …) works identically on either. Structured output uses each
provider's native structured-output mode (a `submit` tool on Anthropic; strict
function calling on OpenAI), and every answer is validated against the skill's
schema, so generated artifacts stay schema-valid. GPT-5 and later models are
called through OpenAI's Responses API; GPT-4 models through Chat Completions. You can
override the key's env-var name with `llm.apiKeyEnv` if needed.

#### Picking a model

`llm.model` is a free-form string passed straight to the provider — **any model
that provider's API accepts works**, not just the defaults. When `llm.model` is
omitted, Qaira uses a sensible default per provider:

| Provider    | Default ($ per 1M tokens in / out) | Other examples you can set                                      |
| ----------- | ---------------------------------- | --------------------------------------------------------------- |
| `anthropic` | `claude-sonnet-5-5` ($2 / $10)     | `claude-opus-5-5` ($4 / $20), `claude-haiku-5-5` (cheapest), …  |
| `openai`    | `gpt-6.1-sol` ($2 / $10)           | `gpt-6-astra` ($10 / $50), `gpt-6-luna` (cheapest), `gpt-4o`, … |

```yaml
llm:
  provider: openai
  model: gpt-6-luna # any OpenAI model id
```

Two things to know about non-default models:

- **Cost tracking.** Qaira knows exact pricing for a built-in set of models
  (Claude Sonnet/Opus/Haiku/Fable 4.x-5.x; GPT-6 Sol/Astra/Luna and
  gpt-4o/4o-mini/4.1/4.1-mini). A model **outside** that
  set still runs fine, but the USD figure in the audit log is approximate — it
  bills at a default rate and prints a one-time `no pricing for model …`
  warning. The per-workflow call/cost **cap still applies** regardless.
- **Structured output.** Qaira relies on the provider's strict tool/function
  calling. The defaults are chosen for strong schema adherence; a much older or
  unusual model may fail validation more often (the built-in retry loop
  recovers from occasional misses).

The defaults are the **live-validated** starting points — every skill is
exercised end-to-end against them. Other models share the same code path but
aren't individually certified.

### Operating modes

- **LITE** (default) — HIGH and CRITICAL risk pauses for review and locator fixes are queued; routine work flows through.
- **FULL** — every gate active, every AI decision reviewable.
- **TRUST** — almost nothing pauses: designs and generated tests pass at LOW, MEDIUM and HIGH risk; only CRITICAL always stops for review. Locator fixes above 0.85 confidence that Qaira recommends are applied to your test files.

```bash
qaira config set mode FULL   # LITE or FULL
qaira run --mode TRUST       # per command; the project config cannot set TRUST
```

---

## Cost & privacy

- Skills use Anthropic or OpenAI per `llm.provider`. Each workflow is capped at `min(20 calls, $1.00)` by default (configurable) and aborts if exceeded.
- **Local-first.** No telemetry, no phone-home. The only outbound traffic is (a) LLM calls to your configured provider (Anthropic or OpenAI) with the prompts Qaira builds, and (b) any MCP servers you configure. You bring your own API key; Qaira does not proxy your requests. See [SECURITY.md](https://github.com/qatonic/qaira/blob/main/SECURITY.md) for exactly what's sent.

---

## Exit codes (for CI)

Every command exits with a stable, documented code so you can gate pipelines:

| Code  | Meaning                         | Example                                                                  |
| ----- | ------------------------------- | ------------------------------------------------------------------------ |
| `0`   | Success                         | tests generated; `doctor` all-green; `fix --dry-run` found a valid patch |
| `1`   | User error / actionable failure | bad flag; `run` had failing tests; `fix` found no valid fix              |
| `2`   | Gate blocked (informational)    | paused for human review — run `qaira review`, or `fix` without `--auto`  |
| `3`   | Tool/dependency error           | Playwright or axe not installed; SQLite binding missing                  |
| `4`   | LLM error                       | rate limit, timeout, or invalid API key                                  |
| `5`   | Internal error                  | unexpected crash (re-run with `--debug` for a stack trace)               |
| `130` | Cancelled                       | you pressed Ctrl+C                                                       |

Every command supports protocol-v1 machine output: `--json` emits one terminal object,
while `--jsonl` emits ordered events followed by one terminal object.

---

## Documentation

- [Getting Started](https://github.com/qatonic/qaira/blob/main/docs/getting-started.md) — first 15 minutes
- [Commands Reference](https://github.com/qatonic/qaira/blob/main/docs/commands.md) — every CLI command
- [Skills Reference](https://github.com/qatonic/qaira/blob/main/docs/skills-reference.md) — what each skill does
- [MCP Servers](https://github.com/qatonic/qaira/blob/main/docs/mcp-servers.md) — adding integrations
- [JSON Output](https://github.com/qatonic/qaira/blob/main/docs/json-output.md) — automation compatibility
- [Compatibility Policy](https://github.com/qatonic/qaira/blob/main/docs/compatibility.md) — stability and deprecation
- A runnable end-to-end example lives in [`examples/live-saucedemo`](https://github.com/qatonic/qaira/tree/main/examples/live-saucedemo).

---

## Status & roadmap

Releases and their changes are listed in the
[changelog](https://github.com/qatonic/qaira/blob/main/CHANGELOG.md). Current work focuses on
truth and consistency before the trustworthy-alpha, agent-runtime, quality-intelligence,
ecosystem, and stable-OS phases.
Phases are validation-gated, not calendar-driven.

---

## Links

- **Repository:** https://github.com/qatonic/qaira
- **Report a bug:** https://github.com/qatonic/qaira/issues
- **Discuss / request a feature:** https://github.com/qatonic/qaira/discussions

## License

[MIT](https://github.com/qatonic/qaira/blob/main/LICENSE). The CLI will always remain MIT; cloud features (v0.2+) ship under a separate license.
