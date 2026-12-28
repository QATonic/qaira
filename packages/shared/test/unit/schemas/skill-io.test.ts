import { describe, expect, it } from 'vitest';
import {
  Ambiguity,
  Charter,
  ClassifyResultOutput,
  CoverageNotes,
  DefectCreateOutput,
  DesignApiOutput,
  DesignSpec,
  DesignTechnique,
  DesignVisualOutput,
  DesignWebOutput,
  ExploreCharterOutput,
  Finding,
  GeneratedFile,
  HealLocatorOutput,
  LocatorFix,
  Requirement,
  RequirementRisk,
  RequirementsIntakeOutput,
  ResultClassification,
  RiskFactor,
  RiskScoreOutput,
  RunResult,
  Scenario,
  SessionNote,
  TestResult,
  VisualBaseline,
  VisualDiff,
  VisualDiffClassification,
  VisualDiffOutput,
  VisualDiffStatus,
  VisualSnapshot,
  WriteOutput,
} from '../../../src/schemas/skill-io.js';

const baseRequirement = {
  id: 'R1',
  description: 'User signs up',
  type: 'functional' as const,
  category: 'auth' as const,
  priority: 'P0' as const,
  acceptanceCriteria: ['Given a visitor, When they submit, Then account exists'],
  sourceText: 'sign up',
};

describe('Requirement', () => {
  it('accepts a valid requirement', () => {
    expect(Requirement.parse(baseRequirement).id).toBe('R1');
  });

  it('rejects empty acceptanceCriteria', () => {
    expect(() => Requirement.parse({ ...baseRequirement, acceptanceCriteria: [] })).toThrow();
  });

  it('rejects unknown category', () => {
    expect(() => Requirement.parse({ ...baseRequirement, category: 'banana' })).toThrow();
  });
});

describe('Ambiguity', () => {
  it('accepts a non-blocking ambiguity', () => {
    const a = Ambiguity.parse({
      id: 'A1',
      type: 'missing_data_constraint',
      description: 'password rules unclear',
      suggestedClarification: 'minimum length?',
      blocksWorkflow: false,
    });
    expect(a.blocksWorkflow).toBe(false);
  });

  it('rejects unknown ambiguity type', () => {
    expect(() =>
      Ambiguity.parse({
        id: 'A1',
        type: 'whatever',
        description: 'd',
        suggestedClarification: 'c',
        blocksWorkflow: false,
      }),
    ).toThrow();
  });
});

describe('RequirementsIntakeOutput', () => {
  it('requires at least one requirement', () => {
    expect(() =>
      RequirementsIntakeOutput.parse({
        requirements: [],
        ambiguities: [],
        detectedFeatureName: 'x',
        selfReportedConfidence: 0.5,
        reasoning: 'r',
      }),
    ).toThrow();
  });

  it('clamps confidence to [0,1]', () => {
    expect(() =>
      RequirementsIntakeOutput.parse({
        requirements: [baseRequirement],
        ambiguities: [],
        detectedFeatureName: 'x',
        selfReportedConfidence: 1.5,
        reasoning: 'r',
      }),
    ).toThrow();
  });
});

describe('Risk schemas', () => {
  it('accepts every risk factor', () => {
    const factors = [
      'business_critical',
      'user_data_pii',
      'financial_transaction',
      'auth_or_authz',
      'external_integration',
      'complex_state_machine',
      'concurrent_access',
      'high_change_velocity',
      'low_test_coverage_history',
      'regulatory_implication',
      'ux_visible',
      'novel_feature',
    ];
    for (const f of factors) expect(RiskFactor.parse(f)).toBe(f);
  });

  it('parses RequirementRisk', () => {
    const r = RequirementRisk.parse({
      requirementId: 'R1',
      level: 'HIGH',
      factors: ['user_data_pii'],
      rationale: 'PII handled',
    });
    expect(r.level).toBe('HIGH');
  });

  it('parses RiskScoreOutput', () => {
    const r = RiskScoreOutput.parse({
      perRequirement: [
        {
          requirementId: 'R1',
          level: 'HIGH',
          factors: [],
          rationale: 'core flow',
        },
      ],
      overallLevel: 'HIGH',
      overallRationale: 'auth touches PII',
      selfReportedConfidence: 0.8,
    });
    expect(r.overallLevel).toBe('HIGH');
  });
});

