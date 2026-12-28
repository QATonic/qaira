/**
 * Validate generated tests right after the writer runs, and give it one
 * repair attempt (live test H2).
 *
 * Before this, a suite that broke a validator rule (loop-built test titles,
 * `.catch(() => {})`, `waitForTimeout`) passed the writing gate and failed at
 * preparation, discarding a fully paid workflow with a misleading "install its
 * required Playwright types" hint. Now the writer sees the exact findings and
 * its previous files once; a second failure stops the workflow before the gate
 * asks anyone to review invalid code.
 */
import { realpathSync } from 'node:fs';
import { GeneratedFile, type WorkflowState } from '@qaira/shared';
import { generationError } from '../../generation/errors.js';
import {
  formatDiagnostic,
  isMissingPlaywrightTypes,
  validationFailureMessage,
} from '../../validation/messages.js';
import type { GeneratedTestValidation } from '../../validation/types.js';
import { validateGeneratedTests } from '../../validation/validate-generated-tests.js';
import { projectModuleArgs } from '../../validation/paths.js';
import { runSkill } from './helpers.js';
import type { HandlerDeps, HandlerResult } from './types.js';

const REPAIR_KIND = 'write.repair_requested';

async function validateOutput(
  deps: HandlerDeps,
  output: unknown,
): Promise<GeneratedTestValidation | null> {
  const parsed = GeneratedFile.array()
    .min(1)
    .safeParse((output as { files?: unknown } | null)?.files);
  // Structural problems (bad paths, no files) are reported by preparation.
  if (!parsed.success) return null;
  const cwd = realpathSync(typeof deps.args['cwd'] === 'string' ? deps.args['cwd'] : process.cwd());
  const testDir = typeof deps.args['testDir'] === 'string' ? deps.args['testDir'] : 'tests';
  return (deps.checkGeneratedTests ?? validateGeneratedTests)({
    cwd,
    testDir,
    files: parsed.data,
    ...projectModuleArgs(deps.args),
    ...(deps.skillCtx.cancelSignal ? { signal: deps.skillCtx.cancelSignal } : {}),
  });
}

/**
 * Run the writer, validate its files, and on findings the model can fix,
 * run it once more with them. Throws `qaira.generation.validation_failed`
 * when the code is still invalid, or when `@playwright/test` is missing.
 */
export async function writeWithRepair(
  deps: HandlerDeps,
  skillId: string,
  input: Record<string, unknown>,
  nextState: WorkflowState,
): Promise<HandlerResult> {
  const first = await runSkill(deps, skillId, input, nextState);
  const report = await validateOutput(deps, first.skillExecution?.output);
  if (report === null || report.status === 'passed') return first;

  const errors = report.diagnostics.filter((d) => d.severity === 'error');
  // One repair per workflow: a resumed workflow whose repair already produced
  // output gets no second one (a repair interrupted before output still runs).
  const entries = deps.auditLogger.listEntries({ workflowId: deps.workflow.id });
  let requested = -1;
  entries.forEach((e, i) => {
    if ((e.payload as Record<string, unknown>)['kind'] === REPAIR_KIND) requested = i;
  });
  const repaired =
    requested >= 0 &&
    entries.slice(requested + 1).some((e) => {
      const p = e.payload as Record<string, unknown>;
      return (
        e.event === 'artifact.created' && e.skillId === skillId && p['kind'] === 'skill_output'
      );
    });
  if (errors.some(isMissingPlaywrightTypes) || repaired) {
    throw generationError(
      'validation_failed',
      validationFailureMessage(report, {
        afterRepair: repaired,
        retry: `resume with \`qaira test --workflow ${deps.workflow.id}\` (the generated code is kept)`,
      }),
    );
  }

  const problems = errors.map(formatDiagnostic);
  deps.auditLogger.append({
    workflowId: deps.workflow.id,
    phase: 'WRITING',
    skillId,
    event: 'skill.retry',
    payload: { kind: REPAIR_KIND, problems },
    actor: 'system',
  });
  const files = (first.skillExecution?.output as { files: GeneratedFile[] }).files;
  const second = await runSkill(
    deps,
    skillId,
    {
      ...input,
      repair: {
        previousFiles: files.map((f) => ({ path: f.path, kind: f.kind, contents: f.contents })),
        problems,
      },
    },
    nextState,
    { reuseDurable: false },
  );
  const again = await validateOutput(deps, second.skillExecution?.output);
  if (again !== null && again.status === 'failed') {
    throw generationError(
      'validation_failed',
      validationFailureMessage(again, {
        afterRepair: true,
        retry: `resume with \`qaira test --workflow ${deps.workflow.id}\` (the generated code is kept)`,
      }),
    );
  }
  return second;
}
