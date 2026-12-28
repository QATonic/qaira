## What

<!--
Brief summary — what does this PR change? Link to the issue it
closes (`Closes #123`) if there is one.
-->

## Why

<!--
Why this change, why now. If it's a bug fix, what was the symptom +
root cause. If it's a feature, what does it unlock. Link to the
relevant doc (CLAUDE.md, ARCHITECTURE.md) when there's prior art.
-->

## How

<!--
Notable implementation choices, especially anything that touches
hard rules (audit log, gate engine, cost cap) or stack decisions.
-->

## Verification

<!--
What you ran. The bar is: typecheck + lint + test + build all green
on your machine. Add anything specific to this PR.
-->

- [ ] `pnpm typecheck`
- [ ] `pnpm lint`
- [ ] `pnpm test`
- [ ] `pnpm build`
- [ ] New behavior covered by a test (or: justification for why not)

## Risk

<!--
What could break. Hash chain, audit log, generated test files, gate
decisions, MCP integrations, and the cost cap are the high-blast-
radius areas.
-->

## Docs

<!--
Anything in docs/ or CLAUDE.md that needs to update alongside this
change. If you're touching a CLI surface, the user-facing
docs/commands.md probably needs a tweak.
-->
