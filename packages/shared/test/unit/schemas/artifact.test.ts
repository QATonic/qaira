import { describe, expect, it } from 'vitest';
import { Artifact, ArtifactType } from '../../../src/schemas/artifact.js';

describe('ArtifactType', () => {
  it('accepts every documented artifact type', () => {
    const types = [
      'RequirementsManifest',
      'RiskScore',
      'DesignSpec',
      'TestCaseDoc',
      'GeneratedTestFile',
      'SnapshotBaseline',
      'SnapshotDiff',
      'RunResult',
      'ResultClassification',
      'LocatorFix',
      'HealingEvidence',
      'Charter',
      'SessionNote',
      'Defect',
      'ReleaseReadiness',
    ];
    for (const t of types) expect(ArtifactType.parse(t)).toBe(t);
  });

  it('rejects unknown artifact type', () => {
    expect(() => ArtifactType.parse('Whatever')).toThrow();
  });
});

describe('Artifact', () => {
  const valid = {
    id: '01A',
    workflowId: '01W',
    skillId: 'design.web',
    type: 'DesignSpec',
    path: '.qaira/specs/01W/DesignSpec.json',
    contentHash: 'a'.repeat(64),
    confidence: 0.85,
    createdAt: '2026-05-02T12:00:00Z',
  };

  it('parses a valid artifact', () => {
    expect(Artifact.parse(valid).type).toBe('DesignSpec');
  });

  it('rejects confidence outside [0,1]', () => {
    expect(() => Artifact.parse({ ...valid, confidence: 1.1 })).toThrow();
    expect(() => Artifact.parse({ ...valid, confidence: -0.1 })).toThrow();
  });
});
