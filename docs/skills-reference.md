# Skills reference

Qaira ships **13 skills** (12 from the v0.1 MVP plus `audit.a11y`, added
post-MVP). Each skill is a small, sharply scoped LLM call with a Zod-validated
input/output schema, a confidence function, and an explicit allow-list of MCP
tools it may use. The orchestrator chains skills; skills do not call each other.

> The exhaustive prompts and schemas live in
> [`packages/skills/src`](../packages/skills/src).
> This page is the user-facing summary — what each skill does, when
> it runs, and what it produces.

---

## Requirements phase

### `requirements.intake`

Reads your free-text feature description plus `QAIRA.md` and produces
a structured list of `Requirement` objects (with positive/negative
paths, oracles, edge cases). Surfaces any ambiguities that need a
human answer before design can proceed.

**Output:** `Requirement[]`, `Ambiguity[]`. **Triggers:** start of
every `qaira test` workflow.

### `risk.score`

Scores each requirement on five dimensions (security, payments, PII,
availability, regulatory) and rolls them up into an overall
`LOW | MEDIUM | HIGH | CRITICAL` risk level. Drives gate decisions
downstream — HIGH/CRITICAL flips many actions to `review` even in
LITE mode.

**Output:** `RequirementRisk[]`, `overallLevel`. **Triggers:** after
`requirements.intake`.

---

## Design phase

### `design.web`

Produces a `DesignSpec` for a web feature: scenarios, oracles,
locator hints, viewport considerations. Uses BVA / equivalence /
state-coverage techniques explicitly.

**Output:** `DesignWebOutput`. **Triggers:** `qaira test --type=web`
(default).

### `design.api`

Same as `design.web`, but for an OpenAPI surface. Reads the spec,
emits scenarios per endpoint covering happy path, schema-violation
inputs, error responses, auth-edge cases.

**Output:** `DesignApiOutput`. **Triggers:** `qaira test --type=api`.

### `design.visual`

Produces a `VisualSpec` listing the snapshots to take per route +
viewport, exclude regions (timestamps, ads), and acceptance
thresholds. Used by `qaira snapshot capture`.

**Output:** `DesignVisualOutput`. **Triggers:** internally before
`snapshot capture` when no spec exists yet.

---

## Writing phase

### `write.web`

Generates the Playwright spec + Page Object from a `DesignSpec`.
Output is a list of `GeneratedFile` objects: spec files, page
objects, fixtures, helpers. When `testing.helpers` lists your own modules (page objects,
data builders, API clients), it is shown their exports and reuses them instead of writing
new ones; `testing.fixtures` does the same for an extended Playwright `test`.

**Output:** `WriteWebOutput`. **Triggers:** after `design.web` and approval at the design gate.

### `write.api`

Same as `write.web`, but emits Playwright API tests (using the
`request` fixture) against the OpenAPI shapes. Adds schema-validation
oracles via Ajv.

**Output:** `WriteApiOutput`. **Triggers:** after `design.api` +
gate approval.

---

## Execution phase

### `classify.result`

Looks at a failed test (with screenshot, console log, network log)
and classifies the failure as `real_failure` / `flaky` /
`environmental` / `locator_broken` / `expectation_outdated` /
`backend_divergence` / `unknown`, with a reasoning trace and a
confidence score.

The same failure gets the same answer whichever command ran it: the
classifier runs at temperature 0 and Qaira checks its answer against
fixed rules. A test that has never passed is never labelled `flaky`; a
locator that matched nothing points to `locator_broken`; a found
element with the wrong value points to `real_failure`. When Qaira
changes the model's answer, the audit log says why.

When `qaira run --xray` is on, the classifier also receives a compact
summary of how the test's network traffic diverged from its baseline
contract. A backend 4xx/5xx or response-shape change on a call the
test made — even when the UI looked fine — is classified
`backend_divergence` (→ `create_defect`). This is how Qaira catches
"the page rendered but the API broke."

**Output:** `ClassifyResultOutput`. **Triggers:** `qaira run` per
failed test (unless `--no-classify`).

### `heal.locator`

