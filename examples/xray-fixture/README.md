# xray-fixture — the `backend_divergence` demo

A tiny app that proves Qaira xray's headline: **the UI passes while the backend
silently breaks**, and xray catches it.

The page renders "Cart ready (…)" whether `/api/cart` returns 200, 500, or a
changed shape — so a UI-only test stays green. xray diffs the network against a
baseline and reports the divergence.

## Run it

```bash
cd examples/xray-fixture
pnpm install        # installs @playwright/test
npx playwright install chromium

# from a Qaira project (qaira init first if needed):

# 1) Record a healthy baseline (two green runs so the contract is learned)
XRAY_DEMO_MODE=healthy qaira run --xray
XRAY_DEMO_MODE=healthy qaira run --xray

# 2) Break the backend — the UI test STILL passes, but xray flags it
XRAY_DEMO_MODE=error qaira run --xray            # /api/cart now 500s
qaira xray diff <latest-runId>                   # → ERROR_RESPONSE

# 3) Make it a CI gate
XRAY_DEMO_MODE=error qaira run --xray-strict      # exit 6 (pass-with-divergence)
```

Modes: `healthy` (200 + items), `error` (500), `schema-change` (200 but the
response uses `data` instead of `items` → `SCHEMA_CHANGED`).
