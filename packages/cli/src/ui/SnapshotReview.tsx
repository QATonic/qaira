/**
 * Ink TUI for `qaira snapshot review` (W6-T6). Walks the caller's
 * list of pending visual diffs one at a time, surfacing the
 * classification + diff stats, and reports the user's decision back
 * via `onDecide(id, action)`. The orchestrator
 * (commands/snapshot-review.ts) owns all DB mutation — this
 * component is a pure render + keypress dispatcher.
 *
 * Image previews are deferred to v0.5 (the BuildPlan W6-T6 spec
 * mentions `terminal-image` as an optional ASCII fallback; a pure-
 * text view is shipped in v0.1 for portability and test stability).
 */
import { Box, Text, useApp, useInput } from 'ink';
import React, { useState } from 'react';
import type { VisualBaseline, VisualDiff, VisualDiffClassification } from '@qaira/shared';

export type ReviewAction = 'approve' | 'reject' | 'skip';

export interface PendingItem {
  diff: VisualDiff;
  baseline: VisualBaseline;
}

/**
 * Pure keypress dispatcher — extracted so it can be unit-tested
 * without rendering Ink (the previous test approach was 8 `it.skip`s
 * because ink-testing-library doesn't simulate raw-mode stdin).
 *
 * Maps a single keystroke + the current cursor index + queue length
 * to one of three transitions:
 *   - { kind: 'decide', action }: surface a decision; advance cursor
 *   - { kind: 'quit' }: user pressed [q]; component should call onExit
 *   - { kind: 'ignore' }: unrecognised key; no state change
 *
 * The advance-on-decide logic (and the "completed" wind-down once
 * we run off the end of the queue) are policy decisions left to
 * the calling component, but the keypress→intent mapping is here.
 */
export type KeypressIntent =
  | { kind: 'decide'; action: ReviewAction }
  | { kind: 'quit' }
  | { kind: 'ignore' };

export function dispatchKeypress(input: string): KeypressIntent {
  switch (input.toLowerCase()) {
    case 'a':
      return { kind: 'decide', action: 'approve' };
    case 'r':
      return { kind: 'decide', action: 'reject' };
    case 's':
      return { kind: 'decide', action: 'skip' };
    case 'q':
      return { kind: 'quit' };
    default:
      return { kind: 'ignore' };
  }
}

export interface SnapshotReviewProps {
  /** Pending diffs to review, in display order. */
  items: PendingItem[];
  /**
   * Called when the user decides on the current item. Sync to keep
   * the test contract simple — orchestrator persists the row + bumps
   * the index back.
   */
  onDecide: (item: PendingItem, action: ReviewAction) => void;
  /**
   * Called once when the user finishes the queue (all items decided
   * or user pressed [q]uit). The orchestrator uses this to tear
   * down the Ink instance.
   */
  onExit: (reason: 'completed' | 'quit') => void;
}

function formatPct(p: number): string {
  if (p >= 1) return `${p.toFixed(2)}%`;
  if (p > 0) return `${p.toFixed(3)}%`;
  return `0%`;
}

function ClassificationView({
  classification,
}: {
  classification: VisualDiffClassification | null;
}): React.ReactElement {
  if (classification === null) {
    return (
      <Text color="gray" dimColor>
        (unclassified — visual.diff was skipped or failed)
      </Text>
    );
  }
  const color =
    classification.verdict === 'regression'
      ? 'red'
      : classification.verdict === 'intentional'
        ? 'green'
        : classification.verdict === 'noise'
          ? 'gray'
          : 'yellow';
  return (
    <Box flexDirection="column">
      <Text>
        Verdict:{' '}
        <Text color={color} bold>
          {classification.verdict}
        </Text>{' '}
        (confidence {classification.confidence.toFixed(2)})
      </Text>
      <Text>Suggested: {classification.suggestedAction}</Text>
      <Box marginTop={1}>
        <Text wrap="wrap">{classification.reasoning}</Text>
      </Box>
      {classification.affectedAreas.length > 0 ? (
        <Box marginTop={1}>
          <Text>Affected: {classification.affectedAreas.join(', ')}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

export function SnapshotReview({
  items,
  onDecide,
  onExit,
}: SnapshotReviewProps): React.ReactElement {
  const { exit } = useApp();
  const [index, setIndex] = useState(0);
  const [exited, setExited] = useState(false);

  const finish = (reason: 'completed' | 'quit'): void => {
    if (exited) return;
    setExited(true);
    onExit(reason);
    exit();
  };

  useInput((input) => {
    if (exited || items.length === 0 || index >= items.length) return;
    const intent = dispatchKeypress(input);
    if (intent.kind === 'ignore') return;
    if (intent.kind === 'quit') {
      finish('quit');
      return;
    }
    onDecide(items[index]!, intent.action);
    const next = index + 1;
    if (next >= items.length) finish('completed');
    else setIndex(next);
  });

  if (items.length === 0) {
    return (
      <Box flexDirection="column">
        <Text>(no pending visual diffs)</Text>
      </Box>
    );
  }

  if (exited || index >= items.length) {
    // Component is winding down; render a final summary line so the
    // last frame the test captures is meaningful.
    return (
      <Box flexDirection="column">
        <Text>Review complete.</Text>
      </Box>
    );
  }

  const current = items[index]!;
  const total = items.length;

  return (
    <Box flexDirection="column">
      <Box>
        <Text bold>Qaira visual review</Text>
        <Text dimColor>{`  (${index + 1} / ${total})`}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text>
          <Text bold>{current.baseline.name}</Text>
          <Text>{`@${current.baseline.viewport}`}</Text>
        </Text>
        <Text dimColor>route: {current.baseline.route}</Text>
        <Text>
          {formatPct(current.diff.percentageChanged)} pixels changed ({current.diff.pixelsChanged}{' '}
          px)
        </Text>
        <Text dimColor>baseline: {current.baseline.imagePath}</Text>
        <Text dimColor>current: {current.diff.currentImagePath}</Text>
        <Text dimColor>diff: {current.diff.diffImagePath}</Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <ClassificationView classification={current.diff.classification ?? null} />
      </Box>

      <Box marginTop={1}>
        <Text>
          [<Text color="green">a</Text>]pprove → update baseline · [<Text color="red">r</Text>]eject
          → keep baseline · [<Text color="yellow">s</Text>]kip · [<Text>q</Text>]uit
        </Text>
      </Box>
    </Box>
  );
}
