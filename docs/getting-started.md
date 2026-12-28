# Getting started with Qaira

A 15-minute walkthrough — from `npm install` to your first generated,
running, self-healing Playwright spec.

> Qaira is local-first. Nothing leaves your machine except the LLM
> calls themselves (Anthropic API), and only when a skill explicitly
> needs the model.

## The journey at a glance

```
 install ─▶ init ─▶ doctor ─▶ test ─▶ run ─▶ fix ─▶ a11y / explore / snapshot ─▶ history
  set up        verify       GENERATE EXECUTE HEAL    EXPAND COVERAGE              AUDIT
```

| Stage        | Command                                                                | What you get                                                               |
| ------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **Set up**   | `qaira init` + `qaira doctor`                                          | a `.qaira/` project, environment verified                                  |
| **Generate** | `qaira test "<feature>" --run`                                         | a DesignSpec + Playwright spec + Page Object (optionally run)              |
| **Execute**  | `qaira run`                                                            | tests run; failures classified (real_failure / flaky / locator_broken / …) |
| **Heal**     | `qaira fix --last-failure --auto`                                      | broken locators re-inferred, patched, re-verified                          |
| **Expand**   | `qaira a11y` · `qaira explore` · `qaira snapshot` · `qaira run --xray` | accessibility, exploratory, visual, and network coverage                   |
| **Audit**    | `qaira history --verify`                                               | a tamper-evident hash-chained record of every decision                     |

The rest of this page walks each stage end to end. New here? Just go
top to bottom.

## 1. Prerequisites (2 min)

You need:

- **Node 22.13 or newer** — `node --version`. (Qaira uses Node's built-in
  SQLite, `node:sqlite`, which needs no flag from Node 22.13, so there's no
  native module to compile.)