Given a failing test + the current page DOM, proposes a replacement
locator. Used by `qaira fix`. The runtime applies the patch only
when confidence > 0.85 (TRUST mode auto, LITE/FULL gate-reviewed).

**Output:** `HealLocatorOutput`. **Triggers:** `qaira fix`.

---

## Specialized phase

### `defect.create`

Authors a Markdown defect report from a failed test, the failure
classification, and a relevant audit-log slice. Output is filed to
`stdout`, a `defects/` folder, or your tracker (when `defects.target`
is configured).

A report only states what Qaira knows about the failure. Steps to
reproduce come from the failing test's own code, and expected / actual
come from the assertion in the error. Qaira then checks every URL, path,
selector and quoted string in the report, and any Steps / Expected /
Actual line built on words that appear nowhere in those inputs. Anything
it cannot trace is listed under "Needs review" and the report gets a
`needs-review` label.

**Output:** `DefectCreateOutput`. **Triggers:** post-classification
when a failure's suggested action is `create_defect` (e.g. `real_failure`
or `backend_divergence`).

### `explore.charter`

Exploration planning. Given a URL, an optional focus (e.g. "auth
bypass paths") and one page snapshot captured by Qaira, writes a
charter, planned probes, and unverified hypotheses in a single model
call. It does not navigate or drive the browser, and it reports no
timings; Qaira measures elapsed time itself.

**Output:** `ExploreCharterOutput`. **Triggers:** `qaira explore`.

### `visual.diff`

Classifies a screenshot diff as `regression` / `intentional` /
`noise` / `ambiguous`. The model sees the baseline and current
screenshots (cropped to the changed area) and the full-page diff as
images, plus pixel-diff stats. Used by `qaira snapshot check`.

**Output:** `VisualDiffOutput`. **Triggers:** `qaira snapshot check`,
per over-threshold diff (unless `--no-classify`).

### `audit.a11y`

Triages the **deterministic** findings from an axe-core accessibility scan:
prioritizes by real user impact, maps each to a WCAG success criterion, and
drafts a remediation. axe-core finds _what's_ wrong; this skill adds judgment on
top — it never invents violations. Added post-MVP (the 13th skill).

**Output:** `A11yAuditOutput`. **Triggers:** `qaira a11y <url>` (unless
`--no-classify`).

---

## How skills compose

```
                      qaira test
                          ↓
              requirements.intake
                          ↓
                    risk.score
                          ↓
        ┌──── design.web ───── design.api ────┐
        │              ↓                       │
        │          DesignSpec                  │
        │              ↓                       │
        │  ←─── design_review gate ───→        │
        │              ↓                       │
        └──── write.web ───── write.api ──────┘
                          ↓
                    GeneratedFile[]
                          ↓
                  writing_review gate
                          ↓
                       qaira run
                          ↓
              classify.result (per failure)
                          ↓
       ┌──────────┴───────────┐
       ↓                      ↓
  defect.create          heal.locator (qaira fix)
```

Visual + exploratory live on parallel tracks:

```
qaira snapshot capture  →  design.visual  →  baseline PNGs
qaira snapshot check    →  visual.diff   (per over-threshold diff)
qaira explore <url>     →  explore.charter
```

---

## Confidence model

Every skill's output carries a `confidence: number` in `[0, 1]`. The
gate engine combines that with risk + mode to choose between
`skip / notify / review / deep_review` — see Architecture §9.

| Bucket | Threshold   | Default action         |
| ------ | ----------- | ---------------------- |
| HIGH   | conf ≥ 0.85 | de-escalate by 1 level |
| MEDIUM | 0.6 ≤ conf  | matrix-default action  |
| LOW    | conf < 0.6  | escalate by 1 level    |

CRITICAL risk pins the action at `review` regardless of confidence.

---

## Mode behavior

| Mode  | Default gate behavior               | Cost cap                        |
| ----- | ----------------------------------- | ------------------------------- |
| LITE  | review on HIGH/CRITICAL             | 20 calls / $1.00                |
| FULL  | review more often, deep at CRITICAL | 20 calls / $1.00 (configurable) |
| TRUST | mostly skip; notify on CRITICAL     | 20 calls / $1.00 (configurable) |

LITE is the default for every fresh `qaira init`.