describe('Design schemas', () => {
  it('accepts every design technique', () => {
    const techniques = [
      'equivalence_partitioning',
      'boundary_value_analysis',
      'decision_table',
      'state_transition',
      'pairwise_combinatorial',
      'error_guessing',
      'exploratory_charter',
    ];
    for (const t of techniques) expect(DesignTechnique.parse(t)).toBe(t);
  });

  const validScenario = {
    id: 'S1',
    name: 'Happy signup',
    requirementIds: ['R1'],
    preconditions: ['on signup page'],
    steps: ['enter email', 'submit'],
    oracle: 'redirected to /dashboard',
    dataNeeds: ['valid email'],
    priority: 'P0' as const,
    riskLevel: 'HIGH' as const,
    testType: 'happy_path' as const,
    automationSuitability: 0.9,
    designTechnique: 'equivalence_partitioning' as const,
  };

  it('Scenario accepts notes optionally', () => {
    expect(Scenario.parse({ ...validScenario, notes: 'extra' }).notes).toBe('extra');
    expect(Scenario.parse(validScenario).notes).toBeUndefined();
  });

  it('Scenario rejects automationSuitability > 1', () => {
    expect(() => Scenario.parse({ ...validScenario, automationSuitability: 2 })).toThrow();
  });

  it('CoverageNotes parses', () => {
    const c = CoverageNotes.parse({
      requirementCoverage: [{ requirementId: 'R1', scenarioIds: ['S1'] }],
      gapsIdentified: [],
      designTechniquesUsed: ['equivalence_partitioning'],
    });
    expect(c.designTechniquesUsed).toEqual(['equivalence_partitioning']);
  });

  const validDesignSpec = {
    featureName: 'signup',
    suiteName: 'auth/signup',
    scenarios: [validScenario],
    coverageNotes: {
      requirementCoverage: [{ requirementId: 'R1', scenarioIds: ['S1'] }],
      gapsIdentified: [],
      designTechniquesUsed: ['equivalence_partitioning'],
    },
  };

  it('DesignSpec rejects empty scenarios', () => {
    expect(() => DesignSpec.parse({ ...validDesignSpec, scenarios: [] })).toThrow();
  });

  it('DesignWebOutput and DesignApiOutput share shape', () => {
    const out = {
      designSpec: validDesignSpec,
      selfReportedConfidence: 0.84,
      reasoning: 'four scenarios cover both reqs',
    };
    expect(DesignWebOutput.parse(out).selfReportedConfidence).toBe(0.84);
    expect(DesignApiOutput.parse(out).selfReportedConfidence).toBe(0.84);
  });
});

