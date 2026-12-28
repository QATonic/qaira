# CLAUDE.md — Qaira Project Context

> This file is auto-loaded by Claude Code. It is the single source of truth for project
> conventions. When in doubt, follow this file. When this file is silent, fall back to
> `ARCHITECTURE.md`.

---

## What is Qaira

Qaira is an open-source AI QA engineer that lives in the terminal. It designs, writes,
runs, heals, explores, and audits web UI and API tests. The project is pre-1.0.
Mental model: **Claude Code, but for QA work instead of feature coding.**

Distribution: npm package, MIT license. Local-first (SQLite + filesystem). Cloud comes later.

---

## Reference documents (read these when needed)

- `ARCHITECTURE.md` — how the packages fit together
- `CONTRIBUTING.md` — setup, tests, and pull requests

Some code comments cite `docs/internal/…`. Those are the maintainers' design notes and are not
part of this repository; the code and tests are the reference.

**User-facing docs — `docs/`:**

- `docs/getting-started.md` — 15-minute onboarding
- `docs/commands.md` — friendly CLI reference
- `docs/skills-reference.md` — what each skill does, in user terms
- `docs/mcp-servers.md` — supported MCP servers + how to add

When asked to do something covered by one of these docs, **read the relevant doc first**,
then implement. Don't reinvent decisions that are already made.

---

## Stack (locked — do not deviate without explicit approval)

