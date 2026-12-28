/**
 * Conform a JSON Schema (as produced by `zod-to-json-schema`) to the subset
 * OpenAI accepts for **strict** function calling (`strict: true`).
 *
 * OpenAI's structured-outputs / strict-tools mode guarantees the model's
 * arguments match the schema — but only for a constrained schema subset:
 *
 *   1. Every object must set `additionalProperties: false`.
 *   2. Every key in `properties` must appear in `required`. "Optional" is
 *      expressed by making the value nullable (`type: ["T","null"]`), NOT by
 *      omitting it from `required`.
 *   3. A handful of validation keywords are unsupported and must be removed
 *      (`minLength`, `maxLength`, `pattern`, `format`, `minimum`, `maximum`,
 *      `exclusiveMinimum`/`Maximum`, `multipleOf`, `default`, `$schema`, …).
 *
 * We strip the unsupported keywords (Zod still validates the *real*
 * constraints after the model answers — the runner re-parses with the Zod
 * schema), promote every optional property to nullable, and recurse through
 * objects / arrays / combinators.
 *
 * This is adapter-local: it does NOT touch the Zod schemas or the Anthropic
 * path. Anthropic's tool-use is lenient and takes the raw JSON Schema as-is.
 *
 * @see https://platform.openai.com/docs/guides/function-calling (strict mode)
 */

type JsonSchema = Record<string, unknown>;

/** Keywords OpenAI strict mode rejects or ignores — removed wholesale. */
const UNSUPPORTED_KEYWORDS = new Set<string>([
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'default',
  '$schema',
  'patternProperties',
]);

function isPlainObject(v: unknown): v is JsonSchema {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Make a schema node's `type` accept null in addition to its base type(s). */
function makeNullable(node: JsonSchema): JsonSchema {
  const t = node['type'];
  if (typeof t === 'string') {
    if (t === 'null') return node;
    return { ...node, type: [t, 'null'] };
  }
  if (Array.isArray(t)) {
    return t.includes('null') ? node : { ...node, type: [...t, 'null'] };
  }
  // No `type` (e.g. an enum-only or $ref node) — wrap via anyOf with null.
  return { anyOf: [node, { type: 'null' }] };
}

/** Resolve a `#/a/b/c` JSON-Pointer ref against the root schema. */
function resolveRef(ref: string, root: JsonSchema): JsonSchema | undefined {
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = root;
  for (const part of parts) {
    if (!isPlainObject(cur) && !Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return isPlainObject(cur) ? cur : undefined;
}

/**
 * Inline every internal `$ref` against the root schema. `zod-to-json-schema`
 * emits a `$ref` when an enum/object is reused (e.g. design.web's
 * `designTechnique` enum) — and points it at a NESTED location. OpenAI strict
 * mode only allows `$ref` to top-level `$defs`, so it rejects the nested ref
 * with "reference can only point to definitions defined at the top level".
 * Inlining sidesteps the restriction entirely. A `seen` set breaks any
 * recursive-ref cycle (a ref already being expanded is left as-is).
 */
function inlineRefs(node: unknown, root: JsonSchema, seen: Set<string>): unknown {
  if (Array.isArray(node)) return node.map((n) => inlineRefs(n, root, seen));
  if (!isPlainObject(node)) return node;
  const ref = node['$ref'];
  if (typeof ref === 'string') {
    if (seen.has(ref)) return { ...node }; // cycle guard — leave as-is
    const target = resolveRef(ref, root);
    if (target !== undefined) {
      const next = new Set(seen).add(ref);
      // Merge any sibling keywords (rare) over the resolved target.
      const { $ref: _drop, ...siblings } = node;
      const inlined = inlineRefs(target, root, next) as JsonSchema;
      return { ...inlined, ...siblings };
    }
  }
  const out: JsonSchema = {};
  for (const [k, v] of Object.entries(node)) out[k] = inlineRefs(v, root, seen);
  return out;
}

/**
 * Recursively rewrite a JSON Schema into OpenAI strict-mode-compatible form.
 * Returns a new object; the input is not mutated.
 */
export function openaiStrictify(schema: unknown): JsonSchema {
  if (!isPlainObject(schema)) return schema as JsonSchema;
  // First inline any internal $ref (OpenAI strict mode rejects nested refs),
  // then run the strict transform on the ref-free tree.
  return strictifyNode(inlineRefs(schema, schema, new Set()) as JsonSchema);
}

function strictifyNode(schema: unknown): JsonSchema {
  if (!isPlainObject(schema)) return schema as JsonSchema;

  const out: JsonSchema = {};

  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED_KEYWORDS.has(key)) continue;

    if (key === 'properties' && isPlainObject(value)) {
      const props: JsonSchema = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = strictifyNode(propSchema);
      }
      out['properties'] = props;
      continue;
    }

    if (key === 'items') {
      out['items'] = Array.isArray(value)
        ? value.map((v) => strictifyNode(v))
        : strictifyNode(value);
      continue;
    }

    if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map((v) => strictifyNode(v));
      continue;
    }

    // Carry other keywords through unchanged (type, enum, const, description, …).
    out[key] = value;
  }

  // Object-level strict-mode rules: every property required + no extra keys.
  if (out['type'] === 'object' && isPlainObject(out['properties'])) {
    const props = out['properties'];
    const originalRequired = new Set(
      Array.isArray(schema['required']) ? (schema['required'] as string[]) : [],
    );
    const allKeys = Object.keys(props);
    // A property that wasn't in the original `required` is optional → make it
    // nullable so strict mode can still mark it required.
    for (const k of allKeys) {
      if (!originalRequired.has(k)) {
        props[k] = makeNullable(props[k] as JsonSchema);
      }
    }
    out['required'] = allKeys;
    out['additionalProperties'] = false;
  }

  return out;
}

