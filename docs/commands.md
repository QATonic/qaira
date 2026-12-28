# Qaira commands

User-facing CLI reference. `qaira <command> --help` lists every flag.

## Top-level flags

| Flag                         | Effect                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------- |
| `-V, --version`              | Print the Qaira version, exit 0.                                                        |
| `--workflow <id>`            | Pin the workflow ID — used to resume a workflow by ID.                                  |
| `--mode <LITE\|FULL\|TRUST>` | Override mode for this run. Default comes from config; project config cannot set TRUST. |
| `--org-config <path>`        | Load organization policy before repository config.                                      |
| `--config <path>`            | Load an additional repository config file.                                              |
| `--profile <name>`           | Load `.qaira/profiles/<name>.yaml`.                                                     |
| `--non-interactive`          | Disable Ink TUI prompts. CI-safe.                                                       |
| `--verbose` / `--debug`      | Raise log verbosity (`debug` / `trace`).                                                |
| `--quiet`                    | Errors only on stderr; minimum stdout.                                                  |
| `--json`                     | Emit one versioned terminal JSON object.                                                |
| `--jsonl`                    | Emit versioned events and one terminal JSONL record.                                    |
| `--no-color`                 | Disable ANSI color in human output.                                                     |
| (no command)                 | Open the interactive agent session (in a terminal).                                     |
| `-p, --print <task>`         | Run the agent on one task without prompts (headless).                                   |
| `--allow <classes>`          | Agent permission classes allowed without asking.                                        |
| `--continue`                 | Continue the most recent agent session.                                                 |
| `--resume <session>`         | Continue a saved agent session by id.                                                   |

Top-level flags work before or after the command (`qaira --workflow <id> test …` and
`qaira test … --workflow <id>` are the same). `--mode` accepts `LITE`, `FULL` or `TRUST` in
any case; any other value is a usage error (exit 1).

## `qaira` — the agent (0.2)

Qaira's agent works like a QA engineer: it reads the project, looks at the app, runs and
generates tests, and investigates failures by calling tools and reading their results until the
task is done.

Run `qaira` with no command in a project to open a session. Type a request in plain words; the
answer streams in, with one line per tool call (`●` running, `✓` done, `✗` failed, `⊘`
refused). When a call needs permission, Qaira shows what it will do and waits: `a` allows it
once, `s` allows that tool for the rest of the session, `d` or Esc denies it, `v` shows details
such as the files it will write.

| In a session | Does                                                          |
| ------------ | ------------------------------------------------------------- |
| `/help`      | List commands and keys.                                       |
| `/cost`      | Spending so far against the session budget.                   |
| `/mode`      | The permission mode (restart with `--mode` to change it).     |
| `/history`   | The session id and the `qaira history` command for its audit. |
| `/clear`     | Start a new conversation; spending so far still counts.       |
| `/exit`      | Quit (also Ctrl+D on an empty line, or Ctrl+C when idle).     |
| Ctrl+C       | Stop the current step.                                        |

Outside a terminal (a pipe, CI, `--json`, `--non-interactive`), bare `qaira` prints help.

**Saved sessions.** Each session keeps a transcript in `.qaira/sessions/<session>.jsonl` (what
was said, the tool calls and their results as the model saw them), with secrets redacted and
pictures left out. `qaira --continue` picks up the most recent session; `qaira --resume
<session>` a particular one (the id is shown when a session starts and ends, and by
`/history`). Both work with `-p` too. A continued session runs as a new workflow with its own
audit trail and budget; the transcript is for continuing, and the audit log stays the record.
`qaira init` adds `sessions/` to `.qaira/.gitignore`.

### `qaira -p "<task>"` — headless

`-p` gives the agent one task and exits:

```bash
qaira -p "Run the checkout tests and explain any failure"
qaira -p "Generate API tests for POST /api/orders" --allow write,execute --json
```

Only the final answer goes to stdout; progress (one line per tool call) goes to stderr. `--json`
prints one result object; `--jsonl` adds one event per model call and tool call.

**Tools.** The agent reads the project (`list_files`, `read_file`, `search_files`,
`read_project`), Qaira's records (`read_runs`, `read_test_result`, `read_audit`), looks at the
app (`capture_page`, `http_get`, `scan_accessibility`, `check_visual`, `explore_page`), sends
requests that change data (`http_request`), generates, runs and heals tests (`generate_tests`,
`run_tests`, `heal_test`), files defects (`file_defect`, to `defects.target`, only for a failed
test result that has not passed since and, for GitHub or Jira, failed twice in a row) and uses
configured MCP servers (`list_mcp_tools`, `call_mcp_tool`; only the tools allowed with
`qaira mcp add --allow-tool`).

