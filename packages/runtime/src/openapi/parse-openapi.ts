import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parse as yamlParse } from 'yaml';

/**
 * Subset of an OpenAPI 3.x spec we care about. We never validate the
 * spec itself against the formal OpenAPI schema — `parseOpenApi` is
 * permissive on input and strict on output: anything we don't
 * understand we drop, anything malformed gets a structured error.
 *
 * The output shape (`ParsedEndpoint`) is the contract the design.api
 * skill consumes (DataSchemas §2.5 / SkillPromptLibrary §4 input).
 * Keeping that shape stable here means the skill never sees the raw
 * OpenAPI structure.
 */
export interface ParsedEndpoint {
  /** Path string as written in the spec (e.g. `/pet/{petId}`). */
  path: string;
  /** HTTP method, upper-cased. */
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
  /** Operation id from the spec (omitted when missing). */
  operationId?: string;
  /** Short summary from the spec (omitted when missing). */
  summary?: string;
  /** Inline JSON schema for the request body (resolved $refs), if any. */
  requestSchema?: unknown;
  /** Inline JSON schemas keyed by status code (e.g. "200", "default"). */
  responseSchemas?: Record<string, unknown>;
  /**
   * Every documented response status (e.g. "200", "404", "default"), with or
   * without a body. `responseSchemas` keeps only those with a JSON schema, so
   * without this a documented `404: Not found` was invisible to design.api,
   * which could not tell a documented error from an invented one.
   */
  responseStatuses?: string[];
  /**
   * True iff this operation has any non-empty `security` requirement
   * (or inherits a non-empty default from the spec). An empty array
   * (`security: []`) explicitly opts out and returns false.
   */
  authRequired: boolean;
  /** Tag list from the spec, defaulted to []. */
  tags: string[];
}

export interface ParseOpenApiResult {
  /** Base URL inferred from `servers[0].url` (or '' when absent). */
  baseUrl: string;
  /**
   * Auth scheme inferred from `components.securitySchemes`. Picks the
   * first scheme. Maps to design.api's enum. Defaults to `'none'` when
   * the spec has no security or no parsable scheme.
   */
  authScheme: 'none' | 'bearer' | 'basic' | 'api_key' | 'oauth2' | 'custom';
  /** Spec title (`info.title`), defaults to ''. */
  title: string;
  /** Spec version (`info.version`), defaults to ''. */
  version: string;
  /** All operations across all paths, in source order. */
  endpoints: ParsedEndpoint[];
}

