# Generated-test validation engine (v0.6 increment)

Status: enforced since v0.6.0 for web/API generation, generation-workflow execution/resume,
standalone run-only execution/resume, and healing publication. The compiler runs in a worker
thread under memory and time limits. Broader recovery acceptance remains open.

## Contract

`validateGeneratedTests({ cwd, testDir, files, signal? })` validates a proposed batch in memory.
Each file has `path`, `contents`, and `kind` (`spec`, `page_object`, `fixture`, or `helper`).
The result contains a versioned `playwright-strict-v1` profile, `passed`/`failed` status,
compiler version/performed flag, and error/warning diagnostics with one-based source locations.
Errors fail the report; warnings remain advisory. Cancellation throws
`qaira.validation.cancelled`. Callers must inspect the report before using the files.

## Supported profile

- Strict TypeScript semantic and syntax checks, ES2022/ESNext with bundler resolution and
  `noEmit`. This is not just transpilation or a Playwright discovery run.
- Consumer-installed `@playwright/test` declarations, resolved using TypeScript's normal
  ancestor package lookup. No synthetic production types, downloads, or dependency installs.
- Project-relative `.ts` source batches beneath a portable `testDir`, at least one spec,
  up to 100 files / 2 MiB combined. Duplicate/case-colliding names, traversal, Windows device
  paths, symlink destinations, and declaration files are rejected.
- Imports are limited to `@playwright/test`, other files in the batch, the project's
  fixtures module (`testing.fixtures`, when set) and its helper modules (`testing.helpers`:
  existing page objects, data builders, API clients). Relative `.js` specifiers can resolve virtual
  `.ts` helpers, including directories not yet on disk. `test`/`expect` imported from the
  fixtures module count as Playwright's for registration and assertion checks. The module
  must be an existing project `.ts` file (no symlinks); it is type-checked with the batch, but
  only diagnostics located in generated files are reported, so a project module written for
  looser compiler settings does not block generation. Helper modules follow the same rules.
  `qaira test` reads their runtime exports from the types (classes with their constructor
  and public members, functions with signatures, constants with types; bounded) and shows
  them to `write.web`; healing validation uses the same scope, so a healed test that imports
  the fixtures or a helper is compiled and compared rather than refused at the import check.
- Import aliases from the project's tsconfig (`baseUrl`, `paths`; the `tsconfig.json` in
  `testDir`, else the root one, following `extends`) resolve. An alias must still land on a
  batch file or a configured project module, never a package. No other tsconfig option is
  used: the profile stays strict whatever the project's settings.
- Named `test`/`expect` imports and aliases, inline callbacks and literal test titles.
  Assertion recognition includes `.not`, `.resolves`, `expect.soft` and `expect.poll`.

Neither generated files nor project config/plugins/dependency JavaScript are executed.
The validation API does not write files. The fixed profile ignores `playwright.config.*` and
every `tsconfig.json` option except the import aliases (read as JSON, never executed); declaration-library checking is skipped, while generated code is
checked strictly. TypeScript suppression comments and generated type overrides are rejected.

### Compiler memory policy