**Permissions.** Each tool has a class: `read` (project files, Qaira's records), `observe`
(pages, GET requests, accessibility scans of the app), `write` (generating or healing tests),
`execute` (running tests, requests that change the app's data) and `external`. The mode decides
which run without asking:

| Mode  | read  | observe  | write | execute  | external |
| ----- | ----- | -------- | ----- | -------- | -------- |
| LITE  | allow | allow    | ask   | ask once | ask      |
| FULL  | allow | ask once | ask   | ask      | ask      |
| TRUST | allow | allow    | allow | allow    | ask      |

An interactive session asks you where the table says ask. A headless session cannot ask, so a
call the mode would ask about is refused (and the agent is told to report it) unless `--allow`
covers its class. Some limits hold in every mode: files are read only inside the project and
never secret files; tests are written only in the test directory; requests go only to the
app's own origin, and a page that redirects elsewhere is not returned. "Allow for this session"
covers one tool (one method and path for `http_request`) and is never offered for external
actions, which are asked about every time.
Reading the project and looking at the app need no approval in LITE, so text planted on a page
could lead the agent to send project content to the app's own server; use FULL mode when the
app is not yours.

**Budget.** A session stops at `agent.maxCostUsdCents` (default 300 = $3, including workflows
the agent starts) or `agent.maxCallsPerSession` (150), and a task at `agent.maxStepsPerTurn`
(40) model calls; it then says what it did and what remains. Exit codes: 0 done, 2 stopped at a
limit or work left for review (below), 4 the model call failed, 130 cancelled.

**Review gates in CI.** `generate_tests` and `heal_test` run Qaira's own `test` and `fix`
workflows, and their review gates still apply in a headless session: `--allow write` lets the
agent start generation, not skip the review. In LITE (the default) a HIGH or CRITICAL risk
design waits for review before any file is written, and a locator fix is queued instead of
applied. TRUST skips the HIGH review but still holds CRITICAL. When a task leaves work waiting,
`qaira -p` exits **2** with `qaira.agent.review_pending` and the workflow ids
(`pausedForReview` in `--json`), so a CI step does not read unwritten tests as success. Approve
with `qaira review` (or `qaira review --auto-approve` for workflow gates; queued fixes and visual
diffs always need a person), or run with `--mode TRUST` where your policy allows it.

## `qaira init [path]`

Bootstraps a project: creates `.qaira/`, `QAIRA.md`, runs migrations.

Since v0.6.0 it also writes local configuration schemas and an editor modeline; see
[configuration schemas and editor completion](configuration-schema.md). No editor settings
are changed.

```bash
qaira init                  # in cwd
qaira init my-app/          # subdirectory
qaira init --force          # overwrite an existing .qaira/
```

`QAIRA.md` is the project's memory file — Qaira reads it before
every skill invocation. Hand-edit it as your project grows.

**What to commit.** Commit `.qaira/config.yaml`, `.qaira/specs/` and `.qaira/baselines/`
(including `baselines/manifest.json`). `.qaira/.gitignore` keeps the rest local, including
`workflows.db`: it holds this machine's audit history and its MCP server commands, which a cloned
repository must not supply. A fresh clone rebuilds its visual baselines from the manifest on the
first `qaira snapshot check`. `qaira doctor` warns (`qaira.doctor.storage.database_tracked`)
when an older project still tracks the database; untrack it with
`git rm --cached .qaira/workflows.db`.

## `qaira doctor`

Health-checks the Qaira environment. Checks that the provider accepts the API key and that the
model Qaira will call (`llm.model`, or the provider default) is available to it — two read-only
calls, 5-second timeout each, made only when a key is set; `--offline` skips them. An
unavailable model exits `4` with how to fix it. Also checks the Node version,
`.qaira/` presence, SQLite, forward-only migration and audit integrity, config schema,
runner packages (`@playwright/test` and `@axe-core/playwright` must be installed, not just listed
in `package.json`), the Chromium executable Playwright needs (missing → run
`npx playwright install chromium`), MCP configuration, evidence-signing key health, and the
`testing.fixtures` module when one is set (`qaira.doctor.config.fixtures`), the
`testing.helpers` modules when set (`qaira.doctor.config.helpers`), and the
`testing.groundStorageState` file when one is set (`qaira.doctor.config.ground_storage_state`). Migration
checks report pending, unavailable, or checksum-drifted files without applying SQL.

Use `qaira doctor --category storage` to restrict checks and the resulting exit status to
one category: `system`, `project`, `storage`, `config`, `provider`, `runner`, `integration`,
or `security`. `--json` returns stable check IDs, severities, details, and remediation text.

`qaira doctor --env` prints only the environment Qaira reads: whether each provider key is set
(with its length, never the value) and every setting listed under
[Environment variables](#environment-variables). It is safe to paste into a bug report.

`qaira doctor --deep` additionally performs read-only initialization plus tool discovery for
every enabled valid stdio MCP server. Each
MCP probe has a 10-second timeout. Deep mode also reads the `testing.fixtures` module's fixtures
with the TypeScript compiler. It never invokes MCP tools or runs project code, and makes no
model calls beyond the API key check.

`qaira doctor --fix` applies only fixes marked `safe-local` in structured check output. The
current hard allowlist contains repository configuration migration only; it uses the same
value-redacted plan as `qaira config migrate`, writes atomically, and creates a numbered backup.
Use `qaira doctor --fix --category config` for the narrowest invocation. Doctor never fixes or
installs dependencies, browser binaries, credentials, providers, MCP servers, database migrations,
audit-chain damage, unknown settings, or integration failures. `--fix` cannot be combined with
read-only `--deep` or `--env`.

Exit codes: 0 (selected checks have no failures), 4 (the provider rejected the API key),
3 (another selected check failed), 1 (invalid input).

When a provider rejects the key, every command prints the same message — for example
`API key rejected by Anthropic (401). Check or rotate ANTHROPIC_API_KEY.` — and exits 4. The
provider request id is kept: `--verbose` prints it, and `--json` includes it as
`error.requestId`.

## `qaira evidence <verb>`

Exports, archives, imports, and verifies portable workflow evidence using the versioned
bundle format.

```bash
qaira evidence export --workflow 01ABC --output ./evidence/login-run
qaira evidence verify ./evidence/login-run
qaira evidence pack ./evidence/login-run --output ./evidence/login-run.tar.gz
qaira evidence import ./evidence/login-run.tar.gz --output ./evidence/imported-login-run
```

Export, pack, and import are non-destructive and refuse to overwrite existing paths.
Import accepts gzip-compressed POSIX tar archives, extracts atomically, and verifies
before publishing the output directory. Verification checks the manifest, workflow
record, audit hashes, every registered artifact, and an optional trusted Ed25519
signature. When `evidence.signing.enabled` is true, export requires the configured
private-key environment variable and verify/pack/import require a signed bundle plus the
configured public-key environment variable. See
[Evidence Bundle v1](evidence-bundles.md) for the file contract and security rules.

## `qaira test <description>`

Generates (and optionally runs) a test for a feature.

```bash
qaira test "user can sign in with valid credentials"
qaira test --type=api --api-spec ./api.yaml \
  "create + fetch a pet"
qaira test --base-url http://localhost:3000 \
  --feature-name signup \
  "new user can sign up"
qaira test --scope minimal "smoke check the login form"
qaira test --run "..."   # generate + immediately execute
```

Phases the workflow runs through: REQUIREMENTS → DESIGN →
(`design_review` gate) → WRITING → (`writing_review` gate) → done.
Cost cap: **20 LLM calls or $1.00 per workflow**, whichever comes first. The cap is checked
before every model call, retries included, so a workflow never makes more calls than the cap
(the last call can take spend slightly past the dollar cap). A stop exits `1` with
`qaira.workflow.cost_cap_exceeded` and names the setting to raise
(`llm.maxLlmCallsPerWorkflow` or `llm.costAlertThresholdUsdCents`).

Since v0.6.0, reviewed web/API output must pass strict TypeScript and static checks before
success. Install `@playwright/test` in the target project first;
Qaira uses its declarations and does not install dependencies automatically. The current
profile supports `.ts` batches importing Playwright, generated helpers and your fixtures module
(below), not other project modules or compiler plugins. See
[validation limits](generated-test-validation.md).

The generated code is checked as soon as it is written, before the `writing_review` gate. If it
breaks a validator rule (for example a loop-built test title, `waitForTimeout`, or
`.catch(() => {})`), the writer gets one repair attempt with the exact findings. If the code
is still invalid, the workflow fails and names each file, line and rule. If
`@playwright/test` is missing, it says so; install it and resume with
`qaira test --workflow <id>` without paying for generation again.

`--run` executes **only the spec files this workflow generated** — never your other specs —
and prints pass/fail counts per generated file. Defects are filed only for failures in those
generated files, after classification.

Validated files are published before optional `--run`. Existing files with different content
are preserved and cause a nonzero failure that says whether the file was hand-written or
generated by an earlier Qaira workflow; rename or move it, choose a new `--out` directory, or pass
`--force` to replace it (its current contents are lost; each replaced file is recorded in the
audit log). Generated paths must stay inside the test directory: absolute paths, `..` segments,
and symlinked directories are refused.

Generated web tests navigate with relative paths (`page.goto('/login')`), so the same suite
runs against any environment through Playwright's `baseURL`. Any absolute URL on the
`app.baseUrl` origin is rewritten to a relative path before publication. If your
`playwright.config` sets no `baseURL`, `qaira test` warns and proposes one:

```ts
use: {
  baseURL: process.env.BASE_URL ?? 'http://localhost:3000';
}
```

Qaira never edits `playwright.config` itself; set `BASE_URL` to target staging or CI.
Interrupted generation can reuse identical files. A running resume rechecks current files,
while a completed `--workflow` resume returns history without rewriting or rerunning tests.
`qaira run` checks Qaira-generated specs the same way before it starts Playwright.

### Project fixtures

If your suite extends Playwright's `test` with fixtures (a signed-in page, seeded data), point
Qaira at that module and generated specs will use it:

```yaml
testing:
  fixtures: tests/fixtures.ts # exports `test = base.extend({ … })` and optionally `expect`
```

`qaira test` reads the module's fixtures from its TypeScript types (it never runs your code),
tells the writer to import `test` from it and to use a fixture where it fits (for example a
signed-in page instead of logging in through the UI), and accepts generated specs that import
it. A path that is missing, outside the project, or whose `test` is not a Playwright test
function stops the command with exit `1` before any model call. `qaira doctor` reports the
setting when it is set, and `qaira doctor --deep` lists the fixtures it found.

### `--scope`: how broadly to design

| Scope        | Scenarios per requirement      | Typical LLM cost      | When to use                     |
| ------------ | ------------------------------ | --------------------- | ------------------------------- |
| `minimal`    | ~3 total (1 happy + 1 neg)     | ~$0.10–0.20           | Smoke checks, throwaway flows   |
| `standard`   | ~6–10                          | ~$0.30–0.50 (default) | Most features                   |
| `exhaustive` | ~15–25, every formal technique | up to the cost cap    | Auth, payments, regulated paths |

`minimal` is enforced, not just requested: the design is trimmed to happy paths that cover
every requirement (for API tests, one happy path and one negative per endpoint) plus one
negative scenario.

## `qaira run [pattern]`

**Executes existing** Playwright tests, classifies failures, and (by default)
**auto-heals the first broken locator inline** + files defects. Use this to run
a suite you already have — generated or hand-written. (To _generate_ tests, use
`qaira test`; to repair _one specific_ test you pick, use `qaira fix`.)

```bash
qaira run                            # all tests under ./tests
qaira run tests/login.spec.ts        # single file
qaira run --no-classify              # skip LLM classification
qaira run --no-heal                  # don't auto-heal locators inline
qaira run --xray                     # also capture network (see `qaira xray`)
qaira run -- -g "login"              # arguments after -- go to Playwright unchanged
qaira run --json                     # one terminal result object
qaira run --jsonl                    # event records plus terminal result
```

Arguments after `--` go to Playwright unchanged, except `--reporter` and `--config`, which Qaira
sets itself (passing them is a usage error).

Per-failure classification labels: `real_failure`, `flaky`, `environmental`,
`locator_broken`, `expectation_outdated`, `backend_divergence` (with `--xray`),
`unknown`.

After the results, `run` prints what it decided: each failure's
classification with confidence and a one-line reason, the heal outcome (a
proposed heal shows the locator diff and the `qaira fix … --auto` command that
applies it; LITE mode only proposes), and every defect filed. Failures
classified `create_defect` are filed even when the same run also proposed a
heal; `--no-defect` turns filing off. Defects go where `defects.target` says (`stdout`,
`github` or `jira`, through the configured MCP server). Before a defect goes to GitHub or Jira,
Qaira re-runs that test alone, without retries, and files it only if it fails again the same
way; otherwise the summary shows `✗ not filed (github): … passed when re-run, so it may be
flaky` and nothing is filed. `defects.reproduceBeforeFiling: false` is the explicit override
(recorded in the audit log). The stdout target is never re-run. A failure that an earlier run
already filed to the
same GitHub repo or Jira project (same test, same failure) is not filed again: the summary
shows `↺ already filed` with the earlier link. Re-file by hand if that issue was closed and the
bug came back. The stdout target prints every run. `--json` carries the same data under
`summary`, and each test with its classification under `testResults`.

```text
Classification
  ✗ auth.spec.ts > dashboard shows greeting
      real failure (0.82) — The greeting text "Hello, demo" does not match …
  ✗ auth.spec.ts > login button submits credentials
      broken locator (0.72) — Locator '#login-button' resolved to 0 elements.

Proposed heal (not applied — LITE mode)
  auth.spec.ts > login button submits credentials
  - page.locator('#login-button')
  + page.getByTestId('login-btn')
  Apply with: qaira fix tests/auth.spec.ts --scenario "login button submits credentials" --auto

Defects
  ✓ filed (stdout): [HIGH] Dashboard greeting shows the username instead of the display name
```

## `qaira fix [target]`

**Repair one specific broken test you select** — a targeted, user-directed heal
with apply/dry-run control and re-verification. (This is the deliberate
counterpart to `run`'s automatic inline heal: `run` fixes the first broken
locator it hits mid-run; `fix` is you pointing at a known failure and repairing
just that one.)

```bash
qaira fix --last-failure             # fix the most recent failure
qaira fix --auto                     # auto-apply when confidence > 0.85
qaira fix tests/login.spec.ts        # targeted file
```

Qaira re-captures the page DOM, asks the model for a replacement locator, differentially compiles
the exact preview, and writes only if the source is unchanged. It then re-runs **only the healed
test** (its file plus a `--grep` on its title) and judges the heal on that test's result alone;
other failures in the same file are reported as unrelated and never roll back a correct heal.
The heal re-check inside `qaira run` uses the same rule. It persists
the outcome as immutable JSON under `.qaira/healing/<workflow-id>/`. The pending and final evidence
records contain the locator proposal, redacted DOM hashes, reversible patch, semantic checks, rerun,
and verdict; they are also included by evidence-bundle export. An AST guard limits automatic changes
to locator-building calls on the same page object; actions, control-flow injection, and new positional
`.first()`, `.last()`, or `.nth()` selectors require review. A proposal that violates this boundary or
introduces a new compiler/static-policy error is rejected before the file or Playwright process is
touched. Failed verification rolls back only when the file still matches the applied hash, preserving
manual edits made during the rerun. `--keep-failed-patch` explicitly retains an unsuccessful patch.

The model is shown the spec and the files it imports by relative path (page objects and helpers),
and the patch goes to the file that defines the locator, so a locator in `LoginPage.po.ts` is healed
there. The target may be given relative to the project (`tests/login.spec.ts`, as `qaira run`
prints it) or relative to Playwright's `testDir`. When a test times out, the locator named in the
action's call log is used, not just the first error line.

## `qaira snapshot <verb>`

Visual baselines lifecycle.

```bash
qaira snapshot init-spec        # write a starter visual-spec.json (one snapshot of "/")
qaira snapshot capture --spec visual-spec.json   # record baselines for the spec's snapshots
qaira snapshot check            # diff current screenshots against baselines
qaira snapshot review           # interactive: approve / reject diffs
qaira snapshot capture --spec visual-spec.json --update # re-capture after intentional changes
```

The spec is JSON: `{ "snapshots": [ { "id": "s1", "name": "login-page", "route": "/index.html",
"setupSteps": [], "viewports": ["desktop"], "priority": "P1" } ] }`. `route` is opened under
`app.baseUrl`; `viewports` are names from `visual.viewports`. `qaira snapshot capture --help`
explains every field.

`check` exits 0 if no regressions, 7 if any over-threshold diff is
classified as a regression, 2 when a diff needs human review (pending) —
including a change that looks intentional, since its baseline only moves
once you accept it.

The classifier **sees the screenshots**: the baseline and current images
cropped to the changed area, plus the full-page diff, sent as image
content to Anthropic or OpenAI. Large screenshots are cropped and scaled
down first (longest edge ≤ 1568 px), so each diff adds at most a few
thousand input tokens. It also weighs pixel-diff stats and recent git
history (commit messages + changed files). Each diff prints the verdict,
confidence, and a one-line reason; `--json` carries the full
classification. If the images can't be attached, the model classifies
from text alone and an "intentional" or "noise" verdict is routed to **review**
instead of clearing the diff. Either verdict also needs the classifier's adjusted confidence
to be at least 0.6 (a "noise" verdict on a diff larger than 0.05% of pixels never reaches
it); otherwise the diff waits for review (exit 2) and the reason is printed. Accepted noise is
recorded as resolved. A key the provider rejects stops the check with exit 4. The threshold is
`--threshold`, else `visual.diffThresholdPercent`. Confirm intentional changes via
`qaira snapshot review` (or re-capture with `--update`). A dimension
change (resized page) always surfaces for review even when the
overlapping pixels are identical.

## `qaira explore <url>`

Generate an exploration charter and unverified hypotheses for a URL.

```bash
qaira explore http://localhost:3000 --focus "auth bypass paths"
```

**No browser session is run.** Qaira captures one page snapshot and makes
one model call that returns a charter (mission, areas to probe, oracles,
techniques), planned probes, and hypotheses about likely bugs. Nothing is
executed or reproduced, so hypotheses are listed but **not filed as
defects** by default. The elapsed time shown is measured by Qaira.

- `--duration <seconds>` — time budget the charter plans for (min 60, default 600).
- `--focus <text>` — natural-language focus hint.
- `--charter-only` — generate the charter and stop.
- `--file-hypotheses` — file each hypothesis as a defect on the stdout target,
  titled `[Hypothesis] …` and labelled `hypothesis`, `unverified`. External
  (GitHub/Jira) filing of unverified hypotheses stays blocked.
- `--no-defects` — never file (overrides `--file-hypotheses`).

Output: `.qaira/specs/<workflow-id>/Charter.json` and `SessionNotes.md`.
A real browser-driving exploratory loop is planned for v0.7.

## `qaira a11y <url>`

Run a **deterministic accessibility scan** (axe-core) against a URL,
then have the LLM **triage** the findings: prioritize by real user
impact, map each to a WCAG success criterion, and draft a remediation.

axe-core sorts findings into three buckets, and Qaira keeps them
separate so the right things gate the build:

- **Violations** — undeniable WCAG defects. These **fail the command
  (exit 7)** and are filed as defects.
- **Needs review (incomplete)** — axe couldn't be certain (e.g. contrast
  over a background image it can't sample). **Reported** for manual
  review but **never gates** and is **not filed**.
- **Best practices** — recommendations, not WCAG breaks (only surfaced
  when you pass the `best-practice` tag). **Reported** only; never gates,
  never filed.

```bash
qaira a11y https://example.com
qaira a11y https://example.com --wcag-level AAA
qaira a11y https://example.com --no-defects        # report only
qaira a11y https://example.com --defect-target github --defect-repo owner/repo
```

axe-core is the source of truth (it finds _what's_ wrong, deterministically);
the `audit.a11y` skill adds judgment on top. When triage can't run (no API key, or the model
call fails), Qaira lists the raw findings instead: each rule with how many elements it affects,
the first three selectors, and axe's help link:

```text
  ⚑ [violation/critical] image-alt: Ensure <img> elements have alternative text or a role of none or presentation
      5 elements: img[src="logo.png"], img.hero, img#a (+2 more)
      https://dequeuniversity.com/rules/axe/4.10/image-alt?application=playwright
```

`--json` always includes every finding with all its nodes (selector, HTML, failure summary)
under `findings`. Requires `@axe-core/playwright`
installed in your project (`npm i -D @axe-core/playwright`) — same model as
Playwright; Qaira bundles neither. Exit code: `7` only if a real
**violation** is found (CI-gateable); `0` if the page is clean or has
only needs-review / best-practice findings; `3` if axe/Playwright isn't
installed.

## `qaira mcp <verb>`

Manage optional stdio MCP servers such as GitHub or Jira integrations.

```bash
qaira mcp list
qaira mcp add github npx --arg=-y \
  --arg=@modelcontextprotocol/server-github --env GITHUB_TOKEN='$GITHUB_TOKEN'
qaira mcp test github
qaira mcp enable github
qaira mcp disable github
qaira mcp remove github
```

Signature is `qaira mcp add <name> <command>`. The current release supports
`stdio` only; HTTP and SSE are rejected. Repeatable `--arg <arg>` and
`--env KEY=VALUE` configure the subprocess; repeatable `--allow-tool <tool>` lists the tools the
agent's `call_mcp_tool` may call (none by default). See [`mcp-servers.md`](mcp-servers.md).

Pass a secret as a reference in single quotes (`--env GITHUB_TOKEN='$GITHUB_TOKEN'`): Qaira
resolves it from your environment when it starts the server, and refuses a literal value for a
key whose name looks like a credential (token, secret, password, API key). `mcp list` never
shows such a value. Re-adding an existing name is refused unless you pass `--replace`; a server
name uses letters, digits, `.`, `_` and `-`, and a malformed `--env` is a usage error.

## `qaira config <verb>`

Read or write Qaira config values.

```bash
qaira config get mode                      # → LITE
qaira config set mode FULL
qaira config set llm.maxLlmCallsPerWorkflow 25
qaira config show                          # full resolved config
qaira config validate                      # schema + compatibility diagnostics
qaira config explain llm.provider          # value and winning source
qaira config diff                          # changed paths/sources versus defaults; no values
qaira --profile ci config diff --against-profile local
qaira config migrate                       # preview forward-only migrations
qaira config migrate --write               # apply after creating config.yaml.bak
qaira config edit                          # opens $EDITOR
```

`set` validates against the schema before writing — invalid values
are rejected without touching the file. Negative numbers are values, not options:
`qaira config set <key> -5` reaches the schema check (as does `qaira config set <key> -- -5`). `validate` reports unknown, ignored, and
conflicting settings. `explain [key]` shows deterministic value provenance; the current
CLI resolves defaults, organization policy, `.qaira/config.yaml`, an optional additional
`--config` file, a named profile, `QAIRA_CONFIG_OVERRIDES`, and CLI flags. Later layers win.
Set `QAIRA_ORG_CONFIG` and `QAIRA_PROFILE` when passing the matching global flags is
inconvenient. Environment overrides must be a JSON object and are schema validated, for
example `QAIRA_CONFIG_OVERRIDES='{"mode":"FULL"}'`. API keys never belong in that object.
Neither diagnostic command modifies configuration.

`diff [key]` compares the active resolved configuration against Qaira defaults. Supply
`--against-profile <name>` to use a named profile as the baseline instead. The baseline
retains the same organization, repository, environment, and CLI overrides as the active
resolution; those higher-priority overrides can therefore mask profile differences.
Arrays are compared as whole values; equal values are omitted even when their sources differ.
Reports contain only changed paths, change kinds, and before/after source metadata, never
configuration values. Diagnostics identify the baseline or target without echoing parser input.
No files or databases are changed and no providers are called. Differences still exit `0`;
invalid inputs or an unknown key exit `1`. JSON/JSONL use the standard terminal envelope.

`migrate` is also read-only by default. Its operation list contains paths and actions, not
configuration values. `--write` explicitly applies the same plan, preserves non-migrated YAML
comments, and creates the next available `config.yaml.bak[.N]` beside the source file. Current
version-1 automation moves deprecated `paths.testDir` and `test.*` fields into `testing.*`;
when old and new fields conflict, the current `testing.*` value wins.

Named profiles are ordinary partial YAML files such as `.qaira/profiles/ci.yaml` or
`.qaira/profiles/production-safe.yaml`. Profile names cannot contain path separators.
Deprecated `paths.testDir` and `test.*` keys are mapped read-only with warnings during normal
commands; use `qaira config migrate` to preview their persistent replacement.

## `qaira review`

One queue for everything waiting for a person's decision:

- **workflow gates**: the design/writing review pauses that block a `test` run;
- **queued fixes**: locator fixes `qaira fix` proposed but did not apply (LITE/FULL mode
  without `--auto`, or confidence too low);
- **visual changes**: pending visual diffs from `qaira snapshot check` (`qaira snapshot
review` still works for these alone).

```bash
qaira review                       # walk the whole queue (needs a terminal)
qaira review --list                # print the queue with ids; decides nothing
qaira review --kind heal           # only queued fixes (gate | heal | visual)
qaira review --workflow <id>       # one workflow's items
qaira review --approve <id> --reason "matches the new markup"
qaira review --reject <id>         # id from --list: review id, gate id, diff id or fix workflow id
qaira review --auto-approve        # approve all pending workflow gates (CI); not fixes or visuals
```

Approving a gate resumes its workflow. Approving a fix applies it, validates it and re-runs
the test, exactly as `qaira fix --auto` would, without a new model call; rejecting it leaves
the file alone. Approving a visual change copies the new screenshot over the baseline.

**Every decision is a review record** bound to the exact proposal you saw: the gated skill
output, the locator change plus the file's current contents, or both screenshots' bytes. If
the proposal changes before your decision applies (a new design output, an edited test file,
a re-run that replaced the screenshot), the decision is refused and the new version waits
for review. An approved gate whose design changes afterwards is reviewed again when the
workflow resumes. `fix --auto`, `test --yes` and `snapshot review --auto-apply` record their
decisions the same way. Decided records cannot be changed or deleted; each decision is in the
audit log, is signed with the evidence key when `evidence.signing` is configured, and is
checked by `qaira history --verify`.

## `qaira history`

Show workflow history and audit data.

```bash
qaira history                      # list all workflows
qaira history --workflow <id>      # show one workflow's events
qaira history --last               # shortcut for --workflow <most-recent-id>
qaira history --verify             # check the audit chain, its signed head, triggers, and run results
qaira history --export-anchor a.json   # save the chain head to keep outside this machine
qaira history --verify --anchor a.json # also detect a rollback or rewrite since that export
qaira history --verify --require-signature  # fail unless the head is signed or matches --anchor
qaira history --verify --json      # machine-readable verification result
qaira history --status abandoned   # workflows no process is running any more
qaira history --abandon <id>       # close one of them (it becomes aborted)
```

**Verifying without the audit key.** The chain head is signed with the audit key. On a machine
without it (a CI runner, an auditor's laptop), a log rewritten with recomputed hashes still
verifies, so `--verify` warns and reports `"signatureChecked": false, "headTrusted": false` in
`--json`. Pass `--require-signature` to make that a failure; a valid `--anchor` exported where
the key lives also vouches for the head. This matches `qaira evidence verify`, which refuses a
signed bundle it cannot check.

**Artifact manifests.** When a workflow finishes, Qaira seals its artifacts (DesignSpec, a11y
report, healing evidence, …) in `.qaira/manifests/<id>.json`: each file's path and SHA-256, plus
the audit chain head at that moment. With evidence signing configured (`evidence.signing`), the
manifest is signed (`.sig`, Ed25519). The audit log records the manifest's own hash.
`--verify` checks every manifest and exits 1 naming a file that is missing or changed after the
workflow finished, a manifest edited after sealing, an artifact record that no longer matches,
or (with signing enabled) a missing or invalid signature.

**Review decisions.** `--verify` also checks every review decision: its proposal still has
the recorded hash, the decision matches the one in the audit log, and (with signing enabled)
its signature is present and valid.

**Stuck workflows.** A workflow whose process crashed or was killed stays `running`. Once no
process holds it and it has made no progress for 30 minutes (longer than any single step),
`history` shows it as `abandoned`, lists it under the table with what to do, and `doctor`
warns about it. `test` and `run` workflows resume with `qaira test|run --workflow <id>`, which
reuses the work already paid for; other commands cannot resume, so run them again.
`--abandon <id>` closes an abandoned workflow, or one `blocked` at a review gate you no longer
want: it becomes `aborted`, its pending review gates expire, and the closure is audited. It
refuses a workflow that is still making progress or already finished. `--workflow <id>` on a
stuck or blocked workflow ends with the same guidance.

STATUS is the workflow: `completed`, `failed` (the workflow itself errored), `aborted`,
`blocked`, `running` or `abandoned` (running, but no process has worked on it for 30 minutes). RESULT is how its latest test run went: `passed`, `failed`, `flaky` or
`errored`, or `-` when it ran no tests. So a `run` with failing tests shows
`completed  failed`. `--json` uses the same `status` and `result` values.

The audit chain is hash-linked SHA-256 + ULID; tampering is
detected at `--verify` time. Run results (the `runs` and `test_results`
tables) are covered too: when a run finishes, and again whenever
classification updates a result, Qaira appends an audit entry holding a
SHA-256 of the run row and of each result (status, name, file, error,
classification). `--verify` recomputes those hashes and exits 1 naming
every run and test whose stored result changed, was deleted, or was
added; the list view marks such runs with `!`. Runs recorded before this
check existed (v0.5.3 and earlier) have no per-test hashes: `--verify`
compares their status and totals with the audit log's execution record
and reports them as not individually covered, without failing.

The list-mode columns are:

| Column    | Meaning                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `ID`      | Workflow ULID                                                                                                                   |
| `COMMAND` | The CLI verb (`test`, `run`, `fix`, `snapshot`, …)                                                                              |
| `STATUS`  | The workflow: `completed`, `failed` (the workflow itself errored), `aborted`, `blocked` or `running`                            |
| `RESULT`  | The latest test run: `passed`, `failed`, `flaky` or `errored`; `-` when the workflow ran no tests                               |
| `AGE`     | Relative time since the workflow was created (`5m ago`, `2h ago`)                                                               |
| `TESTS`   | Roll-up of the latest run's pass/fail/flake/skip counts (e.g. `3✓/2✗`); `-` when the workflow has no run (generate-only `test`) |
| `COST`    | LLM spend so far, in dollars, totalled from the audit log (also for `fix`, `a11y`, `snapshot` and blocked workflows)            |
| `TIME`    | Wall-clock duration from created → finished                                                                                     |

`--limit <n>` takes a whole number of at least 1, and `--status` one of the STATUS values (or
the older `succeeded` and `cancelled`); anything else is a usage error. `--workflow <id>` with an
unknown id exits 1.

## `qaira xray <verb>` (v0.4)

Capture the network traffic your tests produce, diff it against a known-good
baseline, and catch **backend divergences the UI can't see** — a `/api` call
that 500s, a status that flips, or a response shape that changes while the page
still renders fine.

Capture is opt-in per run and needs **zero test-file changes** — Qaira writes a
wrapper Playwright config under `.qaira/xray/` that records a HAR; your own
`playwright.config` is never modified.

> **Capture scope (v0.4).** xray capture is built on Playwright's `recordHar`,
> which writes one HAR per browser context and overwrites it per test. So
> **capture is reliable for a single test at a time** — target one test and it's
> captured completely:
>
> ```bash
> qaira run path/to/one.spec.ts --xray        # a single-test file
> qaira run --xray -- -g "the test name"       # one test by name
> ```
>
> Capturing a **whole multi-test suite** in one `--xray` run is **experimental**
> in v0.4: only the last test's traffic is reliably retained per worker. Robust
> per-test capture across a full suite lands in a follow-up (an opt-in fixture).
> The diff / baseline / `backend_divergence` machinery itself is solid — it's the
> multi-test _capture_ step that's limited.

```bash
qaira run --xray                 # capture at the default level (summary)
qaira run --xray=full            # capture larger bodies (256 KB)
qaira run --xray-strict          # UI-green run with a backend divergence → exit 6

qaira xray show [runId|workflowId]   # per-step causal graph (default: the latest capture)
qaira xray diff <runA> [runB]        # diff a capture vs another, or its baseline
qaira xray baseline set <runId>      # pin a run as the baseline
qaira xray baseline clear <runId>    # clear a (test, browser) baseline
qaira xray volatility show <testId>  # inspect the learned "stable contract"
qaira xray volatility reset [testId] # forget learned volatility
```

How it stays quiet: after two green runs, Qaira learns which fields/requests
naturally vary (timestamps, tokens, pollers) and diffs those by shape only.
Static assets (scripts, styles, images, fonts) are not diffed, and a run is
compared only with a baseline captured against the same host. Each test records
its own HAR. Run ids printed by `qaira run` work wherever a capture id does.
xray records browser traffic; API tests that call Playwright's `request` fixture
directly are not captured.
Incomplete and background traffic never raises a failure signal. Configure via
the `xray:` block in `.qaira/config.yaml` (`level`, `redact`, `ignoreHosts`,
`volatileParams`, `retainRuns`). Redaction happens **before** anything is hashed or stored:

- Fields and URL parameters with secret-like names are always redacted, with no configuration:
  passwords, tokens (`accessToken`, `refresh_token`, `csrfToken`, …), API keys, client
  secrets, private keys, session ids, cookies, card numbers. In URLs, an OAuth `code` too.
- `redact` adds your own JSONPaths (`$.profile.dateOfBirth`, `$..taxId`).
- Form bodies are stored with those fields redacted; other non-JSON text (HTML, plain text)
  is kept only as a hash.
- Values typed into fields never appear in step labels.
- The raw HAR files and step data are deleted as soon as the run is ingested, and the audit
  record of each capture notes the rules applied (as a hash).

A corpus of secret-bearing requests (`packages/runtime/test/fixtures/xray/redaction-corpus.json`)
checks that none of them reaches the database or disk.

Full initiator-level causality is Chromium-only; other browsers use temporal
attribution.

`<runId>` may be a capture id from `xray show`, a workflow id, or the run id `qaira run` prints
(`Run <id>`). When that run captured several tests, `xray diff` lists their capture ids to
choose from. Tests are identified by file and full title, including `test.describe` titles.
A request that returns the same error as in the baseline (a known 404, say) is not a
divergence. xray records browser traffic only: tests that use Playwright's `request` fixture
(API tests) are not captured, and a run that captures nothing says so.

## Exit codes

| Code  | Meaning                                                                                            |
| ----- | -------------------------------------------------------------------------------------------------- |
| `0`   | SUCCESS                                                                                            |
| `1`   | USER_ERROR — bad input, missing config, gate rejected                                              |
| `2`   | GATE_BLOCKED — paused at a gate, or diffs left for review (informational)                          |
| `3`   | TOOL_ERROR — MCP unreachable, Playwright missing or crashed                                        |
| `4`   | LLM_ERROR — API key missing or rejected, rate limit, timeout                                       |
| `5`   | INTERNAL — unrecoverable bug; please open an issue                                                 |
| `6`   | PASS_WITH_NETWORK_DIVERGENCE — UI tests passed but xray (`--xray-strict`) saw a backend divergence |
| `7`   | TESTS_FAILED — a test failed, a visual regression was found, or an accessibility violation         |
| `130` | CANCELLED — interrupted (Ctrl+C)                                                                   |

Ctrl+C during `test`, `run`, `explore` or `a11y` stops the current step (the model call
or Playwright run) and ends the workflow as `cancelled`; press it again to quit at once.
Resuming a workflow another process still holds names when its lease expires (five
minutes after that run's last step) and exits `1`.

### Without an API key

`qaira run`, `qaira snapshot check` and `qaira a11y` still do their deterministic work. They
print one warning, `AI step skipped: no API key for provider <provider>`, skip the AI step
as if `--no-classify` were set, and exit on the result: `run` exits `7` if a test failed,
`snapshot check` exits `7` on any over-threshold diff, and `a11y` reports the raw axe
findings. `qaira test`, `qaira fix`, `qaira explore` and `qaira review` (when a gate is
pending) cannot work without the model: they check the key before doing anything and exit
`4`. A missing or rejected key never exits `5`.

## Environment variables

Besides the provider key (`ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, or the variable named in
`llm.apiKeyEnv`), Qaira reads these. `qaira doctor --env` shows which are set.

| Variable                      | Effect                                                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------------------------------- |
| `QAIRA_LLM_TIMEOUT_MS`        | Abort a model call after this long with no response data. Default `120000` (2 minutes); `0` disables it. |
| `QAIRA_LLM_MAX_CALL_MS`       | Abort a model call that runs longer than this overall. Default `900000` (15 minutes); `0` disables it.   |
| `QAIRA_CONFIG_OVERRIDES`      | JSON object applied as the environment configuration layer.                                              |
| `QAIRA_ORG_CONFIG`            | Organization config file (same as `--org-config`).                                                       |
| `QAIRA_PROFILE`               | Config profile name (same as `--profile`).                                                               |
| `QAIRA_AUDIT_KEY`             | Audit-chain signing key (hex or base64, at least 32 bytes); for CI.                                      |
| `QAIRA_AUDIT_KEY_FILE`        | Audit key file path. Default `~/.config/qaira/audit.key`.                                                |
| `QAIRA_CAPTURE_WAIT_UNTIL`    | Page-load event for grounding and heal page captures: `load`, `domcontentloaded` or `networkidle`.       |
| `QAIRA_AXE_WAIT_UNTIL`        | Page-load event before `qaira a11y` scans: `load`, `domcontentloaded` or `networkidle`.                  |
| `QAIRA_SCREENSHOT_WAIT_UNTIL` | Page-load event before snapshot screenshots. Default `networkidle`.                                      |

Model calls stream, so a long generation is not cut off while the provider is still sending.
A call that times out exits `4` with the skill name and the setting to raise.