export class OpenApiParseError extends Error {
  readonly code: string;
  override readonly cause?: unknown;
  constructor(code: string, message: string, opts: { cause?: unknown } = {}) {
    super(message);
    this.name = 'OpenApiParseError';
    this.code = code;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const);

/**
 * Parse an OpenAPI 3.x spec from a file path. JSON or YAML is
 * auto-detected by extension and content. URLs are NOT supported in
 * v0.1 (the BuildPlan W7-T1 explicitly defers them).
 *
 * Throws `OpenApiParseError` on:
 *   - file not found / unreadable
 *   - YAML/JSON parse failure
 *   - missing `paths` (the spec is structurally not an OpenAPI doc)
 *
 * Does NOT throw on:
 *   - unknown methods (skipped)
 *   - unresolvable $refs (preserved as-is — the skill can still see
 *     the unresolved pointer, which is information-rich enough for
 *     test design)
 *
 * The implementation is deliberately small (~150 lines) and avoids
 * pulling in `@apidevtools/swagger-parser` for its heavy CJS tree.
 * If we need richer behaviour later (external $ref bundling, full
 * spec validation, openapi 2.0 support) we can revisit.
 */
export function parseOpenApi(specPath: string): ParseOpenApiResult {
  const abs = path.resolve(specPath);
  if (!existsSync(abs)) {
    throw new OpenApiParseError('qaira.openapi.spec_not_found', `OpenAPI spec not found at ${abs}`);
  }
  let stat;
  try {
    stat = statSync(abs);
  } catch (err) {
    throw new OpenApiParseError(
      'qaira.openapi.stat_failed',
      `failed to stat ${abs}: ${(err as Error).message}`,
      { cause: err },
    );
  }
  if (!stat.isFile()) {
    throw new OpenApiParseError('qaira.openapi.not_a_file', `${abs} is not a file`);
  }

  const raw = readFileSync(abs, 'utf-8');
  const looksLikeJson = abs.endsWith('.json') || raw.trimStart().startsWith('{');
  let doc: unknown;
  try {
    doc = looksLikeJson ? (JSON.parse(raw) as unknown) : (yamlParse(raw) as unknown);
  } catch (err) {
    throw new OpenApiParseError(
      'qaira.openapi.parse_failed',
      `failed to parse OpenAPI spec at ${abs}: ${(err as Error).message}`,
      { cause: err },
    );
  }
  if (!isRecord(doc)) {
    throw new OpenApiParseError(
      'qaira.openapi.malformed',
      `OpenAPI spec at ${abs} is not a JSON/YAML object`,
    );
  }

  const paths = doc['paths'];
  if (!isRecord(paths)) {
    throw new OpenApiParseError(
      'qaira.openapi.no_paths',
      `OpenAPI spec at ${abs} has no \`paths\` object — is this a valid OpenAPI 3.x doc?`,
    );
  }

  const info = isRecord(doc['info']) ? doc['info'] : {};
  const servers = Array.isArray(doc['servers']) ? doc['servers'] : [];
  const firstServer = isRecord(servers[0]) ? servers[0] : null;
  const baseUrl = typeof firstServer?.['url'] === 'string' ? firstServer['url'] : '';

  // Default security applies to operations that don't declare their own
  // (OpenAPI 3 §4.7.2). An empty array opts out at any level.
  const defaultSecurity = Array.isArray(doc['security']) ? doc['security'] : null;

  const components = isRecord(doc['components']) ? doc['components'] : {};
  const authScheme = pickAuthScheme(components);

  const endpoints: ParsedEndpoint[] = [];
  for (const [pathKey, pathItem] of Object.entries(paths)) {
    if (!isRecord(pathItem)) continue;
    for (const [methodKey, operation] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.has(methodKey as typeof HTTP_METHODS extends Set<infer T> ? T : never)) {
        continue;
      }
      if (!isRecord(operation)) continue;

      const operationSecurity = Array.isArray(operation['security']) ? operation['security'] : null;
      const securityToUse = operationSecurity ?? defaultSecurity ?? [];
      // OpenAPI: a non-empty security array means at least one scheme
      // is required; an empty array explicitly opts out.
      const authRequired =
        securityToUse.length > 0 &&
        securityToUse.some((entry) => isRecord(entry) && Object.keys(entry).length > 0);

      const tags = Array.isArray(operation['tags'])
        ? (operation['tags'].filter((t) => typeof t === 'string') as string[])
        : [];

      const requestSchema = extractRequestSchema(operation, doc);
      const responseSchemas = extractResponseSchemas(operation, doc);
      const responses = operation['responses'];
      const responseStatuses = isRecord(responses) ? Object.keys(responses) : [];

      const endpoint: ParsedEndpoint = {
        path: pathKey,
        method: methodKey.toUpperCase() as ParsedEndpoint['method'],
        authRequired,
        tags,
      };
      if (typeof operation['operationId'] === 'string') {
        endpoint.operationId = operation['operationId'];
      }
      if (typeof operation['summary'] === 'string') {
        endpoint.summary = operation['summary'];
      }
      if (requestSchema !== undefined) endpoint.requestSchema = requestSchema;
      if (responseStatuses.length > 0) endpoint.responseStatuses = responseStatuses;
      if (responseSchemas !== undefined && Object.keys(responseSchemas).length > 0) {
        endpoint.responseSchemas = responseSchemas;
      }
      endpoints.push(endpoint);
    }
  }

  return {
    baseUrl,
    authScheme,
    title: typeof info['title'] === 'string' ? info['title'] : '',
    version: typeof info['version'] === 'string' ? info['version'] : '',
    endpoints,
  };
}

