import type { Workflow } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { Storage } from '../storage/db.js';
import type {
  GeneratedTestValidation,
  ValidateGeneratedTestsOptions,
} from '../validation/types.js';

/** Preparation runs under the workflow lease, before completion or test execution. */
export type GenerationContext = {
  workflow: Workflow;
  prior: Record<string, unknown>;
  auditLogger: AuditLogger;
  purpose: 'generation' | 'execution';
  signal?: AbortSignal;
  onValidation?: (report: GeneratedTestValidation) => void;
  /** Workflow storage: published files Qaira owns are recorded as artifacts. */
  storage?: Storage;
};

/** Injectable boundary for embedders/tests; production CLI supplies the publishing implementation. */
export type PrepareGeneratedTests = (context: GenerationContext) => Promise<void>;

/**
 * Validates written tests before the writing gate (live test H2). Returns null
 * to skip the check.
 */
export type CheckGeneratedTests = (
  opts: ValidateGeneratedTestsOptions,
) => Promise<GeneratedTestValidation | null>;

/** An existing file replaced under `--force` (defect 3); audited, never silent. */
export type OverwrittenFile = {
  path: string;
  previousSha256: string;
  /** Whether the replaced file carried a Qaira-generated header. */
  previousGeneratedByQaira: boolean;
};

/** Actual new paths, distinct from byte-identical files reused during resume. */
export type GenerationPublication = {
  files: string[];
  created: string[];
  overwritten?: OverwrittenFile[];
};
