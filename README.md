# Qaira

> AI QA engineer in your terminal. Designs, writes, runs, heals, and explores tests for web UI and APIs — with tamper-evident local history.

[![npm version](https://img.shields.io/npm/v/qaira.svg)](https://www.npmjs.com/package/qaira)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node Version](https://img.shields.io/node/v/qaira.svg)](https://nodejs.org)

**Status:** pre-1.0. The [changelog](CHANGELOG.md) lists every release and what changed.

---

## What is Qaira

Qaira is an open-source CLI that acts like a junior-to-mid QA engineer on your team. Point it at a feature description or an OpenAPI spec; it produces a test design, generates Playwright code, runs the tests, classifies failures, heals broken locators, files defects, and keeps a hash-chained audit log of every decision.

Mental model: **Claude Code, but for QA work instead of feature coding.**

### What you'll see

```bash
$ qaira test "user can sign up with email and password"

workflow: 01JTZ1MV7Q8X3R2WFP9D5K8YRH

▸ requirements.intake      ✓ 1.2s   (2 reqs, confidence 0.85)
▸ risk.score               ✓ 0.8s   (overall HIGH — touches PII)
▸ design.web               ✓ 4.7s   (4 scenarios, confidence 0.84)
▸ design_review gate       ⏸ paused — HIGH risk needs human review
                                     run `qaira review` to approve

$ qaira review
┌─ design_review · 01JTZ1… · risk=HIGH · confidence=0.84 ──────┐
│ • signup.happy_path                                            │
│ • signup.weak_password                                         │
│ • signup.duplicate_email                                       │
│ • signup.email_format_validation                               │
│                                                                │
│ [a]pprove   [r]eject   [s]kip                                  │
└────────────────────────────────────────────────────────────────┘
✓ design_review (01JTZ1…): approve (workflow resumed)

▸ write.web                ✓ 3.1s   (1 spec, 4 tests, 1 page object)

Generated:
  tests/auth/signup.spec.ts          (4 tests)
  tests/auth/SignupPage.ts
  .qaira/specs/01JTZ1…/DesignSpec.json

Cost: 11,403 tokens · $0.06 (3 of 20 LLM calls used)
To run: qaira run tests/auth/signup.spec.ts
```

A run that surfaces a regression and self-heals it:

```bash
$ qaira run
▸ tests/auth/signup.spec.ts
  ✗ signup.happy_path           Locator '[data-testid=email]' not found

Classification: locator_broken  (confidence 0.92)

$ qaira fix --last-failure --auto
▸ heal.locator             ✓ 2.4s   (confidence 0.91 — auto-applied)
▸ re-run                   ✓ 1.7s   passed

Patched: tests/auth/signup.spec.ts
  - locator('[data-testid=email]')
  + locator('[data-testid=email-input]')

Audit chain still valid (qaira history --verify).
```

---

## Why Qaira

Commercial AI testing platforms (mabl, Functionize and others) are closed-source paid services, and your tests usually live in the vendor's platform. A general coding agent with Playwright can write and fix tests well, but deciding what to test, reviewing each change, limiting cost and keeping a record are up to you.

Qaira fills the gap:

- **CLI-first.** Lives where developers already work.
- **Open-source (MIT).** Self-hostable, auditable, no lock-in.
- **MCP-extensible.** Optional GitHub and Jira integrations use configured stdio MCP servers.
- **Tamper-evident.** A hash-chained local log records workflow decisions and detects later modification.
- **Local-first.** Everything runs on your machine; the only network calls are your LLM provider and the MCP servers you configure. There is no cloud service. The CLI is MIT and free.

---

## Current features

- ✅ **The agent** — run `qaira` in a project and ask for QA work in plain words ("run the
  checkout tests and explain any failure"). It reads the project, looks at the app, generates,
  runs and heals tests and files defects by calling tools, asking before anything that writes,
  runs tests or reaches outside the project. `qaira -p "<task>"` runs one task headless for CI
  and scripts; `qaira --continue` picks a session up again. Every model and tool call is audited
  and a session budget (default $3) covers everything it starts. _0.2._
- ✅ Generate Playwright tests from natural-language descriptions, with
  **DOM-grounded locators** — Qaira captures the live page first, so generated
  locators target elements that actually exist and are unique (no guessed
  `.nth(0)` grabbing the wrong element). _v0.5._
- ✅ Generate API tests from OpenAPI specs
- ✅ Visual regression testing with AI-classified diffs
- ✅ Self-healing locators with confidence-based auto-apply
- ✅ Exploration charters with unverified bug hypotheses (one page snapshot; no browser session yet)
- ✅ Accessibility auditing with `qaira a11y`
- ✅ **xray** — capture network traffic per test and catch backend divergences the
  UI can't see (a passing test whose `/api` call 500s or changed shape).
  `qaira run --xray` / `--xray-strict`; zero test-file changes. _v0.4: capture is
  reliable per single test; full-suite multi-test capture is experimental._
- ✅ Hash-chained audit log
- ✅ MCP integration for GitHub Issues, Jira, and other tools
- ✅ Three operating modes: LITE (default), FULL, TRUST

Exploratory findings are unverified hypotheses; Qaira will not file them to external
trackers until a reproduction step exists.

---

## Quick start

### Requirements

- Node.js 22.13 or higher (Qaira uses Node's built-in `node:sqlite`, unflagged from 22.13 — no native build)
- An LLM API key: `ANTHROPIC_API_KEY` (default) or `OPENAI_API_KEY` (set `llm.provider: openai`)
- Playwright in your project: `npm i -D @playwright/test && npx playwright install chromium`. `qaira init` and `qaira doctor` detect it; neither installs it.

### Install

```bash
npm install -g qaira
# or
pnpm add -g qaira
```

> The package and the command are both `qaira`.

### Try it in 60 seconds against the bundled sample

```bash
git clone https://github.com/qatonic/qaira && cd qaira
pnpm install && pnpm build
node examples/sample-web-app/server.mjs &        # → http://localhost:3000
qaira init && qaira test --base-url http://localhost:3000 \
  "user can sign in with valid credentials"
```

Or run the offline self-test (no LLM calls, no API key needed):

```bash
pnpm self-test
```

### Initialize a project

```bash
cd my-app
qaira init
```

This creates `.qaira/` and `QAIRA.md` (project memory) with default settings; it asks no questions (pass `--mode` or `--test-dir` to change them). Existing Playwright setup is detected automatically.

### Generate your first test

```bash
qaira test "user can log in with email and password"
qaira run tests/auth/login.spec.ts
```

### Visual testing setup

Visual checks compare screenshots of your pages against approved baselines. You need
`app.baseUrl` in `.qaira/config.yaml` (`qaira config set app.baseUrl http://localhost:3000`)
and Playwright installed in the project.

1. **Describe the pages.** `qaira snapshot init-spec` writes `visual-spec.json` with one
   snapshot of `/` at your configured viewports. Add a snapshot per page or state:

   ```json
   {
     "snapshots": [
       {
         "id": "s1",
         "name": "login-page",
         "route": "/index.html",
         "setupSteps": [],
         "viewports": ["desktop"],
         "priority": "P1"
       }
     ]
   }
   ```

   `route` is opened under `app.baseUrl`. `viewports` are names from `visual.viewports` in
   the config (default `desktop` 1280×800 and `mobile` 375×667). Capture screenshots the page
   as it loads; `setupSteps` are notes only. `qaira snapshot capture --help` lists every field.

2. **Record baselines:** `qaira snapshot capture --spec visual-spec.json`. Re-run with
   `--update` after an intentional change.
3. **Check for changes:** `qaira snapshot check`. Exit `0` means no differences above the
   threshold, `7` means regressions were found, `2` means differences are waiting for review.
4. **Review differences:** `qaira snapshot review` to approve (update the baseline) or reject.

With an API key, each difference is shown to the model, which labels it a regression,
intentional, noise or ambiguous. Without one (or with `--no-classify`), every difference above
the threshold counts as a regression.

### Plan exploratory testing

```bash
qaira explore https://staging.myapp.com --duration=900 --focus="checkout flow"
```

Produces a charter and unverified hypotheses from one page snapshot. No browser
session is run, and hypotheses are not filed as defects unless you pass
`--file-hypotheses`.

### Health check

```bash
qaira doctor
qaira doctor --fix --category config # apply only allowlisted local fixes
```

Doctor fixes never install dependencies, download browsers, set credentials, call providers, edit
MCP servers, migrate databases, or repair audit history. The current allowlist applies only the
backup-backed configuration migration that `qaira config migrate` can preview.

---

## Documentation

| Doc                                          | Audience                       |
| -------------------------------------------- | ------------------------------ |
| [Getting Started](docs/getting-started.md)   | New users — first 15 minutes   |
| [Commands Reference](docs/commands.md)       | All CLI commands               |
| [Skills Reference](docs/skills-reference.md) | What each skill does           |
| [MCP Servers](docs/mcp-servers.md)           | Adding integrations            |
| [Architecture](ARCHITECTURE.md)              | How Qaira works under the hood |

For contributors:

- [`CLAUDE.md`](CLAUDE.md) — project context (read this first if you're working with AI agents)
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — setup, tests, and what a PR needs

---

## Operating modes

Qaira has three modes that control how strictly human gates apply:

- **LITE** (default for every fresh `qaira init`) — a HIGH or CRITICAL risk design or generated test pauses for review, and locator fixes are queued for you instead of applied. Everything else flows through.
- **FULL** — every gate active, every AI decision reviewable. Recommended for regulated industries or when you're still calibrating trust.
- **TRUST** — almost nothing pauses. Designs and generated tests pass without review at LOW, MEDIUM **and HIGH** risk, even when the model's confidence is low; only CRITICAL risk always stops for review. A locator fix is written to your test files without asking when its confidence is above 0.85 and Qaira recommends applying it, and an agent session may write and run tests without asking. The audit log records every decision, so you can review later with `qaira history`. Use it once you've watched a dozen workflows under LITE and agree with its choices.

A skill's confidence is the model's own estimate, so it can only add a review in LITE and
FULL (low confidence escalates a gate), never remove one; only TRUST lets high confidence
lower a gate. Every gate that passes prints why, e.g.
`gate.design_review ✓ passed (mode=LITE, risk=LOW, confidence=0.88 → action=skip)`.

Set LITE or FULL at `qaira init` or later with `qaira config set mode FULL`. TRUST is never
read from the project's `.qaira/config.yaml` or profile files, because anyone who can change the
repository could then make Qaira run and apply changes without asking. Turn it on per command,
or in configuration you control:

```bash
qaira run --mode TRUST
QAIRA_CONFIG_OVERRIDES='{"mode":"TRUST"}' qaira run   # or mode: TRUST in your QAIRA_ORG_CONFIG file
```

Generated tests run as ordinary Node code on your machine. Qaira keeps its own credentials (the
provider keys, its audit and signing keys, GitHub/Jira tokens) out of the test environment and
refuses generated code that reaches the network outside Playwright or reads the whole
environment, but this is not a sandbox: run suites for apps you don't trust in a container or VM.

---

## Configuration

Configuration lives in `.qaira/config.yaml`. Every model call uses `llm.model`, or the
provider's default when it is unset; `qaira config explain llm.model` shows which and why.
The older `llm.models.tier1/2/3` keys are accepted but not used. The basics:

```yaml
version: 1
mode: LITE
llm:
  provider: anthropic # or "openai"
  model: claude-sonnet-5-5 # optional; default per provider (gpt-6.1-sol for openai)
  apiKeyEnv: ANTHROPIC_API_KEY
  maxLlmCallsPerWorkflow: 20
  costAlertThresholdUsdCents: 100 # hard cap: $1.00/workflow (or 20 calls)
testing:
  framework: playwright
  testDir: tests
  locatorPreference: [data-testid, role, text]
gates:
  autoExpireOnTimeout: abort
defects:
  target: stdout
xray: # network capture (qaira run --xray); see `qaira xray`
  enabled: false # --xray flag turns it on per-run regardless
  level: summary # off | headers | summary | full
  bodyMaxKb: 16 # response bodies above this are hashed, not stored (256 at full)
  redact: [] # JSONPaths stripped BEFORE hashing — secrets never touch disk
  ignoreHosts: [] # glob hosts dropped at capture time (analytics noise)
  retainRuns: 10 # raw runs kept per (test, browser) beyond baselines
```

`qaira config show` prints the resolved config (defaults applied);
`qaira config set <key> <value>` validates against the schema before
writing.

Configuration precedence is defaults → organization (`--org-config` or
`QAIRA_ORG_CONFIG`) → repository (`.qaira/config.yaml`, then optional `--config`) → named
profile (`--profile ci` loads `.qaira/profiles/ci.yaml`) → environment
(`QAIRA_CONFIG_OVERRIDES` JSON) → CLI flags. Use `qaira config explain <key>` to see the
winning layer.

Use `qaira config diff [key]` to compare the active resolution with defaults without exposing
values. To compare profiles, run `qaira --profile ci config diff --against-profile local`.
Both sides retain the same organization, repository, environment, and CLI overrides; output
lists added, removed, or changed paths with their sources. No files are changed.

Use `qaira config migrate` to preview versioned replacements for deprecated fields. The preview
does not expose values or change files; `qaira config migrate --write` applies it atomically and
keeps the original in `.qaira/config.yaml.bak` (or the next numbered backup).

API keys are never written to config — they live in environment variables (OS keychain storage is not supported yet).

---

## Cost

Qaira uses the configured Anthropic or OpenAI provider. Cost is tracked per workflow:

```bash
qaira history --workflow=01JTZ...
# ...
# Cost: 8,421 tokens · $0.04
```

The hard workflow ceiling is 20 LLM calls or $1.00, whichever comes first (configurable).

You bring your own provider API key. Qaira does not proxy requests through its own service.

---

## Privacy

Qaira is local-first. Without explicit opt-in:

- No telemetry
- No phone-home
- No data leaves your machine except configured LLM-provider calls and MCP subprocess behavior you explicitly configure

Qaira does not currently implement usage telemetry or a telemetry command.

---

## Audit integrity: what is and isn't detected

`qaira history --verify` checks the hash-chained audit log, the stored run results, and
the append-only triggers. How much it can prove depends on whether the **audit key** is
available. `qaira init` creates the key at `~/.config/qaira/audit.key` (outside the
project, mode 0600); in CI, set `QAIRA_AUDIT_KEY` instead. Keep the key private, back it
up, and never commit it.

| Change to `.qaira/workflows.db` by someone with file access      | No key | With the key                                                     |
| ---------------------------------------------------------------- | ------ | ---------------------------------------------------------------- |
| Edit an audit entry without recomputing hashes                   | ✓      | ✓                                                                |
| Delete entries from the end (anchor left alone)                  | ✓      | ✓                                                                |
| Edit a stored test result or run total                           | ✓      | ✓                                                                |
| Drop the append-only triggers                                    | ✓      | ✓                                                                |
| Delete entries and rewrite the anchor to match                   | ✗      | ✓ (anchor signature invalid)                                     |
| Recompute every hash and the anchor after an edit                | ✗      | ✓ (anchor signature invalid)                                     |
| Remove every signature so the log looks like it predates the key | ✗      | ⚠ reported as unsigned until the next recorded event re-signs it |
| Restore an older, untouched copy of the database                 | ✗      | ✗                                                                |
| Anyone who can also read the key                                 | ✗      | ✗                                                                |

The last three need something kept outside the machine. Export an anchor after important
runs and keep it where the database can't be changed with it (commit it, or keep it as
a CI artifact):

```bash
qaira history --export-anchor audit-anchor.json
qaira history --verify --anchor audit-anchor.json   # later, or in CI
```

`--verify --anchor` fails if the database has fewer entries than the anchor recorded
(rolled back) or if history up to that point was rewritten.

---

## Roadmap

Delivery proceeds through validation-gated phases: v0.5 truth and consistency, v0.6
trustworthy alpha, v0.7 agent runtime, v0.8 quality intelligence, v0.9 ecosystem, and
v1.0 stable OS. Changes are
recorded in the [changelog](CHANGELOG.md).

---

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md), open an issue for
non-trivial changes, and ensure tests, lint, typecheck, formatting, and build pass.

Quick start for contributors:

```bash
git clone https://github.com/qatonic/qaira
cd qaira
pnpm install
pnpm build
pnpm test
```

The repo is a pnpm monorepo:

```
packages/
├── cli/         # the qaira binary
├── runtime/     # agent runtime, audit, gates, MCP
├── skills/      # skill registry
└── shared/      # shared types and Zod schemas
```

If you're using AI agents to contribute, read [`CLAUDE.md`](CLAUDE.md) — it's the project context file that pins conventions and constraints.

---

## Comparison with alternatives

|                                    | Qaira                                    | Commercial platforms (mabl, Functionize)                   | Coding agent + Playwright CLI              |
| ---------------------------------- | ---------------------------------------- | ---------------------------------------------------------- | ------------------------------------------ |
| Open source                        | ✓ MIT                                    | ✗                                                          | Playwright yes; the agent varies           |
| Where tests live                   | Playwright files in your repo            | The vendor's platform (mabl can export many to Playwright) | Playwright files in your repo              |
| Designs, writes and heals tests    | ✓                                        | ✓                                                          | ✓, as you prompt it                        |
| Terminal use                       | ✓                                        | mabl has a CLI                                             | ✓                                          |
| MCP                                | Uses MCP servers; does not offer one yet | Both offer an MCP server                                   | ✓                                          |
| Human review                       | Gates by risk, confidence and mode       | Varies                                                     | The agent's own permission prompts         |
| Record of decisions                | Hash-chained local audit log             | Activity logs or audit trail                               | Not test-specific                          |
| Visual regression                  | ✓ AI-classified                          | mabl: ✓                                                    | Playwright screenshots; triage is yours    |
| Native mobile apps                 | ✗                                        | mabl: paid add-on                                          | ✗                                          |
| Hosted dashboard and team features | ✗                                        | ✓                                                          | ✗                                          |
| Cost                               | Free, plus your LLM usage                | Paid, by credits                                           | Playwright is free, plus your agent's cost |

Checked against the vendors' public pages in December 2026. These products change quickly; please
[open an issue](https://github.com/qatonic/qaira/issues) if something here is wrong.

---

## License

[MIT](LICENSE) for the CLI core.

(There is no cloud service today. If cloud features are added later they may ship under a separate license; the CLI will always remain MIT.)

---

## Acknowledgements

Qaira borrows architectural patterns from [Claude Code](https://github.com/anthropics/claude-code) — agent loop design, terminal UX, slash-command interactive mode, MCP integration, project-memory pattern (`CLAUDE.md` → `QAIRA.md`). Thanks to the Anthropic team for setting a high bar.

---

## Get in touch

- [Report a bug](https://github.com/qatonic/qaira/issues)
- [Discuss / request a feature](https://github.com/qatonic/qaira/discussions)

GitHub issues and discussions are the project's channels.
