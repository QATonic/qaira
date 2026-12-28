# live-saucedemo

A live end-to-end Qaira example against [saucedemo.com](https://www.saucedemo.com)
(Sauce Labs' public demo app). Used to verify the full pipeline on a real site:
`a11y` → `test` → `run` → self-heal → `explore`.

Notable: saucedemo uses the `data-test` attribute (not Playwright's default
`data-testid`), exercising `testing.testIdAttribute` in `.qaira/config.yaml`.

## Run it yourself

```bash
cd examples/live-saucedemo
export ANTHROPIC_API_KEY=...           # required for LLM-backed commands
npm install --save-dev @playwright/test
npx playwright install chromium

qaira a11y https://www.saucedemo.com           # axe-core scan + LLM triage
qaira test "log in with standard_user / secret_sauce" --yes   # design → write
qaira run --mode TRUST                          # execute + classify + heal + file defects
qaira explore https://www.saucedemo.com         # charter-driven exploratory session
```

## What's committed

- `.qaira/config.yaml` — project config (saucedemo baseUrl, `data-test`, LITE mode; pass `--mode TRUST` to auto-apply heals)
- `.qaira/specs/` — generated DesignSpec, Charter, A11yReport, SessionNotes
- `tests/standard-user-login/` — Qaira-generated POM + 17-scenario spec
- `tests/heal-demo/` — minimal spec used to demonstrate locator self-heal

The local SQLite DB, run outputs, and `node_modules` are gitignored.