The host and virtual source parser use `JSDocParsingMode.ParseForTypeErrors`, matching
TypeScript's type-error-preserving command-line mode. Ordinary documentation ASTs are not
needed for validation; type-relevant comments remain parsed. Dependency parent links use the
compiler-host default; generated source retains parent links for static checks. No standard
libraries, strict compiler checks, diagnostics, or generated-code policies are disabled.
See [TypeScript's JSDoc parsing optimization](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-3#optimizations-by-skipping-jsdoc-parsing).

Regression tests compare complete compiler diagnostics against an independent full-JSDoc
parser for DOM/ES2022 types, documented generics, links, and invalid syntax. Compiler workflow
memory now has a separately versioned baseline: the maximum peak RSS from three fresh processes,
bound to source/declaration fingerprints and the `playwright-strict-v1` workload. The historical
non-compiling measurement remains preserved for provenance and is not compared to compiler RSS.
The 500 MB absolute budget and 30%/50% relative rules are unchanged.

### Resource isolation

`validateGeneratedTests` runs the compiler in a child process (the built
`dist/validation/worker.js`, its own bundle entry, so loading it never starts the CLI) with a
heap limit (`--max-old-space-size`, default 1024 MB) and a wall-clock limit (default 120 s);
callers may pass `limits`. A batch or project type graph that exceeds either fails validation
with `qaira.validation.resource_limit` and `compiler.performed: false`, which healing treats as
fail-closed; it never exhausts the CLI's memory or hangs the workflow. Cancellation kills the
process, so a long synchronous compile stops at once instead of at the next compiler checkpoint.
Only the validation options (no signal) cross to it, and its environment leaves out Qaira's own
credentials. Running from source with no built worker (unit tests), validation runs in-process.

It is a process rather than a worker thread because V8 can answer a thread's heap limit by
aborting the whole process, which would end the CLI without a report. That happened in a Windows
CI run of 0.3.1.

The memory budget covers both processes: the performance gate adds the compiler process's peak to
the CLI's. On the seeded compiler workload (Windows) the sum measured 275 MB on Node 22.24 and
339 MB on Node 26.13, inside the 500 MB budget.

## Initial static policies

Blocking checks cover missing tests/assertions, assertions that run only on some paths,
literal-constant assertions, focused/disabled tests, fixed waits, catches without a visible
rethrow, unsupported imports, compiler suppression and un-awaited promises.

`conditional_assertion` (error) is a path check over each test body: at least one assertion
must run whenever the body completes. An assertion counts when it is reached unconditionally,
in both branches of an `if`/`else` or `?:`, in a `try` or `finally` block, in a `do…while`
body, in a `for…of` over a non-empty array literal, in an `if`/loop condition, or inside a
`test.step` body (which runs inline; its assertions now also count for `missing_assertion`).
It does not count inside a one-sided `if`, other loops, `switch` cases, a `catch` clause, the
right side of `&&`/`||`/`??`, other callbacks, or after a statement that may `return`. The
check is syntactic: it does not evaluate conditions, so `if (true)` still counts as a branch.

`unawaited_promise` (error) is type-based: any expression statement whose type is thenable,
or an array/tuple of thenables (`items.map(async …)`), and which is not awaited or assigned,
is flagged. It covers page/locator actions, async matchers, `expect.poll`, `test.step`,
`.catch(…)` chains and the project's own async helpers. Returning the promise from a test
callback, storing it and awaiting it later, and `await Promise.all([...])` are accepted;
`void` is not an exemption. Comments, strings, bare `expect(...)`, shadowed imports and uncalled nested
helpers do not count as assertions. Weak truthiness/defined assertions, positional selectors,
`Math.random()` and `Date.now()` produce warnings requiring review.

`claim_unchecked` (warning) compares a test's title with what its assertions can prove. A title
claiming labels or association needs real association evidence (`getByLabel`, a `<label>` /
`[for=…]` / aria-label locator, or `toHaveAttribute`/`getAttribute` on `for`, `aria-label`,
`aria-labelledby`); `getByRole({ name })` alone does not count, because the computed name falls
back to the placeholder. A title claiming a state (redirect, URL, greeting, disabled, value,
count, …) whose assertions are all `toBeVisible`/`toBeAttached`/`toBeInViewport` is flagged too.
The check is title-keyword based and deliberately narrow; it is advisory, never blocking.

These are syntax/symbol-based policies, not control-flow proofs or a security sandbox.
Passing proves that some assertion runs on every path through a test's own body, not that
assertions inside project helpers run, that locators are unique (DOM grounding checks that
against captured pages), that errors always propagate, or that tests reproduce product
behavior. Diagnostics can contain consumer type names
or literals; treat them as project data before sharing externally.

## Workflow preparation and publication

After writing review, `ready_to_run` validates before completion or publication. The CLI
supplies `createGeneratedTestPreparer({ cwd, version })`; runtime embedding defaults to
read-only validation and refuses generated-test execution without a publishing preparer.
Preparation runs under the workflow lease. Production CLI commands do not bypass it.

The publisher adds stable workflow/version/time headers, validates those exact bytes, and
preflights the entire batch plus `.qaira/specs/<workflow>/DesignSpec.json`. Existing identical
files are reused; different files fail with `qaira.generation.file_conflict`. Complete staged
files are exclusively hard-linked into place without replacing existing entries. Filesystems
without same-volume hard-link support fail closed. Rollback removes only newly created files
with unchanged identity/content; intervening edits remain, with `publication_incomplete`.
Owned staging directories are cleaned up. This is not a multi-file atomic transaction or
isolation against hostile concurrent filesystem changes. A process crash may leave a complete
partial batch; resuming `ready_to_run` safely reuses matching files and publishes missing ones.

`test --run` publishes before entering execution, then revalidates actual on-disk files.
Running resumes check paths, provenance, size and current source, including manual/healed
edits with intact headers. Missing or invalid files fail without republishing stale output.
Completed resumes return the historical result without new writes, validation or execution.
Standalone `run` and non-terminal run-only resumes discover all Qaira-headered `.ts` files below
the configured test directory without following symlinks, then validate the complete batch before
the adapter starts. User-authored tests are ignored by this preflight. Patterns do not narrow the
batch because Playwright also accepts title patterns. Validation is not a sandbox: the explicit
execution path still loads project configuration and uses the existing runner's test discovery;
unrelated user tests are not validated by this batch check.

Append-only `generation.validated`, `generation.published`, and `generation.failed` records
retain purpose, diagnostics, content hashes and publication results. The CLI exposes validation
events and stable `qaira.generation.*` errors; review approval cannot turn a failed resumed
workflow into a successful command result. Fix failed generation inputs/dependencies and start
a new workflow; a terminal failed workflow is not retried by `--workflow`.

### Healing transaction

Standalone `qaira fix` and the workflow healing state compute the locator replacement without
writing, then validate the proposed file and only publish if the source still equals the previewed
input. Healing uses `playwright-strict-v1-differential-healing`: it rejects compiler/static-policy
findings introduced by the patch while retaining identical pre-existing findings for review. The
guard is intentionally stricter than syntax parsing but does not claim that an existing test is
otherwise clean. Missing Playwright declarations and any validation that cannot reach the compiler
fail closed because differential type safety cannot be established.

Before compilation, a locator-only AST guard proves that the old text is exactly one call node and
the replacement is one side-effect-free locator-builder chain rooted at the same page object. It
rejects actions, statement/comma injection, computed or optional access, update/spread expressions,
mixed page roots, and newly introduced `.first()`, `.last()`, or `.nth()` selection. Existing
positional locators may be replaced by deterministic locators. Assertions, imports, surrounding
control flow, and all bytes outside the selected locator remain unchanged by construction.

Validation occurs before the first mutation, closing the crash window in which an unvalidated
patch could remain on disk. The guarded write also refuses a concurrent user edit. Successful
publication remains append-only audited. Every applied patch creates a versioned healing-evidence
manifest under `.qaira/healing/<workflow-id>/` with the proposal, redacted URL, DOM/accessibility
hashes, forward and reverse locator patch, AST/compiler checks, rerun counts, and verdict. A final
manifest supersedes rather than mutates its pending record, and evidence bundles include both files.
Playwright re-verification rolls back an ineffective patch only while the current source hash still
matches the evidenced applied hash; a concurrent manual edit is retained and recorded as a failed
verification with the patch retained. `--keep-failed-patch` provides the explicit opt-out. Dry runs
use the same validation boundary without writing, recording evidence, or executing tests.

## Remaining integration and acceptance

1. Expand crash recovery acceptance across every workflow state and multi-file publication
   interruption. Healing now validates before its single-file guarded write; generation workflows
   and standalone run-only workflows are gated before execution, including non-terminal resumes.
   Healing resume recognizes an already-published pending evidence record and continues at rerun
   without repeating the model/capture step. It also replays a finalized rerun when the process
   stopped before the `running` state transition, avoiding duplicate Playwright execution. When the
   runner committed its completed rerun but the process stopped before the final evidence verdict,
   resume consumes the persisted run and results, appends the verdict, and performs the same guarded
   rollback as uninterrupted execution. A redacted evidence transaction is now staged before source
   publication; resume either applies its exact hash-bound replacement, recognizes the already
   applied digest, or rejects a concurrent source change. It then registers the staged artifact,
   including recovery after an interrupted file rename. Requirements, risk, design, and writing now
   persist validated skill outputs before their state transition and reuse only an unconsumed result;
   partially persisted classification batches resume at the first unfinished test. Other
   non-terminal boundaries and external side-effect reconciliation remain open.
   Terminal resumes remain historical no-ops.
2. Project fixtures modules (`testing.fixtures`), helper modules (`testing.helpers`, exports
   read by `inspectProjectHelpers` and given to `write.web`) and tsconfig import aliases are
   supported. Other tsconfig options are deliberately not adopted. Helpers must be listed:
   arbitrary project imports stay refused. Namespace imports and indirect assertions (an
   `expect` inside a helper) still need explicit support.
3. Semantic guards: locator replacement is the only transformation Qaira applies to an
   existing test. `applyLocatorFix` refuses every other fix kind (`wait_added`,
   `structure_changed`), and every write of a heal to a source file — first application,
   crash recovery from the journal (`recoverPreparedHealingPatch`) and rollback
   (`rollbackHealingPatch`) — re-runs `guardLocatorOnlyPatch`, so a journal edited on disk
   cannot publish a non-locator change. Any future transformation kind must ship with its own
   guard on every one of those write paths before it can be applied. Further policies: the
   type-based `unawaited_promise` and path-based `conditional_assertion` checks are in place;
   locator ambiguity is checked against captured pages by DOM grounding, not statically.
   Compilation is resource-isolated (above); the limits are per validation, not per workflow.
4. Real-framework acceptance runs in hosted CI: the `benchmark` job installs the seeded app's
   `@playwright/test` and Chromium and runs `pnpm bench` on every push and pull request,
   validating and executing generated sign-in, API and fixture-based role tests. Unit fixtures
   still use small declaration-only dependencies.

Run focused regressions with `pnpm --filter @qaira/runtime exec vitest run
test/unit/validation test/unit/generation test/integration/generation-lifecycle.integration.test.ts`.
