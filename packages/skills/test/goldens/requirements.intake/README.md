# Goldens — `requirements.intake`

Per `QAIRA_TestingStrategy.md` §5.3.

Each `inputs/<case>.json` is a `RequirementsIntakeInput` payload. The
matching `expected/<case>.json` is the `RequirementsIntakeOutput` we
expect the skill to return when the LLM is in cooperative mode.

The mocked-LLM golden test (`intake.golden.test.ts`) plays each
`expected` value back through `MockLlmClient` so the runner exercises
the full validation + audit-event path on a realistic shape. The
live-LLM suite (nightly, W10) hits the real API and verifies only that
required-coverage rules hold and confidence ≥ a per-case floor —
**not** strict equality (LLMs are non-deterministic).

| Case                | Input shape                                 | Expected output shape                                                                                       |
| ------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `001-simple-signup` | Single feature description, web type        | 2 requirements (1 functional + 1 non-functional security), 2 non-blocking ambiguities, confidence ≈ 0.78    |
| `002-vague`         | Almost-empty description ("make it better") | 1 placeholder requirement + 2 **blocking** ambiguities, confidence ≈ 0.2 — exercises the gate-blocking path |
| `003-multi-feature` | Four distinct auth-lifecycle features       | 4 requirements (register / login / reset / delete), 2 non-blocking ambiguities, confidence ≈ 0.86           |

## Updating goldens

Per `QAIRA_TestingStrategy.md` §5.3 (Golden test lifecycle): re-record
only when (a) the prompt was intentionally changed, (b) a model upgrade
produced a clearly better output that fails strict equality, or
(c) the schema changed in `@qaira/shared`. Log every re-record below
with date + reason + PR link.

## Re-record log

_(none yet)_