- Language: **TypeScript 5.x**, strict mode
- Runtime: **Node 22 LTS** (≥22.13 — the first release where the built-in `node:sqlite` needs no flag)
- Module system: **ESM** (`"type": "module"` in package.json)
- Package manager: **pnpm**, monorepo via workspaces
- CLI parser: **Commander.js**
- Terminal UI: **Ink** (React for terminals) — used for interactive screens (the agent session, review, snapshot review, gate prompts). Plain stdout for streaming output.
- State machine: **hand-rolled** for v0.1 (XState only if complexity demands it)
- Schema validation: **Zod** everywhere — no Joi, Yup, ajv
- LLM client: provider SDKs directly — **`@anthropic-ai/sdk`** (default) and **`openai`** (since v0.2), selected by `llm.provider`. Both sit behind the `LlmClientLike` interface + a `createLlmClient` factory; skills/orchestrator stay provider-blind. **No LangChain, no LlamaIndex.**
- MCP client: **`@modelcontextprotocol/sdk`**
- Storage: **`node:sqlite`** (Node's built-in, synchronous, no daemon, no native build) via a thin `SqliteDb` adapter in `runtime/src/storage/sqlite.ts`
- Test framework: **vitest**
- Build: **tsup** (esbuild under the hood)
- Logging: **pino** + pino-pretty for dev
- Hashing: Node native **`crypto`**
- ID generation: **ulid** (time-ordered, sortable)

### Why these choices

Boring stack, fast to ship, AI coding agents already know them well. If you find yourself
wanting to add a dependency, ask first — every dep is a future maintenance cost for a solo team.

---

## Repository layout (locked)

```
qaira/
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── CLAUDE.md                           # this file
├── README.md
├── LICENSE                             # MIT
├── packages/
│   ├── cli/                            # qaira CLI binary
│   ├── runtime/                        # agent runtime (orchestrator, skills, gates, audit)
│   ├── skills/                         # skill registry
│   └── shared/                         # shared types, utilities, Zod schemas
├── examples/                           # sample projects for testing Qaira
├── docs/                               # all the docs above
└── scripts/                            # dev scripts (build, release, seed)
```

Within each package:

```
packages/<name>/
├── src/
│   ├── index.ts                        # public exports
│   └── ...
├── test/                               # vitest tests, mirroring src/ structure
├── package.json
├── tsconfig.json
└── tsup.config.ts
```

---

## Build, test, run (commands)

All commands run from the repo root unless noted. pnpm workspaces fan out with `-r`.

**Build** — packages depend on each other's `dist/`, so build before typecheck/run:

```bash
pnpm build                 # build all packages in dependency order (tsup)
pnpm --filter @qaira/shared build   # build one package
```

Note: `cli` and `runtime` builds run extra `node scripts/copy-*.mjs` steps (migrations, capture/visual scripts, templates, runtime assets). Plain `tsup` alone is not enough for those two — always use the package's `build` script.

**Typecheck / lint / format:**

```bash
pnpm typecheck             # tsc --noEmit across all packages (needs dist/ built first)
pnpm lint                  # eslint . ; pnpm lint:fix to autofix
pnpm format                # prettier --write . ; format:check to verify only
```

**Test** (vitest):

```bash
pnpm test                  # all packages, all suites (vitest run)
pnpm test:unit             # only test/unit
pnpm test:integration      # only test/integration (mocked LLM)
pnpm test:coverage         # with v8 coverage (runtime enforces 85% lines/stmts/funcs, 75% branches)
pnpm coverage:merged       # merge per-package coverage into .coverage-merged/

# scope to one package:
pnpm --filter @qaira/runtime test
pnpm --filter @qaira/runtime test:unit

# run a single test file or test name (from inside the package dir; package scripts
# pass --configLoader runner, so do the same when invoking vitest directly):
cd packages/runtime && pnpm vitest run --configLoader runner test/unit/audit/hash-chain.test.ts
cd packages/runtime && pnpm vitest run --configLoader runner -t "hash chain stays valid"
```

Tests use a mocked LLM client by default. Real-LLM suites run nightly and need `ANTHROPIC_API_KEY`.
Test files live under `test/unit`, `test/integration`, `test/functional`, `test/e2e`, named
`*.test.ts(x)` / `*.integration.test.ts` / `*.functional.test.ts` / `*.e2e.test.ts`. Coverage
minima (lines/stmts/funcs): shared 90%, runtime 85%, cli 80%, skills 70%; branch thresholds are
in each package's `vitest.config.ts`.

**Extra CI checks** (`.github/workflows/ci.yml` runs these after build, besides typecheck/lint/test):

```bash
pnpm schemas:check         # config JSON schemas in docs/ match code; pnpm schemas:write regenerates
pnpm check:readme-version  # README version matches packages
pnpm perf:baseline         # perf budgets vs. committed baseline (root test/perf)
pnpm smoke:package         # install the packed tarball and smoke it
```

The husky pre-commit hook runs `lint-staged` (eslint --fix + prettier) and `pnpm -r run test:unit`.

**End-to-end / self-test** (root `scripts/`):

```bash
pnpm self-test             # fast smoke test of the built CLI
pnpm e2e                   # full e2e against examples/ (add --live for real LLM)
```

**Run the CLI locally** after building:

```bash
node packages/cli/dist/index.js test "log in with valid creds"
# or link it: pnpm --filter qaira link --global  → then `qaira ...`
```

**Release:** `pnpm release:dry` previews; `pnpm release:patch|minor|prerelease` execute via `scripts/release.mjs`.

---

## Code map (where things live)

The locked layout above stops at the package level. Concretely:

- **`packages/cli/src/commands/`** — one file per CLI command: `test`, `run`, `fix`, `explore`, `snapshot`, `snapshot-review`, `review`, `history`, `init`, `config`, `doctor`, `mcp`, `a11y`, `xray`, `evidence` (plus helpers such as `run-summary.ts`). Commander wires these in `cli/src/index.ts`. Ink UI components live in `cli/src/ui/`; user-facing exit codes in `cli/src/exit-codes.ts`. The agent's front ends (session setup, workflow tools, headless `-p`, the interactive session) live in `cli/src/agent/`; the loop, tools and permissions in `runtime/src/agent/`.
- **`packages/runtime/src/orchestrator/`** — the heart. `state-machine.ts` + `state-handlers/` drive a workflow through its phases; `orchestrator.ts` chains skills. This is where workflow resumption and phase transitions live (a risk hotspot).
- **`packages/runtime/src/`** subsystems, each a directory: `audit` (hash chain), `storage` (`node:sqlite` via `sqlite.ts` adapter + `migrations/`), `llm` (Anthropic client + cost tracking), `cost`, `mcp` (uniform `McpClient`, `allowedTools` enforcement), `gates`, `healing` (locator self-heal), `visual` (pixelmatch diff + capture scripts), `execution` (Playwright run), `defects`, `memory`, `openapi`, `config`, `a11y` (axe), `xray` (v0.4), `evidence` (bundles), `validation` (generated-test validator), `generation`, `review`, `side-effects`, `agent` (agent loop, tools, permissions). `test-helpers/` is a published subpath export (`@qaira/runtime/test-helpers`).
- **`packages/skills/src/`** — one directory per skill family: `requirements`, `design`, `writing`, `execution`, `visual`, `explore`, `audit` (`audit.a11y`). Prompts fence app/page content with `untrusted()` / `withUntrustedRule` (defined in `@qaira/shared`, re-exported from `skills/src/untrusted.ts`, so runtime agent tools can use it too). Each holds the system/user prompts, Zod input/output schemas, `allowedTools`, model tier, and confidence fn. Skills are data, not classes (see Anti-patterns).
- **`packages/shared/src/`** — `errors.ts` (the `QairaError` hierarchy), `schemas/` (Zod), `utils/`. Imported by everyone as `@qaira/shared`.

When changing workflow behavior, the path is almost always: a **skill** (prompt/schema in `packages/skills`) + an **orchestrator state handler** (`runtime/src/orchestrator/state-handlers`) + a **command** entry point (`cli/src/commands`).

---

## Core concepts (must internalize)

### Workflow

A workflow is one user-invoked command (`qaira test "..."`, `qaira fix`, etc.). It has:

- a unique ULID
- a state machine that progresses through phases
- an audit log of every meaningful event
- artifacts produced (DesignSpec.json, test code files, etc.)
- a cost record (tokens, USD)
- a status (running/blocked/succeeded/failed/cancelled)

### Skill

A skill is a unit of agent capability. Each skill:

- has a unique id (e.g., `design.web`)
- has a Zod input schema and output schema
- declares which MCP tools it may invoke (`allowedTools`)
- has a system prompt and user prompt template
- has a model tier (1/2/3 — but in v0.1 everyone is Sonnet)
- has a confidence function that rates its own output

A skill is NOT autonomous. It runs once per invocation and returns. The orchestrator chains skills.

### Agent session (Qaira 0.2)

An agent session is a model in a loop that calls tools, reads their results and decides the next
step until the task is done. It is autonomous **within its permission mode**: every tool has a
permission class (read, observe, write, execute, external), and LITE/FULL/TRUST decide which
classes run, ask, or are refused. Skills stay single-shot units; the agent reaches them through
tools. The trust layer (Playwright verdicts, the validator, audit, caps, redaction, reproduction
before filing) is enforced in tool code, never by prompt.

### Phase

The 9 phases from the framework: ORCHESTRATION, REQUIREMENTS, ARCHITECTURE, DESIGN,
WRITING, PREPARATION, EXECUTION, CICD, LEARNING, SPECIALIZED, REPORTING. v0.1 actively
uses: REQUIREMENTS, DESIGN, WRITING, EXECUTION, SPECIALIZED.

### Gate

A point where a workflow may pause for human review based on `risk × confidence × mode`.
Gates surface in CLI as interactive prompts (via Ink). The default mode is LITE. TRUST is honoured only from `--mode`, `QAIRA_CONFIG_OVERRIDES` or the organization config, never from `.qaira/config.yaml` or a profile (`refuseProjectTrust` in `cli/src/config-loader.ts`): repo-controlled files must not switch off human review.

### MCP server

External integrations (Playwright, GitHub, Jira, Slack) are MCP servers, not bundled code.
The runtime exposes a uniform `McpClient`. Skills declare `allowedTools` to constrain access.

### Audit log

Hash-chained, append-only, lives in SQLite. Every meaningful event writes one entry.
Each entry's `hash` = SHA-256 of canonicalized content + previous entry's hash.

---

## Code conventions

### TypeScript style

- **Strict mode on.** No `any` except in adapters wrapping untyped third-party code.
- Prefer `type` aliases over `interface` for data shapes; use `interface` for class contracts.
- All exported functions have explicit return types.
- Imports: external first, then `@qaira/*` packages, then relative. Sorted alphabetically within groups.
- File naming: kebab-case for files (`hash-chain.ts`), PascalCase for React/Ink components (`GatePrompt.tsx`).
- One component or one cohesive module per file. Files over 400 lines should be split.

### Async patterns

- `async`/`await` only. No raw `.then()`. No callback-based code.
- Always handle the unhappy path. No bare `await fn()` without try/catch unless the caller is documented to handle errors.
- For long-running ops, accept an `AbortSignal` parameter so the CLI can cancel cleanly.

### Error handling

- Use a small error class hierarchy in `packages/shared/src/errors.ts`:
  - `QairaError` (base)
  - `WorkflowError`, `SkillError`, `GateError`, `McpError`, `LlmError`, `StorageError`
- Errors carry a `code` (string), `cause` (Error or unknown), and optionally `workflowId` and `skillId`.
- The CLI top-level catches `QairaError`, prints a user-friendly message + exit code. Anything else bubbles as a stack trace (a bug we should fix).

### Logging

- `pino` logger with structured fields (workflowId, skillId, event)
- Log levels: trace, debug, info, warn, error, fatal
- User-facing output goes to stdout (or Ink rendering); logs go to stderr
- `--verbose` raises log level to debug; `--debug` to trace
- Never `console.log` in production code paths (CI lint rule)

### Testing

- Every public function in `runtime/` and `shared/` has a unit test
- Skills have golden tests (recorded I/O) plus schema validation tests
- Integration tests use a mocked LLM client by default; real LLM tests live in a separate suite that runs nightly

### Formatting & lint

- Prettier + ESLint enforce formatting (2-space, single quotes, semicolons, trailing commas, 100 cols) — run `pnpm lint:fix` / `pnpm format` rather than hand-formatting.
- Prefix intentionally unused variables/params with `_`.

### Commits & PRs

- Conventional-style subjects, imperative and concise: `feat(write.web): ...`, `fix(runner): ...`, `docs: ...`.
- PR descriptions cover what, why, implementation, verification, risk, and docs impact; link issues and include screenshots for UI changes. Run `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test` before review.
- Vulnerabilities are reported privately per `SECURITY.md`.

### Comments

- Comment **why**, not **what**. The code shows what; comments explain non-obvious decisions.
- Public exports (functions, types) get JSDoc with at least a description and `@param`/`@returns` for non-trivial signatures.
- Reference relevant doc sections inline when relevant: `// See architecture.md §6.2 (skill execution flow)`

---

## Hard rules (do not violate)

1. **No skill writes test code without a DesignSpec.** The Design→Writing separation is sacred. If you see code skipping design, it's a bug.

2. **Audit log is append-only.** Never UPDATE or DELETE rows in `audit_log`. The runtime must enforce this with constraints + a wrapper API.

3. **Never store API keys in plaintext config.** Use env vars (`ANTHROPIC_API_KEY`). OS keychain storage (`keytar`) is not implemented; adding it is a new dependency. Child processes that run tests get the environment minus Qaira's own credentials (`capturedChildEnv` in `runtime/src/internal/child-env.ts`) — route every Playwright/capture spawn through it.

4. **Never auto-execute generated code without explicit user invocation.** `qaira test` produces test files; `qaira run` (or `test --run`) executes them. An agent session may run tests only with _execute_ permission: asked in LITE and FULL, granted by `--allow execute` in headless mode, or by TRUST.

5. **No outbound network from skills except: the configured LLM provider (Anthropic or OpenAI) + configured MCP servers.** No analytics or telemetry phoning home. Qaira currently has no telemetry command.

6. **Generated test files include a header comment** identifying them as Qaira-generated, with workflow ID and timestamp. Format:

   ```typescript
   // Generated by Qaira v<installed-version> (workflow: <ulid>)
   // Generated at: <iso-8601>
   // DesignSpec: .qaira/specs/<workflow-id>/DesignSpec.json
   // Edit freely — Qaira will preserve manual changes when re-generating.
   ```

7. **Cost tracking on every LLM call.** No skill may bypass the audit log's `model_call_json` field.

8. **MCP tool calls must respect `allowedTools`.** The runtime enforces; tests verify. `allowedTools` is required on every `callTool` and must come from a skill's declaration or the user's per-server allowlist (`qaira mcp add --allow-tool`), never from the model's request.

9. **No silent failures.** Every error must either be recovered explicitly or surfaced to the user with a workflow ID for debugging.

10. **Never modify user files outside the project's test directory and `.qaira/` without explicit user action.** No surprise file edits.

---

## Risk hotspots (test these heavily)

- **Hash chain logic** — bug here breaks audit integrity for everyone
- **Skill output validation** — bad LLM output should fail loudly, not silently
- **Locator healing** — fixing the wrong locator is worse than not fixing
- **Visual diff classification** — false positives on intentional changes erodes trust
- **Workflow resumption** — half-completed workflows must resume cleanly
- **Cost capping** — runaway loop in a skill should be detected and aborted

---

## Domain oracles (what "correct" means)

- **Successful test generation:** Playwright spec compiles, runs without syntax errors, has at least one assertion, references locators that exist on the target page
- **Locator strategy:** `write.web` follows `testing.locatorPreference` (default `data-testid > role > text`) and falls back when the preferred type isn't on the page — so a site with no test-ids gets role/text locators, not broken `getByTestId` calls. The default test-id attribute is `data-testid`; apps using another (e.g. `data-test`) set `testing.testIdAttribute`, and the generated spec emits `test.use({ testIdAttribute })` so `getByTestId` resolves regardless of the user's `playwright.config`. Qaira never writes the user's `playwright.config` (hard rule #10). **v0.5 DOM grounding (`testing.groundLocators`, default on):** before writing, `qaira test` captures the live page at `app.baseUrl` (reusing the heal path's `capturePageSnapshot`) and feeds the real DOM + accessibility tree to `write.web`, then verifies each generated locator resolves to exactly one element (`verifyLocatorsAgainstSnapshot` in `@qaira/shared`); zero/many matches dent `write.web` confidence and surface inline. Best-effort: capture failure falls back to ungrounded generation (`--no-ground` opts out). The verification helper lives in `@qaira/shared` because `runtime` must not depend on `@qaira/skills`.
- **Successful design:** DesignSpec passes schema validation, has ≥1 scenario per requirement, includes negative paths, includes oracles
- **Successful self-heal:** Modified test passes when re-run, audit log shows old + new locator + reasoning, confidence > threshold for auto-apply
- **Successful visual diff classification:** Diffs labeled as intentional/unintentional with reasoning, user agreement rate > 80% on review
- **Successful audit:** `qaira history --verify` returns "chain valid", every workflow event traceable