describe('Visual design + diff schemas', () => {
  const snapshot = {
    id: 'V1',
    name: 'signup-empty',
    route: '/signup',
    setupSteps: [],
    viewports: ['desktop'],
    priority: 'P1' as const,
  };

  it('VisualSnapshot defaults excludeRegions to []', () => {
    expect(VisualSnapshot.parse(snapshot).excludeRegions).toEqual([]);
  });

  it('DesignVisualOutput requires snapshots', () => {
    expect(() =>
      DesignVisualOutput.parse({
        snapshots: [],
        selfReportedConfidence: 0.5,
        reasoning: 'r',
      }),
    ).toThrow();
  });

  it('VisualDiffClassification + Output parse', () => {
    const c = {
      verdict: 'intentional' as const,
      confidence: 0.9,
      reasoning: 'header padding',
      affectedAreas: ['top'],
      suggestedAction: 'auto_update_baseline' as const,
    };
    expect(VisualDiffClassification.parse(c).verdict).toBe('intentional');
    expect(
      VisualDiffOutput.parse({ classification: c, selfReportedConfidence: 0.9 })
        .selfReportedConfidence,
    ).toBe(0.9);
  });

  it('VisualBaseline parses storage row', () => {
    const b = VisualBaseline.parse({
      id: '01B',
      snapshotId: 'V1',
      name: 'signup-empty',
      route: '/signup',
      state: null,
      viewport: 'desktop',
      imagePath: '.qaira/baselines/desktop/signup-empty.png',
      approvedAt: '2026-05-02T12:00:00Z',
      approvedBy: null,
      workflowId: '01W',
    });
    expect(b.viewport).toBe('desktop');
  });

  it('VisualDiffStatus enum + VisualDiff row', () => {
    expect(VisualDiffStatus.parse('pending')).toBe('pending');
    const d = VisualDiff.parse({
      id: '01D',
      workflowId: '01W',
      baselineId: '01B',
      currentImagePath: 'a.png',
      diffImagePath: 'b.png',
      pixelsChanged: 100,
      percentageChanged: 0.4,
      classification: null,
      status: 'pending',
      createdAt: '2026-05-02T12:00:00Z',
      resolvedAt: null,
    });
    expect(d.status).toBe('pending');
  });

  it('VisualDiff rejects percentageChanged > 100', () => {
    expect(() =>
      VisualDiff.parse({
        id: '01D',
        workflowId: '01W',
        baselineId: '01B',
        currentImagePath: 'a.png',
        diffImagePath: 'b.png',
        pixelsChanged: 100,
        percentageChanged: 150,
        classification: null,
        status: 'pending',
        createdAt: '2026-05-02T12:00:00Z',
        resolvedAt: null,
      }),
    ).toThrow();
  });
});

describe('Write schemas', () => {
  it('GeneratedFile defaults scenarioIds to []', () => {
    const f = GeneratedFile.parse({
      path: 'tests/auth/signup.spec.ts',
      contents: 'test("x", () => {});',
      kind: 'spec',
    });
    expect(f.scenarioIds).toEqual([]);
  });

  it('WriteOutput requires at least one file', () => {
    expect(() =>
      WriteOutput.parse({
        files: [],
        importsRequired: [],
        qairaMdSuggestions: [],
        selfReportedConfidence: 0.9,
        reasoning: 'r',
      }),
    ).toThrow();
  });
});

describe('Execution schemas', () => {
  it('TestResult parses with optional error', () => {
    const t = TestResult.parse({
      file: 'a.spec.ts',
      name: 'logs in',
      status: 'failed',
      durationMs: 100,
      error: { message: 'nope' },
    });
    expect(t.attachments).toEqual([]);
  });

  it('RunResult parses', () => {
    const r = RunResult.parse({
      runId: '01R',
      status: 'mixed',
      passedCount: 3,
      failedCount: 1,
      flakyCount: 0,
      skippedCount: 0,
      durationMs: 4500,
      perTest: [],
      artifactsPath: '.qaira/runs/01R',
    });
    expect(r.status).toBe('mixed');
  });
});

describe('Classify schemas', () => {
  it('ResultClassification + ClassifyResultOutput parse', () => {
    const c = ResultClassification.parse({
      category: 'real_failure',
      confidence: 0.88,
      reasoning: 'assertion failed',
      suggestedAction: 'create_defect',
      signals: ['stack trace'],
    });
    expect(
      ClassifyResultOutput.parse({ classification: c, selfReportedConfidence: 0.88 }).classification
        .category,
    ).toBe('real_failure');
  });
});

describe('Heal schemas', () => {
  it('LocatorFix defaults candidatesConsidered to []', () => {
    const f = LocatorFix.parse({
      oldLocator: '#old',
      newLocator: '#new',
      fixKind: 'selector_updated',
      confidence: 0.93,
      reasoning: 'renamed',
    });
    expect(f.candidatesConsidered).toEqual([]);
  });

  it('HealLocatorOutput parses', () => {
    const h = HealLocatorOutput.parse({
      fix: {
        oldLocator: '#a',
        newLocator: '#b',
        fixKind: 'selector_updated',
        confidence: 0.9,
        reasoning: 'r',
      },
      patchPreview: '- a\n+ b',
      applyRecommendation: 'auto_apply',
      selfReportedConfidence: 0.9,
    });
    expect(h.applyRecommendation).toBe('auto_apply');
  });
});

