import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QAIRA_CONFIG_VERSION, QairaConfig } from '@qaira/shared';
import {
  CONFIG_LAYER_SCHEMA_FILE,
  CONFIG_SCHEMA_FILE,
  createConfigJsonSchemas,
} from '../../src/config-schema.js';

// Structural contracts, not a second validator: Zod remains the runtime validator.
type SchemaNode = {
  properties: Record<string, SchemaNode>;
  required?: string[];
  default?: unknown;
  description?: string;
};

function configSchema(name = CONFIG_SCHEMA_FILE): SchemaNode {
  return createConfigJsonSchemas()[name] as unknown as SchemaNode;
}

afterEach(() => vi.unstubAllEnvs());

describe('configuration editor schemas', () => {
  it.each([CONFIG_SCHEMA_FILE, CONFIG_LAYER_SCHEMA_FILE])(
    '%s matches the published artifact and has no external references',
    (name) => {
      const generated = createConfigJsonSchemas()[name];
      const published = JSON.parse(
        readFileSync(new URL(`../../../../docs/schemas/${name}`, import.meta.url), 'utf8'),
      );
      expect(generated).toEqual(published);
      expect(generated).toMatchObject({
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        additionalProperties: false,
      });
      expect(JSON.stringify(generated)).not.toContain('"$ref"');
      expect(Object.keys(configSchema(name).properties)).toEqual(Object.keys(QairaConfig.shape));
    },
  );

  it('requires the current version only in repository configs', () => {
    expect(configSchema().required).toEqual(['version']);
    expect(configSchema(CONFIG_LAYER_SCHEMA_FILE).required ?? []).toEqual([]);
    for (const schema of Object.values(createConfigJsonSchemas())) {
      expect(schema).toMatchObject({ properties: { version: { const: QAIRA_CONFIG_VERSION } } });
    }
    expect(QairaConfig.safeParse({}).success).toBe(false);
    expect(QairaConfig.partial().safeParse({ testing: { testDir: 'e2e' } }).success).toBe(true);
  });

  it('retains sparse nested overrides, enums, defaults, and typo diagnostics', () => {
    const full = configSchema();
    const layer = configSchema(CONFIG_LAYER_SCHEMA_FILE);
    expect(full.properties['mode']).toMatchObject({
      enum: ['LITE', 'FULL', 'TRUST'],
      default: 'LITE',
    });
    expect(full.properties['llm']).toMatchObject({
      additionalProperties: false,
      properties: { provider: { enum: ['anthropic', 'openai'], default: 'anthropic' } },
    });
    expect(layer.properties['testing']).toEqual(full.properties['testing']);
    expect(layer.properties['testing']?.required ?? []).toEqual([]);
    expect(full.properties['testing']?.properties['locatorPreference']).toMatchObject({
      type: 'array',
      items: { type: 'string' },
      default: ['data-testid', 'role', 'text'],
    });
    expect(full.properties['app']).toMatchObject({
      properties: { baseUrl: { type: 'string', format: 'uri' } },
    });
  });

  it('retains numeric bounds and required viewport fields', () => {
    const fields = configSchema().properties;
    expect(fields['llm']?.properties['maxLlmCallsPerWorkflow']).toMatchObject({
      type: 'integer',
      exclusiveMinimum: 0,
      default: 20,
    });
    expect(fields['llm']?.properties['maxRetriesPerSkill']).toMatchObject({
      type: 'integer',
      minimum: 0,
      default: 2,
    });
    expect(fields['visual']?.properties['autoApprovePercentile']).toMatchObject({
      minimum: 0,
      maximum: 1,
      default: 0.85,
    });
    expect(fields['visual']?.properties['viewports']).toMatchObject({
      items: {
        required: ['name', 'width', 'height'],
        properties: { name: { minLength: 1 }, width: { type: 'integer', exclusiveMinimum: 0 } },
      },
    });
  });

  it('includes actionable descriptions without claiming ignored fields work', () => {
    const fields = configSchema().properties;
    expect(fields['llm']?.properties['apiKeyEnv']?.description).toContain('never the key itself');
    expect(fields['llm']?.properties['models']?.description).toContain('ignored');
    // Defect 9f: no telemetry field until telemetry exists.
    expect(fields['telemetry']).toBeUndefined();
    expect(fields['evidence']?.properties['signing']).toMatchObject({
      additionalProperties: false,
      properties: {
        privateKeyEnv: { minLength: 1, default: 'QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY' },
      },
    });
  });

  it('is deterministic and never embeds environment credentials', () => {
    const before = createConfigJsonSchemas();
    vi.stubEnv('ANTHROPIC_API_KEY', 'schema-secret-api-sentinel');
    vi.stubEnv('QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY', 'schema-secret-pem-sentinel');
    const after = createConfigJsonSchemas();
    expect(after).toEqual(before);
    expect(JSON.stringify(after)).not.toContain('schema-secret');
  });
});
