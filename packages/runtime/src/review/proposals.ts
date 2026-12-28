/**
 * The exact proposal each kind of review record is bound to. Anything that
 * would change what an approval means is part of the proposal: the gated skill
 * output for a gate; the locator change and the target file's current bytes
 * for a heal; both images' bytes and the classification for a visual diff.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GateType, HealLocatorOutput, VisualBaseline, VisualDiff } from '@qaira/shared';

function fileSha256(file: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

const toPosix = (p: string): string => p.split(path.sep).join('/');

/** A gate's proposal: the output of the skill being gated. */
export function gateProposal(gateType: GateType, skillId: string, output: unknown): unknown {
  return { gateType, skillId, output: output ?? null };
}

/** One line describing a gate for the review queue. */
export function gateSummary(gateType: GateType, payload: Record<string, unknown>): string {
  if (gateType === 'design_review') {
    const name = typeof payload['featureName'] === 'string' ? payload['featureName'] : 'design';
    const count = typeof payload['scenarioCount'] === 'number' ? payload['scenarioCount'] : null;
    return `Design review: ${name}${count !== null ? ` (${count} scenarios)` : ''}`;
  }
  if (gateType === 'writing_review') {
    const count = typeof payload['fileCount'] === 'number' ? payload['fileCount'] : 0;
    return `Writing review: ${count} test file${count === 1 ? '' : 's'}`;
  }
  return gateType.replace('_', ' ');
}

export type HealProposal = {
  testResultId: string;
  testFile: string;
  testName: string;
  /** The file the locator is defined in (spec or page object), project-relative. */
  patchFile: string;
  /** The spec as resolved in the project, project-relative. */
  resolvedTestFile: string;
  /** SHA-256 of `patchFile` when the fix was proposed (null: missing). */
  patchFileSha256: string | null;
  heal: HealLocatorOutput;
};

/** A queued heal's proposal, with the patch target's current bytes hashed. */
export function healProposal(args: {
  projectRoot: string;
  testResultId: string;
  testFile: string;
  testName: string;
  patchFile: string;
  resolvedTestFile: string;
  heal: HealLocatorOutput;
}): HealProposal {
  const abs = path.isAbsolute(args.patchFile)
    ? args.patchFile
    : path.join(args.projectRoot, args.patchFile);
  return {
    testResultId: args.testResultId,
    testFile: args.testFile,
    testName: args.testName,
    patchFile: toPosix(args.patchFile),
    resolvedTestFile: toPosix(args.resolvedTestFile),
    patchFileSha256: fileSha256(abs),
    heal: args.heal,
  };
}

/** The same proposal with the patch target as it is now. */
export function currentHealProposal(projectRoot: string, proposal: HealProposal): HealProposal {
  return healProposal({ projectRoot, ...proposal });
}

export function healSummary(proposal: HealProposal): string {
  return `Locator fix in ${proposal.patchFile}: ${proposal.heal.fix.oldLocator} → ${proposal.heal.fix.newLocator}`;
}

/** A visual diff's proposal: which baseline it replaces, with what image. */
export function visualProposal(
  projectRoot: string,
  diff: VisualDiff,
  baseline: VisualBaseline,
): unknown {
  const abs = (p: string): string => (path.isAbsolute(p) ? p : path.join(projectRoot, p));
  return {
    diffId: diff.id,
    baselineId: baseline.id,
    name: baseline.name,
    viewport: baseline.viewport,
    baselineImage: toPosix(baseline.imagePath),
    baselineSha256: fileSha256(abs(baseline.imagePath)),
    currentImage: toPosix(diff.currentImagePath),
    currentSha256: fileSha256(abs(diff.currentImagePath)),
    percentageChanged: diff.percentageChanged,
    classification: diff.classification ?? null,
  };
}

export function visualSummary(diff: VisualDiff, baseline: VisualBaseline): string {
  return `Visual change: ${baseline.name}@${baseline.viewport} (${diff.percentageChanged.toFixed(2)}% changed)`;
}
