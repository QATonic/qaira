import { z } from 'zod';

// Storage-row schemas for tables whose shape doesn't match any skill I/O.
// (Workflow, Artifact, Gate, McpServerConfig, VisualBaseline, VisualDiff are
// already covered by their existing schemas.)

export const RunStatus = z.enum(['running', 'passed', 'failed', 'mixed', 'errored', 'flaky']);
export type RunStatus = z.infer<typeof RunStatus>;

export const RunRow = z.object({
  id: z.string(),
  workflowId: z.string(),
  testPattern: z.string().nullable(),
  status: RunStatus,
  passedCount: z.number().int().nonnegative().default(0),
  failedCount: z.number().int().nonnegative().default(0),
  flakyCount: z.number().int().nonnegative().default(0),
  skippedCount: z.number().int().nonnegative().default(0),
  durationMs: z.number().int().nonnegative().default(0),
  artifactsPath: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type RunRow = z.infer<typeof RunRow>;

export const TestResultStatus = z.enum(['passed', 'failed', 'flaky', 'skipped', 'blocked']);
export type TestResultStatus = z.infer<typeof TestResultStatus>;

export const TestResultRow = z.object({
  id: z.string(),
  runId: z.string(),
  testName: z.string(),
  testFile: z.string(),
  status: TestResultStatus,
  durationMs: z.number().int().nonnegative(),
  errorMessage: z.string().nullable(),
  // First-attempt error stack of a failed test. Forwarded to
  // classify.result, whose prompt uses stack cues. Null when not failed
  // or not captured. Optional for back-compat with pre-0002 reads.
  errorStack: z.string().nullable().default(null),
  // Output of classify.result skill, stored as JSON. Null until classified.
  classification: z.unknown().nullable().optional(),
});
export type TestResultRow = z.infer<typeof TestResultRow>;

export const ConfigRow = z.object({
  key: z.string(),
  value: z.unknown().optional(), // serialized to value_json
  updatedAt: z.string(),
});
export type ConfigRow = z.infer<typeof ConfigRow>;
