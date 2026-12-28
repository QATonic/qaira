import { zodToJsonSchema } from 'zod-to-json-schema';
import { QAIRA_CONFIG_VERSION, QairaConfig } from '@qaira/shared';

/** Offline editor schemas generated from the runtime configuration contract. */
export type ConfigJsonSchema = ReturnType<typeof zodToJsonSchema> & {
  $id: string;
  title: string;
  description: string;
};

export const CONFIG_SCHEMA_FILE = `config-v${QAIRA_CONFIG_VERSION}.schema.json`;
export const CONFIG_LAYER_SCHEMA_FILE = `config-layer-v${QAIRA_CONFIG_VERSION}.schema.json`;
export const CONFIG_SCHEMA_COMMENT = `# yaml-language-server: $schema=./${CONFIG_SCHEMA_FILE}\n`;

/**
 * Create self-contained Draft 7 schemas without reading config, credentials, or the network.
 * Repository files require a version; sparse organization/profile layers may omit it.
 * Unknown keys are flagged by editors even where the runtime only warns and strips them.
 * @returns Schemas keyed by the filenames shipped in dist/schemas and written by init.
 */
export function createConfigJsonSchemas(): Record<string, ConfigJsonSchema> {
  const options = { target: 'jsonSchema7', $refStrategy: 'none' } as const;
  return {
    [CONFIG_SCHEMA_FILE]: {
      ...zodToJsonSchema(QairaConfig, options),
      $id: `urn:qaira:config:${QAIRA_CONFIG_VERSION}`,
      title: `Qaira repository configuration v${QAIRA_CONFIG_VERSION}`,
      description:
        'Repository configuration. Defaults are applied at runtime; store environment variable names, never secrets. Use qaira config validate for layered and semantic diagnostics.',
    },
    [CONFIG_LAYER_SCHEMA_FILE]: {
      ...zodToJsonSchema(QairaConfig.partial(), options),
      $id: `urn:qaira:config-layer:${QAIRA_CONFIG_VERSION}`,
      title: `Qaira configuration layer v${QAIRA_CONFIG_VERSION}`,
      description:
        'Sparse organization or named-profile overrides. Version is optional; omitted values come from lower-priority layers. Arrays replace rather than merge.',
    },
  };
}
