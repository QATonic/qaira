# Architecture (overview)

A one-page map of how Qaira fits together.

## Mental model

Qaira is **Claude Code, but for QA**. A user runs one command
(`qaira test "…"`, `qaira run`, `qaira fix`, …); an **orchestrator** drives a
hand-rolled state machine through phases, calling small **skills** along the way,
pausing at **gates** when risk × confidence warrants human review, and recording
every decision in a hash-chained **audit log**.

```
CLI command ─▶ Orchestrator (FSM) ─▶ Skills (1 LLM call each) ─▶ artifacts
                    │                        │
                  Gates                  LlmClient ─▶ Anthropic | OpenAI
                    │                        │
                Audit log (node:sqlite, hash-chained, append-only)
```

## Packages (pnpm monorepo)

| Package            | Role                                                                                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/cli`     | The `qaira` binary. One file per command (`test`, `run`, `fix`, `explore`, `a11y`, `snapshot`, `review`, `history`, `init`, `config`, `doctor`, `mcp`). Ink for interactive screens. Published to npm; bundles the others.                                          |
| `packages/runtime` | The engine: `orchestrator` (FSM + state handlers), `skills` (runner), `audit` (hash chain), `storage` (`node:sqlite` adapter + migrations), `llm` (provider factory + Anthropic/OpenAI clients + cost), `gates`, `healing`, `visual`, `execution`, `mcp`, `memory`. |
| `packages/skills`  | The 13 skills as **data** (system/user prompts, Zod I/O schemas, `allowedTools`, model tier, confidence fn) — not classes. Families: requirements, design, writing, execution, visual, explore, audit.                                                              |
| `packages/shared`  | Error hierarchy, Zod schemas, utilities. Imported by everyone.                                                                                                                                                                                                      |

## Key design choices

- **Skills are data, not classes.** Each is one Zod-validated LLM call; the
  orchestrator composes them. No agent framework, no LangChain.
- **Provider-blind.** Skills depend on the `LlmClientLike` interface; a
  `createLlmClient` factory picks Anthropic (default) or OpenAI from
  `llm.provider`. Structured output uses each provider's guaranteed-schema mode.
- **Local-first, no native deps.** Storage is Node's built-in `node:sqlite`
  (Node 22+) behind a thin adapter — nothing compiles at install time.
- **Tamper-evident.** Every meaningful event is a hash-chained, append-only row;
  `qaira history --verify` detects tampering, including tail-truncation.
- **Gates.** `risk × confidence × mode` decides when to pause for a human.
  Modes: LITE (default), FULL, TRUST.
- **Cost-capped.** Per-workflow `min(20 calls, $1.00)`, enforced from the audit
  log; a runaway skill aborts.

## Where things live

Changing a workflow's behavior almost always touches three layers:

1. a **skill** — prompt/schema in `packages/skills/src/<family>/`
2. an **orchestrator state handler** — `packages/runtime/src/orchestrator/state-handlers/`
3. a **command** — `packages/cli/src/commands/`

See [`CLAUDE.md`](CLAUDE.md) for the code map, conventions, and hard rules.
