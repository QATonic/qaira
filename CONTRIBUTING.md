# Contributing to Qaira

Thanks for considering it. Qaira is a pre-1.0 project maintained by
a tiny team — the bar for accepting outside contributions is "we can
review it without becoming the bottleneck." The notes below are
designed to keep PRs landing fast.

## Before you write code

For anything bigger than a typo or a one-line bug fix, **open an
issue or discussion first**. It's much faster than building something
we can't accept because of scope or a hard rule. The issue templates
under `.github/ISSUE_TEMPLATE/` cover bugs, features, and friction;
pick the one that fits.

If you're filing a bug, run `qaira doctor` and include the output —
that alone resolves about half of "it's broken on my machine" reports.

## Stack + setup

- Node 22 LTS or higher
- pnpm 10.x (`npm i -g pnpm`)
- An `ANTHROPIC_API_KEY` in your env if you want to run live-LLM
  tests; everything else (typecheck, lint, unit tests, build) runs
  offline.

```bash
git clone https://github.com/qatonic/qaira && cd qaira
pnpm install
pnpm build
pnpm test
```

`pnpm self-test` boots the bundled sample app and exercises every
CLI surface offline — a good smoke check after any cross-cutting
change.

## Repo layout

```
packages/
├── cli/         # the qaira binary (the only published package)
├── runtime/     # orchestrator, audit, gates, skills runner, MCP, storage
├── skills/      # the 12-skill registry: prompts + schemas + confidence fns
└── shared/      # types, Zod schemas, error classes, ULID/canonicalize/hash

docs/
└── *.md         # user-facing

examples/        # sample-web-app + sample-openapi-spec
scripts/         # release, self-test
.github/         # CI, issue + PR templates
```

`CLAUDE.md` at the root is the project context file — read it first
if you're using AI agents to contribute. Decision precedence (which
doc wins when they disagree) is in `CLAUDE.md` near the bottom.

## Hard rules

These are non-negotiable; PRs that violate them will be sent back
even if the code is otherwise good. They're spelled out fully in
`CLAUDE.md` "Hard rules" section. The short list:

1. No skill writes test code without a DesignSpec.
2. The audit log is append-only.
3. No API keys in plaintext config, ever.
4. No auto-execution of generated code.
5. No outbound network from skills except configured LLM providers and MCP servers.
6. Generated test files include the Qaira-generated header.
7. Every LLM call is audit-logged with cost.
8. MCP tool calls respect `allowedTools`.
9. No silent failures.
10. No surprise file modifications outside the project's test dir
    and `.qaira/`.

## Coding conventions

The full set is in `CLAUDE.md`. Highlights:

- TypeScript strict mode. No `any` outside adapters wrapping
  untyped third-party code.
- ESM only. `async`/`await`, no raw `.then()`, no callbacks.
- Errors: extend `QairaError` from `@qaira/shared`; carry a `code`
  string. The CLI top-level renders these via `formatQairaError`.
- Logging: structured `pino`, never `console.log` in production
  paths (CI lint rule).
- File naming: kebab-case for modules, PascalCase for Ink/React
  components. Files over ~400 lines should be split.

## Tests

- Every public function in `runtime/` and `shared/` has a unit test.
- Skills have golden tests + schema-validation tests.
- Coverage thresholds are enforced (each package's
  `vitest.config.ts`): shared ≥90%, runtime ≥85%, skills ≥70%, cli ≥80%.
- Integration tests use a mocked LLM client. Live-LLM tests live in
  the nightly suite — `scripts/self-test.mjs --live` is the trigger.

For a bug fix: write the failing test first, then fix. The diff
should make the failure → fix obvious.

## Pull requests

The PR template covers what we look for. Two-pass review:

1. **Architectural pass** — does this respect CLAUDE.md hard rules,
   decision precedence, and the project's scope?
2. **Implementation pass** — only after architectural-pass approval.

Required to merge:

- `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` all green.
- New behavior covered by a test (or explicit justification why not).
- Docs updated alongside any user-facing change.

Smaller PRs land faster. Splitting a feature into "scaffolding +
behavior" PRs is welcome.

## Commit messages

We don't enforce conventional commits, but legible one-line subjects
help. The project pattern is `<type>(<area>): <what>`, for example
`fix(runner): ...`. Wrap subject at ~70 chars.

## What we won't accept

- New top-level dependencies without prior discussion. Every dep is
  maintenance.
- Stack changes (LangChain, Yarn, Bun, anything else listed in the
  CLAUDE.md anti-patterns section).
- New skills or commands without prior agreement in an issue.
- "Cleanup" PRs that touch many files for stylistic reasons.

## Code of Conduct

By participating you agree to abide by our [Code of Conduct](CODE_OF_CONDUCT.md).
TL;DR: be kind, focus on the code not the person.

## Security

For vulnerabilities, see [SECURITY.md](SECURITY.md). **Don't file
public GitHub issues for security bugs** — use a
[private report](https://github.com/qatonic/qaira/security/advisories/new).
