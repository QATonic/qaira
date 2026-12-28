# QAIOS v0.2.0 release notes (historical)

> Kept for the record. These are the notes for **QAIOS** v0.2.0 (the multi-provider release,
> published as `@qatonic_innovations/qaios`), from before the project was renamed. The text was
> later swept from "QAIOS" to "Qaira" in places. They are not the notes for Qaira 0.2.0; see
> the [changelog](../../CHANGELOG.md).

## Qaira v0.2.0 — multi-provider (Anthropic **or** OpenAI)

Qaira now runs on **OpenAI** as well as Anthropic. Set `llm.provider: openai`
in `.qaira/config.yaml`, export `OPENAI_API_KEY`, and every command — `test`,
`run`, `fix`, `explore`, `a11y`, `snapshot` — works identically. The whole
runtime stays provider-blind; skills don't know or care which model answered.

```yaml
# .qaira/config.yaml
llm:
  provider: openai # or 'anthropic' (default)
  model: gpt-4o # optional — any model the provider accepts works
```

```bash
npm i -g @qatonic_innovations/qaios   # the command was `qaios`
```

### Highlights

- **Two providers, one tool.** Anthropic (default) or OpenAI, picked by a
  single config line. Bring your own key for either. Other providers
  (Gemini, local/Ollama) are future work.
- **Any model, not just the defaults.** `llm.model` is a free-form string
  passed straight to the provider — `claude-opus-4-7`, `gpt-4o-mini`,
  `gpt-4.1`, etc. The defaults (`claude-sonnet-4-6` / `gpt-4o`) are the
  live-validated starting points.
- **Guaranteed-schema output on both.** Anthropic forced tool-use / OpenAI
  strict function calling, so generated specs and reports stay schema-valid
  regardless of provider.
- **Provider-aware everything.** `qaira doctor` checks the configured
  provider's key; cost tracking has pricing for the common models of both
  (and warns once for anything outside the table).

### Validation

Every skill was re-validated end-to-end against **live gpt-4o** — feeding the
recorded golden inputs through the real OpenAI client and asserting both
schema-validity and confidence floors. That surfaced (and fixed) two real
adapter issues that mocked tests structurally couldn't:

- OpenAI strict mode returns explicit `null` for optional fields; Qaira now
  reconciles that with its `optional` Zod schemas.
- Reused-enum JSON-Schema `$ref`s (which OpenAI strict mode rejects) are now
  inlined.

Result: 35/35 cases schema-valid, 97% clearing their confidence floor.
`design.api` also got a stronger coverage prompt and a less brittle auth
oracle (improvements that help Anthropic too).

### Upgrade

Nothing to do — **Anthropic remains the default**, so existing projects are
unchanged. To switch a project to OpenAI, add the `llm.provider` block above
and export `OPENAI_API_KEY`.

**Full diff:** `v0.1.2...v0.2.0` · **npm:** `@qatonic_innovations/qaios@0.2.0`
· **MIT**, CLI forever free.
