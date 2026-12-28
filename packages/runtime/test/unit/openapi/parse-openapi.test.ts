import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OpenApiParseError, parseOpenApi } from '../../../src/openapi/parse-openapi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PETSTORE_PATH = path.resolve(__dirname, '../../fixtures/openapi/petstore-mini.yaml');

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-oai-'));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('parseOpenApi — Petstore fixture (YAML)', () => {
  it('parses every method on every path into the expected endpoint count', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    // GET /pets, POST /pets, GET /pets/{petId}, DELETE /pets/{petId} → 4
    expect(result.endpoints.length).toBe(4);
  });

  it('extracts baseUrl + title + version from servers + info', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    expect(result.baseUrl).toBe('https://petstore.example.com/v1');
    expect(result.title).toBe('Petstore (mini)');
    expect(result.version).toBe('1.0.0');
  });

  it('detects authScheme=bearer from components.securitySchemes', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    expect(result.authScheme).toBe('bearer');
  });

  it('honours the empty `security: []` opt-out at the operation level', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    const listPets = result.endpoints.find((e) => e.operationId === 'listPets');
    expect(listPets).toBeDefined();
    // GET /pets has `security: []` → opt-out → authRequired=false
    expect(listPets?.authRequired).toBe(false);
  });

  it('inherits the spec-level default security when an operation does not declare one', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    // POST /pets has no operation-level security → inherits the
    // default `- bearerAuth: []`
    const createPet = result.endpoints.find((e) => e.operationId === 'createPet');
    expect(createPet?.authRequired).toBe(true);
    // DELETE /pets/{petId} same
    const deletePet = result.endpoints.find((e) => e.operationId === 'deletePet');
    expect(deletePet?.authRequired).toBe(true);
  });

  it('surfaces operation-level security when explicitly set', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    const getPet = result.endpoints.find((e) => e.operationId === 'getPet');
    expect(getPet?.authRequired).toBe(true);
  });

  it('resolves $ref schemas in request bodies (NewPet)', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    const createPet = result.endpoints.find((e) => e.operationId === 'createPet');
    expect(createPet?.requestSchema).toBeDefined();
    // NewPet has `required: [name]` and `properties.name`
    const schema = createPet?.requestSchema as Record<string, unknown>;
    expect(schema['type']).toBe('object');
    expect(schema['required']).toEqual(['name']);
    const props = schema['properties'] as Record<string, unknown>;
    expect(props['name']).toEqual({ type: 'string' });
  });

  it('resolves $ref schemas inside arrays (response 200 of GET /pets)', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    const listPets = result.endpoints.find((e) => e.operationId === 'listPets');
    const responses = listPets?.responseSchemas as Record<string, unknown>;
    expect(responses).toBeDefined();
    const success = responses['200'] as Record<string, unknown>;
    expect(success['type']).toBe('array');
    const items = success['items'] as Record<string, unknown>;
    // The Pet schema, expanded inline (not the $ref string)
    expect(items['type']).toBe('object');
    expect(items['required']).toEqual(['id', 'name']);
  });

  it('exposes responseSchemas keyed by status code (incl. "default")', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    const listPets = result.endpoints.find((e) => e.operationId === 'listPets');
    expect(listPets?.responseSchemas).toBeDefined();
    expect(Object.keys(listPets!.responseSchemas!).sort()).toEqual(['200', 'default']);
  });

  it('lists every documented status in responseStatuses, with or without a body', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    const createPet = result.endpoints.find((e) => e.operationId === 'createPet');
    // 401 has only a description: absent from responseSchemas, present here.
    expect(createPet!.responseStatuses!.sort()).toEqual(['201', '400', '401']);
  });

  it('omits responseSchemas entries for response codes without an application/json body', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    const createPet = result.endpoints.find((e) => e.operationId === 'createPet');
    // 201 + 400 have application/json bodies; 401 has only a description
    expect(Object.keys(createPet!.responseSchemas!).sort()).toEqual(['201', '400']);
    // DELETE /pets/{petId} has only a 204 with no body → no responseSchemas
    const deletePet = result.endpoints.find((e) => e.operationId === 'deletePet');
    expect(deletePet?.responseSchemas).toBeUndefined();
  });

  it('preserves operation summary + tags + operationId verbatim', () => {
    const result = parseOpenApi(PETSTORE_PATH);
    const getPet = result.endpoints.find((e) => e.operationId === 'getPet');
    expect(getPet?.summary).toBe('Get a pet by id');
    expect(getPet?.tags).toEqual(['pets']);
  });
});

