import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ulid, type Workflow } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { Storage } from '../storage/db.js';
import { VisualBaselinesRepository } from '../storage/repositories/visual-baselines.js';
import { WorkflowsRepository } from '../storage/repositories/workflows.js';

/**
 * Committed index of the project's visual baselines, beside the baseline images.
 *
 * `.qaira/workflows.db` is local (gitignored): it holds each machine's audit history and its
 * MCP server commands, which a cloned repository must not be able to supply. Baseline images
 * are committed, though, and `snapshot check` finds baselines through database rows. This
 * manifest carries what a fresh clone needs to rebuild those rows — never ids, workflow ids
 * or anything machine-local.
 */
export const BASELINE_MANIFEST_PATH = ['.qaira', 'baselines', 'manifest.json'] as const;

const BaselineManifestEntry = z.object({
  snapshotId: z.string().min(1),
  name: z.string().min(1),
  route: z.string(),
  state: z.string().nullable(),
  viewport: z.string().min(1),
  imagePath: z.string().min(1),
  approvedAt: z.string().min(1),
  approvedBy: z.string().nullable(),
});

const BaselineManifest = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('qaira.visual-baselines'),
  baselines: z.array(BaselineManifestEntry),
});
type BaselineManifest = z.infer<typeof BaselineManifest>;

function manifestPath(projectRoot: string): string {
  return path.join(projectRoot, ...BASELINE_MANIFEST_PATH);
}

/**
 * Rewrite the manifest from the database's baseline rows. Call after any baseline is created,
 * replaced or approved. The write is atomic (temp file + rename) and deterministic (sorted),
 * so the committed file only changes when a baseline does.
 * @param opts.projectRoot The project directory (the one holding `.qaira/`).
 * @param opts.storage The project database.
 */
export function writeBaselineManifest(opts: { projectRoot: string; storage: Storage }): void {
  const rows = new VisualBaselinesRepository(opts.storage.db).list();
  const manifest: BaselineManifest = {
    schemaVersion: 1,
    kind: 'qaira.visual-baselines',
    baselines: rows
      .map((row) => ({
        snapshotId: row.snapshotId,
        name: row.name,
        route: row.route,
        state: row.state,
        viewport: row.viewport,
        imagePath: row.imagePath.replaceAll('\\', '/'),
        approvedAt: row.approvedAt,
        approvedBy: row.approvedBy,
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.viewport.localeCompare(b.viewport)),
  };
  const target = manifestPath(opts.projectRoot);
  if (manifest.baselines.length === 0 && !existsSync(target)) return;
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
  try {
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** A manifest image path must stay inside `.qaira/baselines/` (it comes from the repository). */
function containedImage(projectRoot: string, imagePath: string): string | null {
  if (path.isAbsolute(imagePath) || imagePath.includes('\0')) return null;
  const baselinesDir = path.resolve(projectRoot, '.qaira', 'baselines');
  const resolved = path.resolve(projectRoot, imagePath);
  if (!resolved.startsWith(baselinesDir + path.sep) || !existsSync(resolved)) return null;
  const real = realpathSync(resolved);
  const realDir = realpathSync(baselinesDir);
  return real.startsWith(realDir + path.sep) ? real : null;
}

export type ImportBaselinesResult = {
  /** Baselines restored from the manifest into this database. */
  imported: number;
  /** Manifest entries skipped because their image is missing or outside `.qaira/baselines/`. */
  skipped: Array<{ name: string; viewport: string; reason: string }>;
  /** The workflow that records the import, when anything was imported. */
  workflowId?: string;
};

/**
 * Restore baselines listed in the committed manifest that this database lacks (a fresh clone,
 * or rows lost with a deleted database). Existing rows are never changed: the committed image
 * at the same path is what a check compares against either way. The import is one workflow,
 * with an `artifact.created` audit entry per restored baseline.
 * @returns What was imported and what was skipped; nothing when there is no manifest.
 */
export function importBaselinesFromManifest(opts: {
  projectRoot: string;
  storage: Storage;
  auditLogger: AuditLogger;
}): ImportBaselinesResult {
  const file = manifestPath(opts.projectRoot);
  if (!existsSync(file)) return { imported: 0, skipped: [] };
  let manifest: BaselineManifest;
  try {
    manifest = BaselineManifest.parse(JSON.parse(readFileSync(file, 'utf-8')));
  } catch (error) {
    return {
      imported: 0,
      skipped: [
        {
          name: '(manifest)',
          viewport: '',
          reason: `${BASELINE_MANIFEST_PATH.join('/')} is not a valid baseline manifest: ${
            (error as Error).message
          }`,
        },
      ],
    };
  }
  const repo = new VisualBaselinesRepository(opts.storage.db);
  const skipped: ImportBaselinesResult['skipped'] = [];
  const missing = manifest.baselines.filter(
    (entry) => repo.findByNameViewport(entry.name, entry.viewport) === null,
  );
  const ready: Array<{ entry: (typeof missing)[number]; sha256: string }> = [];
  for (const entry of missing) {
    const image = containedImage(opts.projectRoot, entry.imagePath);
    if (image === null) {
      skipped.push({
        name: entry.name,
        viewport: entry.viewport,
        reason: `image ${entry.imagePath} is missing or outside .qaira/baselines/`,
      });
      continue;
    }
    ready.push({ entry, sha256: createHash('sha256').update(readFileSync(image)).digest('hex') });
  }
  if (ready.length === 0) return { imported: 0, skipped };

  const now = new Date().toISOString();
  const workflow: Workflow = {
    id: ulid(),
    command: 'snapshot',
    args: { action: 'import_baselines', source: BASELINE_MANIFEST_PATH.join('/') },
    state: 'completed',
    mode: 'LITE',
    status: 'succeeded',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: now,
    updatedAt: now,
    finishedAt: now,
  };
  opts.storage.db.transaction(() => {
    new WorkflowsRepository(opts.storage.db).create(workflow);
    for (const { entry, sha256 } of ready) {
      const id = ulid();
      repo.create({ ...entry, id, workflowId: workflow.id });
      opts.auditLogger.append({
        workflowId: workflow.id,
        phase: 'EXECUTION',
        skillId: null,
        event: 'artifact.created',
        payload: {
          kind: 'visual_baseline',
          source: 'manifest',
          baselineId: id,
          name: entry.name,
          viewport: entry.viewport,
          imagePath: entry.imagePath,
          sha256,
        },
        actor: 'system',
      });
    }
  })();
  return { imported: ready.length, skipped, workflowId: workflow.id };
}
