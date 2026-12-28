# Configuration schemas and editor completion

Qaira generates two self-contained JSON Schema Draft 7 files from its runtime
`QairaConfig` Zod contract. Schema version **1** is independent of the CLI release version.
The CLI package ships them since v0.6.0.

| Schema                                                             | Use                                                                            |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| [config-v1.schema.json](schemas/config-v1.schema.json)             | `.qaira/config.yaml`; requires `version: 1`.                                   |
| [config-layer-v1.schema.json](schemas/config-layer-v1.schema.json) | Organization config and `.qaira/profiles/<name>.yaml`; version may be omitted. |

Both describe supported keys, enums, defaults, and numeric bounds. Sparse layers inherit
omitted settings; arrays replace lower-priority arrays. Schema defaults are editor hints,
not a substitute for runtime layer resolution.

## New projects

After `qaira init`, both schemas live in `.qaira/`. The generated config starts with:

```yaml
# yaml-language-server: $schema=./config-v1.schema.json
version: 1
mode: LITE
```

Use an editor configured with YAML Language Server, such as VS Code with its YAML
extension. It provides schema-based completion, diagnostics, and description hovers;
modeline paths resolve relative to the YAML file. See the
[upstream association guide](https://github.com/redhat-developer/yaml-language-server#associating-schemas).
Qaira neither installs an extension nor changes editor settings. The schema files have
no external references and can be used offline. Commit them alongside your config.
`qaira config set` preserves an existing YAML Language Server schema modeline.

For `.qaira/profiles/ci.yaml`, use the sparse-layer schema:

```yaml
# yaml-language-server: $schema=../config-layer-v1.schema.json
testing:
  testDir: tests/ci
```

For organization configs stored elsewhere, adjust the relative path or copy the layer
schema next to the file.

## Existing projects

Copy the two files from this checkout's `docs/schemas/`, or from an installed supporting
package's `node_modules/qaira/dist/schemas/`, into `.qaira/` after
reviewing any existing copies. Add the modeline above to the existing YAML config.
Do **not** run `init --force` just to add schemas: it replaces the existing `.qaira/`
directory, including the workflow database.

Use a comment, not a top-level `$schema` key (that is not a Qaira config field).
Editors flag unknown/legacy keys more strictly than the runtime, which can warn and
normalize them. Preview `qaira config migrate` for legacy keys or missing versions;
use `--write` only after reviewing its backup-backed plan.

Run `qaira config validate` for effective configuration diagnostics across all layers,
including ignored settings and conflicts. JSON Schema cannot express these precedence
rules or prove provider access. Store environment variable **names**, never API keys or
private-key material; schema generation never reads environment credential values.

## Maintaining the contract

Edit `packages/shared/src/schemas/config.ts`, including field descriptions, then run:

```bash
pnpm build          # emits packaged dist/schemas from the same generator used by init
pnpm schemas:write  # refreshes the tracked docs/schemas copies
pnpm format
pnpm schemas:check  # checks semantic drift without changing files
pnpm --filter qaira test
```

Do not hand-edit generated JSON. CI checks drift on every platform; unit tests cover
version requirements, sparse layers, enums, bounds, descriptions, and secret exclusion.
The packaged-install smoke test compares installed, initialized, and documented schemas
and checks the modeline survives `config set`.
