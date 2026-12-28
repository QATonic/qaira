# grounding-ab — does DOM grounding actually lift web test quality?

v0.5.0 added **DOM-grounded locator generation**: before writing a web spec,
Qaira captures the live page and generates locators against the real DOM instead
of guessing from the DesignSpec. The claim is that this fixes the failure mode
where blind generation produced a locator matching the wrong element (e.g. a
guessed `.nth(0)` grabbing the site logo), which is why an early real-app run
scored 6/15.

This harness **measures** that claim with a controlled A/B: it generates the
**same feature twice** against the **same no-test-id site** —

- **Blind** (`qaira test --no-ground`, the pre-0.5 behaviour), and
- **Grounded** (`qaira test`, the new default) —

then runs both suites and reports the pass-rate delta and the locator warnings
grounding surfaced. Same model, same site, same feature: the only variable is
grounding.

> **Why a no-test-id site?** Grounding earns its keep where blind generation
> guesses worst — pages with no `data-testid`. A site that already has test-ids
> lets blind generation lean on them, masking the effect. Pick a target with no
> (or few) test attributes.

## Run it yourself

```bash
cd examples/grounding-ab
npm install --save-dev @playwright/test
npx playwright install chromium

# A fresh key — NEVER commit it, NEVER paste it into a file in the repo.
export ANTHROPIC_API_KEY=sk-ant-...

# One command runs the full A/B and prints the comparison table:
node ab.mjs "add a product to the cart and verify the cart count increments"
```

`ab.mjs` does, for each arm:

1. `qaira test "<feature>" --yes [--no-ground]` into a throwaway temp project
   wired to the target `baseUrl`.
2. `qaira run --json` against the generated suite.
3. Reads the persisted `test_results` rows for the exact pass/fail/locator
   outcome.

…then prints:

```
                 BLIND (--no-ground)   GROUNDED (default)
 tests generated          N                    N
 passed                   x / N                y / N
 locator warnings         —                    k flagged pre-run
 Δ pass-rate                          +ZZ percentage points
```

## What "success" looks like

Grounding is working if **grounded ≥ blind** on pass-rate AND the locator
warnings it surfaced correspond to real blind-arm failures (i.e. it predicted
the breakage before the run). A tie on an already-clean site is fine — the claim
is "grounding never hurts and helps on hard pages," not "always +N."

## First live result (2026-07-06, books.toscrape.com, Sonnet)

Feature: _"browse to a book's detail page and verify its title and price are
displayed"_ — a real, no-`data-testid` store. Both arms generated a full suite
(2 Page Objects + a ~13-scenario spec) from the same DesignSpec.

|                  | BLIND (`--no-ground`) | GROUNDED (default)                                                                                                                        |
| ---------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| suite executed   | **13 / 15 passed**    | **13 / 13 passed**                                                                                                                        |
| locator warnings | —                     | 0 flagged pre-run                                                                                                                         |
| locator strategy | CSS structural        | CSS structural (the writer _saw_ the page had no test-ids and chose `article.product_pod` / `p.price_color`, documented in a review note) |

Two things this run surfaced:

1. **Grounding produced the cleaner suite** — 13/13 vs blind's 13/15, with zero
   locator warnings, on a site where neither arm could use test-ids.
2. **A real bug, unrelated to grounding** — on some runs the _blind_ arm failed
   to generate at all: `write.web` exceeded the fixed 16k output-token cap on
   this large suite, truncated on all retries, and errored. Fixed in **0.5.1**
   (the runner now escalates the token budget on a truncation-retry). This is
   exactly the kind of sharp edge a real e2e finds that a unit test won't.

Re-run it yourself with `--keep` to inspect the generated specs from each arm.

## Nothing here is committed beyond the harness

The temp projects, generated specs, SQLite DBs, run outputs, and `node_modules`
are all under the system temp dir or gitignored — only `ab.mjs`, this README,
and `package.json` live in the repo.