---

## Performance budgets (CI-enforced)

- CLI cold start: < 200ms (Qaira-attributable, measured by `pnpm perf:baseline`)
- `qaira test "<simple feature>"` end-to-end (excluding test execution): < 60s
- Per-workflow LLM cost cap: **`min(20 calls, $1.00 USD)` whichever hits first** (configurable via `llm.maxLlmCallsPerWorkflow` and `llm.costAlertThresholdUsdCents`). Soft target ≤ 5 calls; hard cap aborts the workflow with `qaira.test.cost_cap_exceeded`. (Raised from 15/$0.50 in v0.4 after real-app e2e showed generation from a real OpenAPI spec / complex site legitimately costs ~$0.70.)
- Per-agent-session cap: **$3.00 and 150 model calls per session, 40 model calls per user message** (configurable via `agent.maxCostUsdCents`, `agent.maxCallsPerSession`, `agent.maxStepsPerTurn`), enforced before every model call.
- SQLite audit append: < 5ms p99
- Memory peak during workflow: < 500MB

If any of these are exceeded, that's a regression — fix or document why before merging.

---

## Anti-patterns (don't do these)

- Don't reach for LangChain or other agent frameworks. The runtime is small enough to own.
- Don't add custom prompt-templating libraries. Template literals are fine.
- Don't introduce class hierarchies for what could be plain functions + Zod schemas.
- Don't break the local-first principle. Cloud sync is opt-in, never required.
- Don't add inheritance-based skill systems. Skills are composed by data, not by `extends`.
- Don't use OOP for OOP's sake. Functional core, imperative shell.

---

## When stuck

Ask the user before:

- Adding any new dependency
- Changing the stack
- Modifying the skills set (v0.1 fixed 12; `audit.a11y` was added post-MVP
  as the 13th with explicit approval — any further additions need the same)
- Adding a new command (v0.1 fixed 11; `qaira a11y` was added post-MVP
  as the 12th, and `qaira xray` (v0.4) as the 13th — both with explicit approval;
  Qaira 0.2 adds the default interactive session (`qaira` with no command) and the
  `-p/--print` headless mode, approved with the agent design; any further additions need the same)
- Adding a new classifier category (the v0.4 `backend_divergence` category was
  added with explicit approval; any further additions need the same)

Don't ask before:

- Refactoring within a file or package
- Adding tests
- Improving error messages
- Fixing bugs
- Improving docs

---

## Decision precedence (tie-breaker)

When docs disagree, follow this order (higher overrides lower):

1. CLAUDE.md (engineering rules and repository constraints)
2. ARCHITECTURE.md (technical overview)
3. The user-facing docs in `docs/`

If something is unspecified everywhere, pick the simplest implementation and document the choice in a comment.