describe('parseOpenApi — JSON specs', () => {
  it('auto-detects JSON by file extension and parses', () => {
    const spec = {
      openapi: '3.0.3',
      info: { title: 'JSON spec', version: '0.0.1' },
      paths: {
        '/ping': {
          get: {
            operationId: 'ping',
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const file = path.join(tmpDir, 'spec.json');
    writeFileSync(file, JSON.stringify(spec));
    const result = parseOpenApi(file);
    expect(result.endpoints.length).toBe(1);
    expect(result.endpoints[0]?.operationId).toBe('ping');
    expect(result.title).toBe('JSON spec');
  });

  it('auto-detects JSON by content even when the extension says .yaml', () => {
    const file = path.join(tmpDir, 'spec.yaml');
    writeFileSync(
      file,
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'mislabelled', version: '1' },
        paths: { '/ping': { get: { responses: { '200': { description: 'OK' } } } } },
      }),
    );
    expect(() => parseOpenApi(file)).not.toThrow();
  });
});

describe('parseOpenApi — auth scheme detection', () => {
  function specWithAuth(scheme: Record<string, unknown>): string {
    const file = path.join(tmpDir, 'auth.yaml');
    writeFileSync(
      file,
      `openapi: 3.0.3
info: { title: t, version: '1' }
paths:
  /x:
    get:
      responses:
        '200':
          description: ok
components:
  securitySchemes:
    auth: ${JSON.stringify(scheme)}
`,
    );
    return file;
  }

  it('http+bearer → "bearer"', () => {
    expect(parseOpenApi(specWithAuth({ type: 'http', scheme: 'bearer' })).authScheme).toBe(
      'bearer',
    );
  });
  it('http+basic → "basic"', () => {
    expect(parseOpenApi(specWithAuth({ type: 'http', scheme: 'basic' })).authScheme).toBe('basic');
  });
  it('apiKey → "api_key"', () => {
    expect(
      parseOpenApi(specWithAuth({ type: 'apiKey', name: 'X-API-Key', in: 'header' })).authScheme,
    ).toBe('api_key');
  });
  it('oauth2 → "oauth2"', () => {
    expect(parseOpenApi(specWithAuth({ type: 'oauth2', flows: {} })).authScheme).toBe('oauth2');
  });
  it('http+digest → "custom" (unrecognized http scheme)', () => {
    expect(parseOpenApi(specWithAuth({ type: 'http', scheme: 'digest' })).authScheme).toBe(
      'custom',
    );
  });
  it('no securitySchemes → "none"', () => {
    const file = path.join(tmpDir, 'noauth.yaml');
    writeFileSync(
      file,
      `openapi: 3.0.3
info: { title: t, version: '1' }
paths:
  /x:
    get:
      responses:
        '200':
          description: ok
`,
    );
    expect(parseOpenApi(file).authScheme).toBe('none');
  });
});

describe('parseOpenApi — error paths', () => {
  it('throws spec_not_found when the file does not exist', () => {
    expect(() => parseOpenApi(path.join(tmpDir, 'missing.yaml'))).toThrow(OpenApiParseError);
    try {
      parseOpenApi(path.join(tmpDir, 'missing.yaml'));
    } catch (err) {
      expect((err as OpenApiParseError).code).toBe('qaira.openapi.spec_not_found');
    }
  });

  it('throws not_a_file when given a directory path', () => {
    try {
      parseOpenApi(tmpDir);
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as OpenApiParseError).code).toBe('qaira.openapi.not_a_file');
    }
  });

  it('throws parse_failed on malformed YAML', () => {
    const file = path.join(tmpDir, 'bad.yaml');
    writeFileSync(file, 'this is: not\n  : valid: yaml: at\n all  []');
    try {
      parseOpenApi(file);
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as OpenApiParseError).code).toBe('qaira.openapi.parse_failed');
    }
  });

  it('throws no_paths when the doc lacks a paths object', () => {
    const file = path.join(tmpDir, 'no-paths.yaml');
    writeFileSync(file, 'openapi: 3.0.3\ninfo: { title: t, version: "1" }\n');
    try {
      parseOpenApi(file);
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as OpenApiParseError).code).toBe('qaira.openapi.no_paths');
    }
  });

  it('throws malformed when the doc is a top-level array', () => {
    const file = path.join(tmpDir, 'arr.json');
    writeFileSync(file, '[]');
    try {
      parseOpenApi(file);
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as OpenApiParseError).code).toBe('qaira.openapi.malformed');
    }
  });
});

describe('parseOpenApi — robustness', () => {
  it('skips unknown HTTP-method-shaped keys (e.g. summary, parameters at path level)', () => {
    const file = path.join(tmpDir, 'mixed.yaml');
    writeFileSync(
      file,
      `openapi: 3.0.3
info: { title: t, version: '1' }
paths:
  /x:
    summary: Path-level summary (not a method)
    parameters: []
    get:
      operationId: realOp
      responses:
        '200': { description: ok }
`,
    );
    const result = parseOpenApi(file);
    expect(result.endpoints.length).toBe(1);
    expect(result.endpoints[0]?.operationId).toBe('realOp');
  });

  it('preserves an unresolvable $ref as the {$ref: …} shape rather than throwing', () => {
    const file = path.join(tmpDir, 'broken-ref.yaml');
    writeFileSync(
      file,
      `openapi: 3.0.3
info: { title: t, version: '1' }
paths:
  /x:
    post:
      requestBody:
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/MissingType'
      responses:
        '201': { description: created }
`,
    );
    const result = parseOpenApi(file);
    expect(result.endpoints[0]?.requestSchema).toEqual({
      $ref: '#/components/schemas/MissingType',
    });
  });
});
