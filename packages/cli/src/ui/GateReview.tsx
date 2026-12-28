/**
 * Ink TUI for `qaira review` (W9-T2). Walks the caller's list of
 * pending gates one at a time, surfaces a tight summary block, and
 * reports the user's decision back via `onDecide(gate, action)`.
 *
 * Mirrors the pattern of SnapshotReview (W6-T6): pure render +
 * keypress dispatcher; the orchestrator (commands/review.ts) owns
 * all DB mutation + workflow resumption. Tests bypass the TUI via
 * `decideForTests` rather than fighting ink-testing-library's
 * setRawMode no-op.
 */
import { Box, Text, useApp, useInput } from 'ink';
import React, { useState } from 'react';
import type { Gate } from '@qaira/shared';

export type GateReviewAction = 'approve' | 'reject' | 'skip';
export type GateReviewIntent =
  | { kind: 'decide'; action: GateReviewAction }
  | { kind: 'quit' }
  | { kind: 'ignore' };

export interface GateReviewProps {
  gates: Gate[];
  onDecide: (gate: Gate, action: GateReviewAction) => void;
  onExit: (reason: 'completed' | 'quit') => void;
}

/** Pure keypress mapping kept separate from Ink terminal state for stable tests. */
export function dispatchGateKeypress(input: string, ctrl = false): GateReviewIntent {
  const key = input.toLowerCase();
  if (key === 'q' || (ctrl && key === 'c')) return { kind: 'quit' };
  if (key === 'a') return { kind: 'decide', action: 'approve' };
  if (key === 'r') return { kind: 'decide', action: 'reject' };
  if (key === 's') return { kind: 'decide', action: 'skip' };
  return { kind: 'ignore' };
}

function severityColor(level: string): string {
  switch (level) {
    case 'CRITICAL':
      return 'red';
    case 'HIGH':
      return 'yellow';
    case 'MEDIUM':
      return 'cyan';
    default:
      return 'gray';
  }
}

function GatePreview({ gate }: { gate: Gate }): React.ReactElement {
  const payload = gate.payload as Record<string, unknown>;
  const summaryLines: string[] = [];
  if (gate.gateType === 'design_review') {
    if (payload['featureName']) summaryLines.push(`feature: ${String(payload['featureName'])}`);
    if (payload['suiteName']) summaryLines.push(`suite: ${String(payload['suiteName'])}`);
    if (payload['scenarioCount'])
      summaryLines.push(`scenarios: ${String(payload['scenarioCount'])}`);
  } else if (gate.gateType === 'writing_review') {
    if (payload['fileCount']) summaryLines.push(`files: ${String(payload['fileCount'])}`);
    if (payload['qairaMdSuggestionCount']) {
      summaryLines.push(`review notes: ${String(payload['qairaMdSuggestionCount'])}`);
    }
  } else if (gate.gateType === 'healing_review') {
    // A queued locator fix (`qaira fix`), shown as the exact change.
    if (payload['file']) summaryLines.push(`file: ${String(payload['file'])}`);
    if (payload['oldLocator']) summaryLines.push(`- ${String(payload['oldLocator'])}`);
    if (payload['newLocator']) summaryLines.push(`+ ${String(payload['newLocator'])}`);
  } else if (gate.gateType === 'visual_review') {
    // A pending visual diff (`qaira snapshot check`).
    if (payload['target']) summaryLines.push(`screenshot: ${String(payload['target'])}`);
    if (payload['changed']) summaryLines.push(`changed: ${String(payload['changed'])}`);
    if (payload['verdict']) summaryLines.push(`classifier: ${String(payload['verdict'])}`);
    if (payload['currentImage']) summaryLines.push(`new image: ${String(payload['currentImage'])}`);
    if (payload['diffImage']) summaryLines.push(`diff image: ${String(payload['diffImage'])}`);
  }
  return (
    <Box flexDirection="column" paddingLeft={2}>
      {summaryLines.map((l) => (
        <Text key={l} color="white">
          {l}
        </Text>
      ))}
      {payload['reasoning'] !== undefined &&
        payload['reasoning'] !== null &&
        String(payload['reasoning']).length > 0 && (
          <Box marginTop={1}>
            <Text dimColor>
              {String(payload['reasoning']).slice(0, 240)}
              {String(payload['reasoning']).length > 240 ? '…' : ''}
            </Text>
          </Box>
        )}
    </Box>
  );
}

export function GateReview(props: GateReviewProps): React.ReactElement {
  const { gates, onDecide, onExit } = props;
  const [index, setIndex] = useState(0);
  const { exit } = useApp();

  const current = gates[index];

  useInput((input, key) => {
    if (current === undefined) return;
    const intent = dispatchGateKeypress(input, key.ctrl);
    if (intent.kind === 'quit') {
      onExit('quit');
      exit();
      return;
    }
    if (intent.kind === 'decide') {
      onDecide(current, intent.action);
      next();
    }
  });

  function next(): void {
    if (index >= gates.length - 1) {
      onExit('completed');
      exit();
      return;
    }
    setIndex(index + 1);
  }

  if (gates.length === 0) {
    return (
      <Box flexDirection="column">
        <Text color="green">✓ No pending gates.</Text>
      </Box>
    );
  }
  if (current === undefined) {
    return (
      <Box flexDirection="column">
        <Text>
          Reviewing gates… ({index + 1} of {gates.length})
        </Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Box>
        <Text bold>⚠ Review: </Text>
        <Text bold color={severityColor(current.riskLevel)}>
          {current.gateType}
        </Text>
        <Text>
          {' '}
          ({index + 1}/{gates.length})
        </Text>
      </Box>
      <Box>
        <Text>
          Skill: <Text bold>{current.skillId}</Text> · Risk:{' '}
          <Text color={severityColor(current.riskLevel)}>{current.riskLevel}</Text> · Confidence:{' '}
          {current.confidence.toFixed(2)} · Action: <Text bold>{current.requiredAction}</Text>
        </Text>
      </Box>
      <Box marginTop={1}>
        <Text>Preview:</Text>
      </Box>
      <GatePreview gate={current} />
      <Box marginTop={1}>
        <Text dimColor>[a]pprove · [r]eject · [s]kip · [q]uit</Text>
      </Box>
    </Box>
  );
}
