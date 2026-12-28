/**
 * Process exit codes per QAIRA_CLICommands.md §1.
 *
 * Treat as a closed enum — every CLI command returns one of these. The
 * meanings are user-facing contract; do NOT change a value without bumping a
 * major version, and do NOT introduce new codes without updating the doc.
 */
export const ExitCode = {
  SUCCESS: 0,
  USER_ERROR: 1, // bad args, missing config, validation failure
  GATE_BLOCKED: 2, // workflow paused at a gate (informational, not failure)
  TOOL_ERROR: 3, // MCP / Playwright / external dep failure
  LLM_ERROR: 4, // rate limit, timeout, key invalid
  INTERNAL: 5, // Qaira bug — should be reported
  // The UI tests passed, but xray detected a backend divergence (a 4xx/5xx or
  // status change on a call the test made). Only returned under `--xray-strict`;
  // without it, such a run is exit 0 with a warning. (v0.4)
  PASS_WITH_NETWORK_DIVERGENCE: 6,
  // The command did its job and the result is red: a test failed (`run`,
  // `test --run`), a visual regression (`snapshot check`) or an accessibility
  // violation (`a11y`). Kept apart from USER_ERROR so CI can tell a failing
  // suite from a broken setup. (0.3)
  TESTS_FAILED: 7,
  CANCELLED: 130, // user pressed Ctrl+C (SIGINT)
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];
