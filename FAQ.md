# FAQ

Common questions about Qaira. The user-facing docs in `docs/` are
the canonical reference; this is the conversational index.

---

## What is Qaira, in one sentence?

An open-source AI QA engineer that lives in your terminal — designs,
writes, runs, heals, and explores tests for web UI and APIs, with a
hash-chained audit log of every decision.

## How is this different from mabl or Functionize?

Those are paid, closed-source platforms with hosted dashboards and team
features. Qaira is a local-first MIT CLI for developers and small teams
who already work in the terminal, and its tests are Playwright files in
your repo. The comparison table in the README has the detail.

## How is this different from a coding agent with Playwright?

A general coding agent can write, run and fix Playwright tests. Qaira adds
the parts you would otherwise manage yourself: a structured design before
any test is written, review gates by risk, checks on generated code and
locator fixes, a cost cap, and a tamper-evident audit log.

## Does Qaira replace Playwright?

No. Playwright is the test runtime; Qaira is the AI layer above it.
The generated tests are real Playwright code that you can run, edit,
commit, and debug like any test you'd write by hand.

## What does it cost?

The CLI is free (MIT). LLM calls go through your configured provider
account. The hard cap is `min(20 calls, $1.00)` per workflow; configurable via
`qaira config set llm.maxLlmCallsPerWorkflow`.

## What models does it use?

Qaira supports Anthropic and OpenAI through `llm.provider`. The current runtime uses
the configured model; dynamic tier routing is planned for a later phase.

## Which providers are supported?

Anthropic is the default and OpenAI is supported. Export the matching API key and set
`llm.provider` in Qaira configuration.

## Will my code be sent to Anthropic?

Only the parts the LLM needs to do its job — the feature
description, the relevant DOM slice, the failed test snippet. Qaira
constructs the prompts; you can see them in the audit log. There is
**no usage telemetry** and no telemetry command.

## What runs in the cloud?

Nothing required by Qaira itself. The SQLite DB, audit history, generated
generated tests, the screenshots) lives on your filesystem. The only
network calls are (a) Anthropic API and (b) MCP servers you've
configured. There is no cloud sync.

## How does the audit log work?

Every meaningful event (skill invocation, gate decision, generated
artifact, LLM call with cost) is appended as a JSON row in SQLite.
Each row's `hash = SHA-256(canonicalized row + previous row's hash)`.
`qaira history --verify` walks the chain and reports the first
tampered entry. SQLite triggers physically reject UPDATE/DELETE on
the audit table, so tampering requires file-level access plus
either dropping the triggers or forging hashes — both of which
`--verify` catches.

## What's a "gate"?

A pause point where a workflow may stop for human review based on
`risk × confidence × mode`. Default LITE mode pauses for HIGH or
CRITICAL risk; FULL pauses from MEDIUM risk up and notifies you about
LOW; TRUST pauses only for CRITICAL risk. `qaira review` is the TUI for
walking pending gates.

## Can I add my own skill?

Not yet. The skill registry is intentionally fixed (13 skills today); a plugin
interface is on the roadmap, not in a release.

## Can I add my own MCP server?

Yes. Use `qaira mcp add my-server <command>` for a stdio subprocess. HTTP and
SSE are not supported. See `docs/mcp-servers.md`. The `allowedTools`
allow-list per skill governs what your server can be called for.

## What about Windows?

Supported, but the smallest target — cross-OS test matrix runs on
ubuntu/windows/macos but most of our beta users are on macOS or
Linux. If you hit Windows-specific friction, please file a report
rather than working around it.

## What about CI?

`qaira run` works in CI as long as Playwright works. `qaira test` needs a
provider key (`ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` with `llm.provider: openai`) and pauses
at review gates — pass `--yes` to approve them for that run, as in
[getting started](docs/getting-started.md#going-non-interactive-ci). The agent runs headless
with `qaira -p "<task>" --allow execute`.

## How do I file a bug?

[Bug template](https://github.com/qatonic/qaira/issues/new?template=bug.yml).
Include the workflow ID + `qaira doctor` output and you'll get a
fast response.

## How do I file a "this is annoying" report?

[Friction template](https://github.com/qatonic/qaira/issues/new?template=friction.yml).
These are the most valuable feedback during beta.

## What comes next?

Released and unreleased changes are in the [changelog](CHANGELOG.md). To suggest something,
open a [feature request](https://github.com/qatonic/qaira/issues/new?template=feature.yml).

## Who built this?

QATONIC — a small team building developer tooling.

## Is there a Discord?

Not yet. Use [GitHub Discussions](https://github.com/qatonic/qaira/discussions) for questions
and ideas, and issues for bugs.
