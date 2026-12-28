# Compatibility Policy

Qaira is pre-1.0 software. Minor releases may change commands or internal APIs; patch
releases are intended to remain compatible within their minor line.

## Stable surfaces

- Published packages follow semantic versioning.
- SQLite migrations are forward-only and preserve existing project data.
- Configuration schema version `1` remains readable throughout the v0.x series.
- Documented exit-code meanings remain stable within a minor release.
- CLI protocol schema `1.x` follows the additive compatibility rules in
  [`json-output.md`](json-output.md); breaking record changes require a new protocol major.
- Runtime and plugin TypeScript APIs are internal unless explicitly documented.

## Deprecation

User-facing commands and configuration keys receive a warning for at least one minor
release before removal, except when an urgent security or data-integrity issue requires
immediate action. Release notes must name the replacement and planned removal version.

The current `test`, `run`, and `fix` command aliases remain supported until the unified
execution model is available and a removal window is announced.
