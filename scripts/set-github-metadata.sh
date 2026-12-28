#!/usr/bin/env bash
# W12-T1: one-shot GitHub repo metadata setter.
#
# Sets the description, homepage, and topics on the Qaira repo via
# the gh CLI. Run once before launch — easier than clicking through
# the Settings UI.
#
# Requires: gh CLI authenticated against the repo.

set -euo pipefail

REPO="${1:-qatonic/qaira}"

DESCRIPTION="AI QA engineer that lives in your terminal — designs, writes, runs, heals, and explores tests for web UI and APIs with audit-grade traceability."
HOMEPAGE="https://github.com/${REPO}"

TOPICS=(
  ai
  qa
  testing
  playwright
  mcp
  cli
  typescript
  anthropic
  claude
  agent
  test-automation
  visual-regression
  self-healing
  local-first
  mit-license
)

echo "→ Setting description + homepage on ${REPO}"
gh repo edit "${REPO}" \
  --description "${DESCRIPTION}" \
  --homepage "${HOMEPAGE}"

echo "→ Setting topics: ${TOPICS[*]}"
# gh repo edit --add-topic appends; we want to set the full list, so
# use the API directly (PUT /repos/.../topics replaces).
gh api -X PUT "repos/${REPO}/topics" \
  -H "Accept: application/vnd.github.mercy-preview+json" \
  -f "names[]=${TOPICS[0]}" \
  -f "names[]=${TOPICS[1]}" \
  -f "names[]=${TOPICS[2]}" \
  -f "names[]=${TOPICS[3]}" \
  -f "names[]=${TOPICS[4]}" \
  -f "names[]=${TOPICS[5]}" \
  -f "names[]=${TOPICS[6]}" \
  -f "names[]=${TOPICS[7]}" \
  -f "names[]=${TOPICS[8]}" \
  -f "names[]=${TOPICS[9]}" \
  -f "names[]=${TOPICS[10]}" \
  -f "names[]=${TOPICS[11]}" \
  -f "names[]=${TOPICS[12]}" \
  -f "names[]=${TOPICS[13]}" \
  -f "names[]=${TOPICS[14]}" \
  > /dev/null

echo "✓ Done. View: https://github.com/${REPO}"
