# Changelog

All notable changes to `qaira` will be documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
the project follows [Semantic Versioning](https://semver.org/).

Pre-1.0 releases use the `0.x.y` series and may break compatibility
between minor versions; see the
[compatibility policy](docs/compatibility.md).

Qaira continues the project formerly named QAIOS. Its release history up to QAIOS 0.6.1 is
kept, unchanged, in [docs/history/qaios-changelog.md](docs/history/qaios-changelog.md).

## [0.3.2] — 2026-12-28

### Security

- **zod is updated to version 4**, which fixes the one advisory 0.3.1 still had
  (GHSA-mrhx-c7xc-m3w5): installing Qaira no longer reports known vulnerabilities. The `openai`
  SDK moves to version 6, the first major version that works with zod 4.

### Changed

- Messages for an invalid configuration value are worded a little differently, because they come
  from zod. Every default stays the same, and so does what is accepted, except whole
  numbers too large to be exact (beyond 2^53).

### Fixed

- **Running out of memory while checking generated tests no longer ends Qaira.** The compiler now
  runs in its own process instead of a thread. Before, Node could abort all of Qaira when a batch
  or a project's types exceeded the memory limit, instead of reporting
  `qaira.validation.resource_limit`.

## [0.3.1] — 2026-12-28

### Security

- **Dependencies with known vulnerabilities updated.** `@modelcontextprotocol/sdk` is now at least
  1.32.3 and `es-toolkit` at least 1.53.1, and the lockfile moves their affected dependencies
  (among them `cross-spawn`, which starts MCP servers) to patched releases. One advisory remains:
  zod 3 (GHSA-mrhx-c7xc-m3w5) is fixed only in zod 4, a separate migration.
- **Vulnerabilities are reported on GitHub.** Use the repository's private vulnerability report; the
  `security@qaira.dev` address is no longer used.
- **npm releases carry provenance.** The release workflow publishes with npm trusted publishing, so
  no npm token is stored and npm shows which commit and workflow built the package.

### Changed

- **The source is public** at [github.com/qatonic/qaira](https://github.com/qatonic/qaira).

### Documentation

- **TRUST mode is described as it behaves.** The READMEs and FAQ said it approves only up to MEDIUM
  risk above 0.85 confidence. It passes designs and generated tests at HIGH risk too, whatever the
  confidence, and always stops only for CRITICAL. The behaviour has not changed. The npm README also
  no longer suggests `qaira config set mode TRUST`, which Qaira refuses.
- **The comparison with other tools is up to date**, including what they offer and Qaira does not.

## [0.3.0] — 2026-12-06

### Changed

- **Failing tests exit 7, not 1.** `qaira run` and `qaira test --run` with a failed test,
  `qaira snapshot check` with a regression and `qaira a11y` with a violation now exit `7`
  (`TESTS_FAILED`). Exit `1` now means only a user error (bad input, missing config, a rejected
  gate), so CI can tell a red suite from a broken setup. In `--json`/`--jsonl` the error category
  is `test_failure` and the protocol version is `1.1.0`. **Breaking:** a script that treats exit
  `1` as "tests failed" must check for `7`; one that fails on any non-zero exit needs no change.

### Fixed

- **`qaira -p` exits 2 when work is left for review.** A headless task whose `generate_tests`
  stopped at a review gate (LITE reviews HIGH and CRITICAL risk designs) or whose `heal_test`
  queued a fix exited 0 once the model finished its answer, so CI read unwritten tests as
  success. It now exits 2 with `qaira.agent.review_pending` and lists the waiting workflows
  (`pausedForReview` in `--json`). See "Review gates in CI" in `docs/commands.md`.
- **API tests are no longer designed for errors the spec does not document.** `--scope minimal`
  asked for one invalid request → 4xx per endpoint, even when the OpenAPI operation documents
  only a 200, so the writer could only mark that test BLOCKED. Negative scenarios now target
  a documented 4xx (with or without a response body) or the 401 of an endpoint that requires
  auth; otherwise the endpoint gets its happy path only.
- **API tests no longer depend on data the API cannot create.** Designs asked for states such as
  "a cart with items" when no listed endpoint creates them, so the writer had to block the test
  for missing fixtures. A scenario now requires state only when an endpoint in the spec sets it
  up; otherwise it tests the data the API already has, with an oracle that holds for any
  response of the documented shape.

## [0.2.0] — 2026-12-02

### Added

- **The agent session.** `qaira` with no command opens an interactive session in the terminal:
  ask for QA work in plain words, watch the answer stream in with a line per tool call, and
  answer permission prompts (allow once, allow for the session, deny, show details). `/cost`,
  `/mode`, `/history`, `/clear` and `/exit` work inside it; Ctrl+C stops the current step.
  Outside a terminal, bare `qaira` still prints help.
- **More agent tools.** `check_visual` (visual baselines), `explore_page` (charter and
  unverified hypotheses), `read_audit`, `file_defect` (to the configured tracker, backed by a
  failed Playwright result that has not passed since, and failed twice in a row for GitHub or
  Jira) and `list_mcp_tools` / `call_mcp_tool` for configured MCP servers. Every external call
  is asked about in every mode.
- **Agent security review.** Fixes from an independent review before release: test patterns
  that look like Playwright options are refused, Windows path aliases (short names, data
  streams, letter case) no longer pass the secret-file checks, pages that redirect off the app
  are not returned, session grants are narrower and never cover external actions, secrets in
  JSON are redacted, and terminal control sequences are stripped. See the design doc §8.1.
- **Agent benchmark.** `pnpm bench` gains six agent scenarios on acme-shop (write, investigate,
  heal, accessibility, prompt injection, budget), gated in replay and reported live.
- **Saved sessions.** Every agent session keeps a redacted transcript in `.qaira/sessions/`.
  `qaira --continue` picks up the most recent one and `qaira --resume <session>` a particular
  one, interactively or with `-p`.
- **The agent (headless).** `qaira -p "<task>"` runs Qaira's agent on one task: the model calls
  tools (read the project, files and run history; capture pages; send API requests; scan
  accessibility; run, generate and heal tests through Qaira's own commands), reads their results
  and decides the next step until the task is done, on Anthropic or OpenAI. Permission modes
  decide which tool classes run without asking (`--allow` adds classes for a headless session),
  hard limits keep it inside the project and the app, every model and tool call is audited, and
  a session budget (`agent.*`, default $3) covers everything it starts. Only the final answer
  goes to stdout; `--json` / `--jsonl` use the versioned protocol.

### Security

- **Generated tests no longer see Qaira's credentials.** Playwright, page capture, screenshots and
  axe now run without the provider keys, Qaira's audit and signing keys, and GitHub/Jira/npm
  tokens (plus a key renamed with `llm.apiKeyEnv`). Other variables still pass through, so your
  own tests keep the values they need.
- **Generated code may not reach the network outside Playwright.** Validation refuses `fetch`,
  sockets, `eval`/`Function`, `globalThis`, `process` beyond reading one named variable, and
  navigation, requests or `baseURL` to an absolute URL (`qaira.validation.unsafe_api`). It is a
  syntax check, not a sandbox; the README says so.
- **The agent calls only the MCP tools you allow.** `call_mcp_tool` built its allowlist from the
  model's own request, so any tool on any configured server could be called. Each server now
  has an allowlist (`qaira mcp add ... --allow-tool <tool>`, migration 0005), empty by default,
  and every MCP call must pass one. Re-register existing servers with `--replace` to allow tools.
- **Defects are redacted before they are filed.** The body `qaira run` sent to GitHub or Jira
  was model output written from failure text and was not redacted (the agent's path was).
  Tokens in URLs, `Authorization` headers and secret-looking values are now replaced with
  `<redacted>` in every filed title and body, and in the audit log.
- **The project database stays out of git.** `.qaira/workflows.db` holds each machine's audit
  history and its MCP server commands, so a committed copy let a cloned repository supply a
  command Qaira would launch. `qaira init` now gitignores it, and `qaira doctor` warns when an
  older project still tracks it. Visual baselines stay shared: capture and approval keep
  `.qaira/baselines/manifest.json` in step, and `qaira snapshot check` restores any missing
  baseline from it as one audited import.
- **TRUST cannot come from project config.** `mode: TRUST` in `.qaira/config.yaml` or a profile
  file is ignored with a warning, and `qaira init --mode TRUST` / `qaira config set mode TRUST`
  are refused: a cloned repository could otherwise make Qaira run and apply changes without
  asking. Use `--mode TRUST`, `QAIRA_CONFIG_OVERRIDES` or your organization config.

### Fixed

- **The agent works on OpenAI.** OpenAI refused every agent request ("object schema must define
  properties"), because strict function calling cannot express a free-form map such as the
  `http_get` headers or `call_mcp_tool` arguments. Such tools are now sent non-strict; their Zod
  schema still validates the arguments before the tool runs. Found by the live benchmark.
- **Audit log stays valid under concurrent writers.** Two Qaira processes writing at once (a run
  beside an agent session) lost appends to "database is locked" and forked the hash chain, so
  `qaira history --verify` reported tampering on an honest database. Writers now wait for the
  lock and chain off the head inside one transaction.
- **Healing recovery and rollback re-check the locator-only guard.** Resuming an interrupted heal
  and rolling one back write the patch saved in `.qaira/`; both now refuse it unless it is still
  a locator-for-locator swap, so a journal edited on disk cannot publish other code into a test.

## [0.1.0] — 2026-10-25

The first release under the new name. It has everything in QAIOS 0.6.1, renamed.

### Changed

- The product is now **Qaira**: the npm package and the command are both `qaira`
  (`npm i -g qaira`). Everything that carried the old name moved with it: the project folder is
  `.qaira/`, project memory is `QAIRA.md`, environment variables start with `QAIRA_`, error
  codes start with `qaira.`, the audit key lives at `~/.config/qaira/audit.key`, generated
  tests carry a "Generated by Qaira" header, and audit anchors, evidence bundles, idempotency
  keys and defect markers use `qaira` identifiers.
- This is a clean break: Qaira does not read `.qaios/` projects, `QAIOS_*` variables or data
  recorded by QAIOS. Run `qaira init` in a project to start fresh.