/** True when some object node in a strictified schema has no `properties` (a free-form map). */
function hasOpenMap(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasOpenMap);
  if (!isPlainObject(node)) return false;
  const t = node['type'];
  const isObject = t === 'object' || (Array.isArray(t) && t.includes('object'));
  if (isObject && !isPlainObject(node['properties'])) return true;
  return Object.values(node).some(hasOpenMap);
}

/**
 * The `parameters` and `strict` flag for one OpenAI function definition.
 *
 * Strict mode is used whenever the schema fits it. It cannot express a
 * free-form map (a Zod `record`, e.g. the agent's `http_get` headers): OpenAI
 * rejects the whole request with "object schema must define properties"
 * (live benchmark, 2026-11-30). Such a tool is sent non-strict instead, with
 * its refs inlined; the tool's Zod schema still validates the arguments
 * before it runs.
 *
 * @param schema - The tool's JSON Schema.
 * @returns The schema to send and whether to set `strict: true`.
 */
export function openaiFunctionSchema(schema: unknown): {
  parameters: JsonSchema;
  strict: boolean;
} {
  const strict = openaiStrictify(schema);
  if (!hasOpenMap(strict)) return { parameters: strict, strict: true };
  if (!isPlainObject(schema)) return { parameters: schema as JsonSchema, strict: false };
  const { $schema: _drop, ...rest } = inlineRefs(schema, schema, new Set()) as JsonSchema;
  return { parameters: rest, strict: false };
}

/**
 * Keywords Anthropic strict tool use rejects ("For 'number' type, properties
 * maximum, minimum are not supported"). Removed from the copy sent to the
 * model; the runner's Zod schema still enforces them on the answer.
 */
const ANTHROPIC_UNSUPPORTED_KEYWORDS = new Set<string>([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
]);

/**
 * Conform a JSON Schema to Anthropic **strict** tool use (`strict: true`),
 * which guarantees the tool input matches it. Used for models that cannot be
 * forced to call the tool (Claude Sonnet 5.5, Opus 5.5, Fable 5.1): without it
 * they sometimes send a nested object as a JSON string (live run, 2026-10-22).
 * Internal `$ref`s are inlined, unsupported keywords dropped, and objects
 * closed with `additionalProperties: false`. Every skill schema was accepted
 * by the API in this form.
 */
export function anthropicStrictify(schema: unknown): JsonSchema {
  if (!isPlainObject(schema)) return schema as JsonSchema;
  return anthropicNode(inlineRefs(schema, schema, new Set())) as JsonSchema;
}

function anthropicNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(anthropicNode);
  if (!isPlainObject(node)) return node;
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(node)) {
    if (ANTHROPIC_UNSUPPORTED_KEYWORDS.has(key)) continue;
    // `properties` maps names to schemas: a property may be called "minimum".
    out[key] =
      key === 'properties' && isPlainObject(value)
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, anthropicNode(v)]))
        : anthropicNode(value);
  }
  if (out['type'] === 'object' && out['additionalProperties'] === undefined) {
    out['additionalProperties'] = false;
  }
  return out;
}