describe('Explore schemas', () => {
  it('Charter, SessionNote, Finding, Output parse', () => {
    const charter = Charter.parse({
      mission: 'Probe signup',
      areasToProbe: ['form'],
      oraclesToWatch: ['no 500s'],
      techniques: ['input_attack'],
      outOfScope: [],
    });
    expect(charter.techniques).toEqual(['input_attack']);

    const note = SessionNote.parse({
      timestamp: '2026-05-02T12:00:00Z',
      area: 'signup',
      observation: 'observed',
      isFinding: false,
    });
    expect(note.isFinding).toBe(false);

    const finding = Finding.parse({
      id: 'F1',
      title: 'Whitespace password accepted',
      severity: 'high',
      description: 'd',
      reproSteps: ['s1'],
      expectedBehavior: 'reject',
      actualBehavior: 'accepted',
    });
    expect(finding.attachments).toEqual([]);

    const out = ExploreCharterOutput.parse({
      charter,
      sessionNotes: [note],
      findings: [finding],
      selfReportedConfidence: 0.7,
    });
    expect(out.findings).toHaveLength(1);
  });

  it('ExploreCharterOutput drops a model-supplied durationActual (runtime measures elapsed time)', () => {
    // The single-call skill runs no browser session, so any duration the model
    // reports is invented. The schema must not carry it into the output.
    const out = ExploreCharterOutput.parse({
      charter: {
        mission: 'm',
        areasToProbe: [],
        oraclesToWatch: [],
        techniques: [],
        outOfScope: [],
      },
      sessionNotes: [{ area: 'login', observation: 'o', isFinding: false }],
      findings: [],
      durationActual: 9999,
      selfReportedConfidence: 0.5,
    });
    expect(out).not.toHaveProperty('durationActual');
    expect(out.sessionNotes[0]).not.toHaveProperty('timestamp');
  });
});

describe('Defect schemas', () => {
  it('DefectCreateOutput parses with stdout target', () => {
    const d = DefectCreateOutput.parse({
      defect: {
        title: 'Bug',
        body: 'body',
        labels: ['qaira'],
        severity: 'medium',
      },
      filed: { target: 'stdout', success: true },
      selfReportedConfidence: 0.9,
    });
    expect(d.filed.target).toBe('stdout');
  });

  it('DefectCreateOutput supports github with url+id', () => {
    const d = DefectCreateOutput.parse({
      defect: { title: 'X', body: 'y', labels: [], severity: 'low' },
      filed: {
        target: 'github',
        success: true,
        url: 'https://github.com/a/b/issues/1',
        id: '1',
      },
      selfReportedConfidence: 0.9,
    });
    expect(d.filed.url).toBe('https://github.com/a/b/issues/1');
  });
});

// Defect 3: an unsafe generated path fails validation, so the writing skill retries
// instead of the path reaching the file system.
describe('GeneratedFile path constraint', () => {
  const file = (p: string) => ({ path: p, contents: '', kind: 'spec' as const });

  it.each([
    '../../x.ts',
    '/etc/x.ts',
    'tests/../../x.ts',
    'tests/./x.ts',
    'C:/x.ts',
    'tests\\x.ts',
    '',
    'tests//x.ts',
  ])('rejects %s', (p) => {
    const r = GeneratedFile.safeParse(file(p));
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]?.message).toMatch(/relative path/i);
  });

  it.each(['tests/a.spec.ts', 'tests/user-login/LoginPage.po.ts', 'e2e/x.test.ts'])(
    'accepts %s',
    (p) => {
      expect(GeneratedFile.safeParse(file(p)).success).toBe(true);
    },
  );
});
