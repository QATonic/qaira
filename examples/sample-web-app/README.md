# Qaira Sample Web App

A tiny static-HTML web app — login, signup, todos — that Qaira can be
pointed at to demonstrate every skill end-to-end. Zero build step,
zero runtime dependencies. ~200 lines of HTML/CSS/JS plus a 100-line
zero-dep Node http server.

## Run it

```bash
cd examples/sample-web-app
node server.mjs              # → http://localhost:3000
```

Override the port via `PORT=4000 node server.mjs`.

## What's here

| Page                                                     | Purpose                                                         |
| -------------------------------------------------------- | --------------------------------------------------------------- |
| `/login.html`                                            | Email + password sign-in form. Calls `POST /api/login`.         |
| `/signup.html`                                           | New-user form. Validates email shape and ≥6-char password.      |
| `/todos.html`                                            | List + add todos for the signed-in user (sessionStorage-based). |
| `GET /api/todos`                                         | Returns the signed-in user's todos.                             |
| `POST /api/login`, `POST /api/signup`, `POST /api/todos` | JSON-only endpoints.                                            |

State is in-memory and resets every server restart — perfect for repeat
demo runs.

Every interactive element carries a `data-testid` so Qaira-generated
locators stay stable across cosmetic CSS changes.

## Try Qaira against it

From the project root, with the server running on :3000:

```bash
qaira init                              # scaffold .qaira/ in cwd
qaira test "user can sign up and add a todo" \
  --base-url http://localhost:3000      # generates Playwright spec
qaira run                               # executes the generated spec
qaira snapshot capture                  # records visual baselines
qaira history                           # see the audit chain
```

## Self-test

`scripts/self-test.mjs` (in the repo root) drives this same flow as
an opt-in nightly check; see CI workflow.
