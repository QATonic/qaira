/**
 * Public entry to the Qaira skill registry.
 *
 * Per Architecture §6.5: adding a new skill = creating a file under
 * `src/<phase>/<id>.ts` and adding one entry to the `skills` map below.
 * The runtime loads skills from this object — new skills get audit
 * logging, validation, gates, and MCP wiring for free.
 */
import { auditA11ySkill } from './audit/a11y.js';
import { designApiSkill } from './design/api.js';
import { designVisualSkill } from './design/visual.js';
import { designWebSkill } from './design/web.js';
import { classifyResultSkill } from './execution/classify-result.js';
import { defectCreateSkill } from './execution/defect-create.js';
import { healLocatorSkill } from './execution/heal-locator.js';
import { exploreCharterSkill } from './explore/charter.js';
import { requirementsIntakeSkill } from './requirements/intake.js';
import { riskScoreSkill } from './requirements/risk-score.js';
import { visualDiffSkill } from './visual/diff.js';
import { writeApiSkill } from './writing/api.js';
import { writeWebSkill } from './writing/web.js';

export {
  API_SPEC_TRUNCATE,
  requirementsIntakeSkill,
  RequirementsIntakeInput,
  type RequirementsIntakeInput as RequirementsIntakeInputType,
} from './requirements/intake.js';

export {
  riskScoreSkill,
  RiskScoreInput,
  type RiskScoreInput as RiskScoreInputType,
} from './requirements/risk-score.js';

export {
  designWebSkill,
  DesignWebInput,
  type DesignWebInput as DesignWebInputType,
} from './design/web.js';

export {
  designApiSkill,
  DesignApiInput,
  type DesignApiInput as DesignApiInputType,
} from './design/api.js';

export {
  designVisualSkill,
  DesignVisualInput,
  DEFAULT_VISUAL_VIEWPORTS,
  type DesignVisualInput as DesignVisualInputType,
} from './design/visual.js';

export {
  writeWebSkill,
  WriteWebInput,
  HEADER_PLACEHOLDERS,
  injectGeneratedFileHeader,
  detectDisallowedImports,
  type WriteWebInput as WriteWebInputType,
} from './writing/web.js';

export {
  writeApiSkill,
  WriteApiInput,
  type WriteApiInput as WriteApiInputType,
} from './writing/api.js';

export {
  classifyResultSkill,
  ClassifyResultInput,
  type ClassifyResultInput as ClassifyResultInputType,
} from './execution/classify-result.js';

export {
  healLocatorSkill,
  HealLocatorInput,
  HEAL_LOCATOR_HTML_MAX_CHARS,
  truncateHtml,
  type HealLocatorInput as HealLocatorInputType,
} from './execution/heal-locator.js';

export {
  defectCreateSkill,
  DefectCreateInput,
  REQUIRED_DEFECT_BODY_SECTIONS,
  type DefectCreateInput as DefectCreateInputType,
} from './execution/defect-create.js';

export {
  exploreCharterSkill,
  ExploreCharterInput,
  EXPLORE_HTML_MAX_CHARS,
  type ExploreCharterInput as ExploreCharterInputType,
} from './explore/charter.js';

export {
  visualDiffSkill,
  VisualDiffInput,
  type VisualDiffInput as VisualDiffInputType,
} from './visual/diff.js';

export {
  auditA11ySkill,
  A11yAuditInput,
  A11Y_NODE_HTML_MAX_CHARS,
  type A11yAuditInput as A11yAuditInputType,
} from './audit/a11y.js';

/**
 * The skill registry — keyed by skill id (e.g. "requirements.intake").
 * The runtime / orchestrator looks up skills from here. v0.1 fills this
 * out skill-by-skill across W2-T4 → W8.
 */
export const skills = {
  'requirements.intake': requirementsIntakeSkill,
  'risk.score': riskScoreSkill,
  'design.web': designWebSkill,
  'design.api': designApiSkill,
  'design.visual': designVisualSkill,
  'write.web': writeWebSkill,
  'write.api': writeApiSkill,
  'classify.result': classifyResultSkill,
  'heal.locator': healLocatorSkill,
  'visual.diff': visualDiffSkill,
  'defect.create': defectCreateSkill,
  'explore.charter': exploreCharterSkill,
  'audit.a11y': auditA11ySkill,
} as const;

export type SkillId = keyof typeof skills;