- **An LLM provider API key.** Anthropic is the default — set
  `ANTHROPIC_API_KEY` (get one at
  [console.anthropic.com](https://console.anthropic.com/settings/keys)). Prefer
  OpenAI? Set `llm.provider: openai` in `.qaira/config.yaml` and export
  `OPENAI_API_KEY` instead.
- **Playwright** in your project — Qaira drives it but bundles nothing:
  ```bash
  npm i -D @playwright/test && npx playwright install
  ```
  (Add `npm i -D @axe-core/playwright` if you'll use `qaira a11y`.)

## 2. Install (1 min)

```bash
npm i -g qaira
```

(The installed command is `qaira`.) Verify:

```bash
qaira --version
```

If `qaira` isn't found, your global npm bin isn't on your PATH —
`npm config get prefix` shows where it lives.

## 3. Initialize a project (1 min)

In an existing repo (or a new empty folder):

```bash
qaira init
```

This creates:

- `.qaira/` — workflows DB, audit log, baselines, generated runs
- `QAIRA.md` — project memory (edit it; Qaira reads it before every
  skill invocation)
- `.qaira/config.yaml` — locked config; tweak via `qaira config set`

Then run a sanity check:

```bash
qaira doctor
```

It validates: API key present, Node version OK, `.qaira/` writable,
SQLite migrations applied, `config.yaml` valid, and Playwright /
axe-core reachable — each with the exact fix command if something's
off.

## 4. Generate your first test (5 min)

Point Qaira at a real (or sample) web app:

```bash
# In one terminal — boot the sample app
cd examples/sample-web-app && node server.mjs   # → http://localhost:3000

# In another — generate a spec
qaira test --base-url http://localhost:3000 \
  "user can sign in with valid credentials"
```

Qaira will:

1. Read `QAIRA.md` for your project's conventions.
2. Score risk on the description (sign-in is HIGH — it touches auth).
3. Generate a `DesignSpec.json` listing scenarios + oracles.
4. (LITE mode) Pause at the design gate for your review (`qaira review`).
5. **Capture the live pages** from `app.baseUrl` (the start page plus the same-origin
   pages it links to, up to `testing.groundMaxPages`) and generate locators against the
   real DOM (DOM grounding — on by default for web). Locators that don't cleanly
   match the page are flagged inline. Skip with `--no-ground` if the app isn't
   running yet. Pages behind sign-in redirect to your login page and are not
   grounded; point `testing.groundStorageState` at a Playwright storage state
   (e.g. `playwright/.auth/user.json` from your auth setup step) to capture them
   signed in.
6. Generate a Playwright spec with a Page Object.
7. Write the spec under `tests/` with the canonical Qaira-generated header.

Total LLM cost is hard-capped at **20 calls or $1.00 per workflow** —
whichever hits first (configurable via `llm.maxLlmCallsPerWorkflow` /
`llm.costAlertThresholdUsdCents`).

## 5. Run the test (1 min)

```bash
qaira run
```

Output streams pass/fail per test; failures are auto-classified as
`real_failure`, `flaky`, `environmental`, `locator_broken`,
`expectation_outdated`, `backend_divergence` (with `--xray`), or `unknown`.
Failed tests get a workflow ID — feed it to `qaira fix` to attempt a self-heal.

## 6. Inspect what happened (1 min)

```bash
qaira history             # list workflows
qaira history --verify    # confirm the audit chain isn't tampered with
```

Every meaningful event is hash-chained in `.qaira/workflows.db` —
including the LLM calls themselves, with token counts and costs.

## 7. Heal a broken test (3 min)

When a locator drifts:

```bash
qaira fix --last-failure --auto
```

Qaira rereads the page, infers the new locator, patches the spec,
re-runs the test. If the new test passes, the swap is auto-applied;
if confidence is low, you get a diff to approve.

## 8. Visual regression (2 min, optional)

```bash
qaira snapshot init-spec     # writes visual-spec.json (one snapshot of "/"); edit its routes
qaira snapshot capture --spec visual-spec.json   # records a baseline per snapshot and viewport
qaira snapshot check         # diffs current screenshots against baselines
qaira snapshot review        # interactive: approve / reject diffs
```

Diffs above 0.1% are classified by the LLM as `regression`,
`intentional`, `noise`, or `ambiguous` before you ever see them.

## 9. Accessibility scan (2 min, optional)

```bash
qaira a11y http://localhost:3000 --wcag-level AA
```

Runs **axe-core** deterministically (the source of truth for _what's_
wrong), then uses the LLM to **triage** — never to invent — findings.
Results are bucketed into **violation** (real WCAG defects),
**needs-review** (manual confirmation), and **best-practice**. The
command **exits 7 only on real violations**, so you can gate CI on it.
Needs `@axe-core/playwright` installed.

## 10. Exploration charter (optional)

```bash
qaira explore http://localhost:3000 --duration 900 --focus "checkout flow"
```

Plans an exploratory session from one page snapshot: a charter of edge
cases scripted tests miss — input attacks, stale-session/back-button
issues, boundary inputs — plus hypotheses about likely bugs. **No browser
session is run**, so hypotheses are unverified and are not filed as
defects unless you pass `--file-hypotheses`. `--duration` is the time
budget in seconds (≥ 60) that the charter plans for.

## 11. Network divergence — xray (optional, v0.4)

```bash
qaira run tests/cart.spec.ts --xray        # capture the test's network traffic
qaira xray show <runId>                     # the per-step causal graph
qaira run tests/cart.spec.ts --xray-strict  # exit 6 if the backend diverged
```

`--xray` records the network each test produces, diffs it against a known-good
baseline, and catches **backend regressions the UI can't see** — a passing test
whose `/api` call 500s, drops a field, or flips a status. Such a divergence is
classified `backend_divergence`; under `--xray-strict` it returns exit `6`.

> **v0.4 scope:** capture is reliable when you target **one test at a time**
> (a single file or `-g "<name>"`); whole-suite multi-test capture is
> **experimental** (a Playwright `recordHar` limitation). Inspect with
> `qaira xray show|diff|baseline|volatility`; configure via the `xray:` block in
> `.qaira/config.yaml`.

## 12. Work with the agent (0.2)

Instead of choosing commands yourself, you can ask Qaira's agent:

```bash
qaira
› run the sign-in tests and tell me why any of them fail
```

It plans, then calls tools — reading files, capturing pages, running tests — and shows a line
for each. Before it writes test files or runs tests it asks (`a` allow once, `s` allow for the
session, `d` deny); in LITE mode reading the project and looking at the app need no approval.
`/cost` shows what the session has spent, `/exit` quits, and `qaira --continue` picks the
session up later. See [commands.md](commands.md#qaira--the-agent-02) for the details.

## Going non-interactive (CI)

In a pipeline you usually don't want gate prompts:

```bash
qaira test "user can sign in" --run --yes   # auto-approve any gate
qaira -p "run the suite and summarise the failures" --allow execute   # the agent, headless
```

A headless agent cannot ask, so it is refused anything the mode would ask about unless
`--allow` names that permission class (`write`, `execute`, `external`).

`--yes` auto-approves blocking gates for that run. Every command exits
with a stable code (`0` success · `1` user error · `2` gate
blocked · `3` tool/dep missing · `4` LLM error · `5` internal · `6`
pass-with-network-divergence under `--xray-strict` · `7` tests failed, regressions or
violations) — see the full exit-code
table in [commands.md](commands.md#exit-codes).

## What's next

- [`commands.md`](commands.md) — full CLI reference
- [`skills-reference.md`](skills-reference.md) — what each skill does
- [`mcp-servers.md`](mcp-servers.md) — connect GitHub or Jira for defect filing
- `examples/sample-web-app/README.md` — the demo app from §4

Stuck? `qaira doctor` first; if that's clean, `qaira history --json`
on the failing workflow tells the full story.