// ── Helpers ────────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Resolve a JSON-pointer ref (`#/components/schemas/Pet`) within the
 * spec. Returns the resolved object on success, or the original ref
 * object when unresolvable — the skill can still see the pointer
 * string, which is more informative than a hard error here.
 *
 * Ref cycles are not followed: if a $ref's target itself contains
 * a $ref we leave it alone (one hop). v0.1 specs we expect to see
 * (Petstore, basic CRUD) don't need deeper resolution.
 */
function resolveRef(refValue: string, doc: unknown, depth = 0): unknown {
  if (depth > 4) return { $ref: refValue }; // cycle guard
  if (!refValue.startsWith('#/')) return { $ref: refValue }; // external refs unsupported
  const segments = refValue
    .slice(2)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cursor: unknown = doc;
  for (const seg of segments) {
    if (!isRecord(cursor)) return { $ref: refValue };
    cursor = cursor[seg];
    if (cursor === undefined) return { $ref: refValue };
  }
  // One-hop: if the target itself is a $ref, resolve once more.
  if (isRecord(cursor) && typeof cursor['$ref'] === 'string') {
    return resolveRef(cursor['$ref'], doc, depth + 1);
  }
  return cursor;
}

/**
 * Walk an arbitrary JSON-Schema-shaped value, replacing any `$ref`
 * objects with their resolved targets. Pure (does not mutate input).
 * Bounded to a small depth to avoid pathological cycles.
 */
function resolveRefsDeep(value: unknown, doc: unknown, depth = 0): unknown {
  if (depth > 8) return value;
  if (Array.isArray(value)) return value.map((v) => resolveRefsDeep(v, doc, depth + 1));
  if (!isRecord(value)) return value;
  if (typeof value['$ref'] === 'string') {
    const resolved = resolveRef(value['$ref'], doc);
    return resolveRefsDeep(resolved, doc, depth + 1);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = resolveRefsDeep(v, doc, depth + 1);
  }
  return out;
}

function extractRequestSchema(
  operation: Record<string, unknown>,
  doc: unknown,
): unknown | undefined {
  const requestBody = operation['requestBody'];
  if (!isRecord(requestBody)) return undefined;
  const content = requestBody['content'];
  if (!isRecord(content)) return undefined;
  // Prefer application/json; fall back to the first content type.
  const json = content['application/json'];
  const first = isRecord(json)
    ? json
    : (Object.values(content).find((c) => isRecord(c)) as unknown);
  if (!isRecord(first)) return undefined;
  const schema = first['schema'];
  if (schema === undefined) return undefined;
  return resolveRefsDeep(schema, doc);
}

function extractResponseSchemas(
  operation: Record<string, unknown>,
  doc: unknown,
): Record<string, unknown> | undefined {
  const responses = operation['responses'];
  if (!isRecord(responses)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [code, response] of Object.entries(responses)) {
    if (!isRecord(response)) continue;
    const content = response['content'];
    if (!isRecord(content)) continue;
    const json = content['application/json'];
    const first = isRecord(json)
      ? json
      : (Object.values(content).find((c) => isRecord(c)) as unknown);
    if (!isRecord(first)) continue;
    const schema = first['schema'];
    if (schema === undefined) continue;
    out[code] = resolveRefsDeep(schema, doc);
  }
  return out;
}

function pickAuthScheme(components: Record<string, unknown>): ParseOpenApiResult['authScheme'] {
  const schemes = components['securitySchemes'];
  if (!isRecord(schemes)) return 'none';
  const first = Object.values(schemes).find((s) => isRecord(s));
  if (!isRecord(first)) return 'none';
  const type = first['type'];
  if (typeof type !== 'string') return 'none';
  if (type === 'http') {
    const scheme = typeof first['scheme'] === 'string' ? first['scheme'].toLowerCase() : '';
    if (scheme === 'bearer') return 'bearer';
    if (scheme === 'basic') return 'basic';
    return 'custom';
  }
  if (type === 'apiKey') return 'api_key';
  if (type === 'oauth2') return 'oauth2';
  if (type === 'openIdConnect') return 'oauth2';
  return 'custom';
}
