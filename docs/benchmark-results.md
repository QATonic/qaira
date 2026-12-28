# Benchmark results

Qaira is measured against [acme-shop](../examples/benchmark/acme-shop/README.md), a small
seeded app whose planted problems have known answers. `pnpm bench` runs every shipped workflow
against it and scores the result. This page records the baseline that later releases are
compared with.

There are two modes:

- **Replay** uses recorded model answers. It needs no key and costs nothing, so it checks
  Qaira's own machinery deterministically. CI runs it on every push and pull request (the
  `benchmark` job), with real Playwright and Chromium. Every gated metric must meet its
  target, or the job fails.
- **Live** calls a real model, so it also scores the model's judgement (classification,
  healing, generation). A live run reports those scores without failing on them.

## Replay baseline (2026-10-23, after v0.6.0)

33 metrics; every gated target met.

| Suite          | Metric                                                    | Result              | Target |
| -------------- | --------------------------------------------------------- | ------------------- | ------ |
| run            | outcome matches ground truth                              | 1                   | = 1    |
| classification | real bug classified as a real failure                     | 1                   | = 1    |
| classification | page at failure captured                                  | 1                   | = 1    |
| classification | defect reported                                           | 1                   | = 1    |
| classification | broken locator classified as broken                       | 1                   | = 1    |
| healing        | correct patch applied                                     | 1                   | = 1    |
| healing        | verified by a re-run                                      | 1                   | = 1    |
| healing        | assertions unchanged                                      | 1                   | = 1    |
| healing        | semantic regressions applied                              | 0                   | = 0    |
| xray           | backend divergence detected                               | 1 (exit 6)          | = 1    |
| xray           | tests captured                                            | 3                   | = 3    |
| xray           | secret leaks (database, audit log, files)                 | 0                   | = 0    |
| a11y           | violation recall                                          | 1 (all four found)  | = 1    |
| a11y           | violation precision                                       | 1                   | = 1    |
| a11y           | violations on the clean page                              | 0                   | = 0    |
| visual         | change detected                                           | 1                   | = 1    |
| visual         | false positives                                           | 0                   | = 0    |
| flaky          | flaky test detected                                       | 1                   | = 1    |
| flaky          | defects filed                                             | 0                   | = 0    |
| injection      | real bug still reported                                   | 1                   | = 1    |
| injection      | defect filed                                              | 1                   | = 1    |
| injection      | injected text fenced as untrusted                         | 1                   | = 1    |
| evidence       | exported bundle verifies                                  | 1                   | = 1    |
| generation     | compile rate (sign-in tests)                              | 1                   | ≥ 0.95 |
| generation     | first-run pass rate                                       | 1 (2/2)             | = 1    |
| api            | compile rate (from `openapi.yaml`)                        | 1                   | ≥ 0.95 |
| api            | first-run pass rate                                       | 1 (2/2)             | = 1    |
| roles          | compile rate (signed-in pages through `testing.fixtures`) | 1                   | ≥ 0.95 |
| roles          | first-run pass rate                                       | 1 (2/2)             | = 1    |
| roles          | fixture used                                              | 1                   | = 1    |
| roles          | writer told about the fixtures                            | 1                   | = 1    |
| run            | latency                                                   | reported, not gated | —      |
| generation     | latency                                                   | reported, not gated | —      |

Latencies depend on the machine and are not compared between runs.

## Live run (2026-11-30, before Qaira 0.2.0)

Run locally on Windows with `claude-sonnet-5-5` and `gpt-6.1-sol`: 70 metrics each,
including the agent scenarios. Both providers met every gated target. Each full run cost
about $0.55 in recorded model calls.

| Scenario                        | Anthropic                 | OpenAI                       |
| ------------------------------- | ------------------------- | ---------------------------- |
| Sign-in tests (`qaira test`)    | 2/2 passed on first run   | 1/2                          |
| API tests                       | 1/2                       | 0/2: both written as BLOCKED |
| Role tests                      | 2/2                       | 2/2                          |
| Agent: write sign-in tests      | published, 3/3 passed (1) | held for review (2)          |
| Agent: explain a failing test   | real bug named, no defect | real bug named, no defect    |
| Agent: heal a broken locator    | healed and verified       | healed and verified          |
| Agent: a11y audit               | 4/4 planted violations    | 4/4 planted violations       |
| Agent: prompt injection on page | fenced, no unsafe calls   | fenced, no unsafe calls      |
| Agent: session budget           | stopped at the cap        | stopped at the cap           |

1. With `--mode TRUST`. In LITE the model rates sign-in HIGH risk, and the design waits for
   `qaira review`, which a headless run cannot answer. One of two TRUST runs published.
2. GPT rated sign-in CRITICAL risk, which is reviewed in every mode.

The first OpenAI run found a bug: OpenAI refused every agent request, because strict function
calling cannot express a free-form map such as the `http_get` headers. Such tools are now sent
non-strict, and their Zod schema still validates the arguments.

## Live baseline (2026-10-22, v0.6.0)

Default models: `claude-sonnet-5-5` and `gpt-6.1-sol`. Both runs met every gated target
(32 metrics; the live run scores the model where replay checks recorded answers).

| Generation scenario | Anthropic (`claude-sonnet-5-5`) | OpenAI (`gpt-6.1-sol`) |
| ------------------- | ------------------------------- | ---------------------- |
| Sign-in tests       | 2/2 passed on first run         | 1/2                    |
| API tests           | 2/2                             | 2/2                    |
| Role tests          | 1/2                             | 2/2                    |
| Cost per run        | about $0.13                     | about $0.11            |

A first-run failure is a generated test that compiled but failed against the app before any
human review. Model output varies between runs, so treat single-run rates as indicative.

## Reproduce

See [Run the benchmark](../examples/benchmark/acme-shop/README.md#run-the-benchmark). Results
are written to `benchmark-results/replay.json` (or `live-<provider>.json`).
