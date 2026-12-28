# Evidence Bundle v1

Qaira v0.6 introduces a portable directory format for one workflow's evidence. Export
never overwrites an existing directory and fails if a registered artifact is missing,
outside the project, or no longer matches its recorded SHA-256 digest.

```bash
qaira evidence export --workflow 01ABC --output ./evidence/login-run
qaira evidence verify ./evidence/login-run
qaira evidence pack ./evidence/login-run --output ./evidence/login-run.tar.gz
qaira evidence import ./evidence/login-run.tar.gz --output ./evidence/imported-login-run
```

An exported bundle contains:

- `manifest.json` — versioned metadata, workflow identity, audit boundaries, artifact
  records, file sizes, and SHA-256 digests.
- `manifest.sha256` — checksum of the exact manifest bytes.
- `manifest.sig` — optional detached Ed25519 signature of the exact manifest bytes.
- `workflow.json` — the validated workflow record.
- `audit.jsonl` — that workflow's validated, hash-chained audit entries.
- `artifacts/` — copies of registered workflow artifacts, when present.
- `generated/` — the test files exactly as the write skill produced them, taken from the
  recorded skill output (your copies may since have been edited), when the workflow wrote tests.
- `results.json` — the workflow's runs with each test's status, error and classification,
  when it ran tests.

`evidence verify` checks the manifest checksum, schema version, safe relative paths,
every file size and digest, workflow identity, each audit-entry hash, audit boundaries,
and artifact metadata. For signed bundles it also verifies the detached signature against
a separately configured trusted public key. Verification is offline and does not modify
the project database.

`evidence pack` verifies the source directory first, then writes a gzip-compressed POSIX
tar archive without including unregistered files. `evidence import` extracts into a
temporary sibling directory, verifies the complete bundle offline, and renames it into
place only after verification succeeds. Import rejects absolute and parent paths,
duplicate entries, links, unsupported tar entry types, malformed headers, more than
10,000 files, and archives expanding beyond 256 MiB. Neither operation overwrites an
existing path.

The current producer schema is `1.1.0` (1.1 added the `generated` and `results` file kinds). Consumers accept additive `1.x` manifests,
ignore unknown fields, and reject other major versions. A bundle may remain an
inspectable directory or travel as a standard `.tar.gz` archive.

## Sealed workflow manifests

Separately from exported bundles, every finished workflow is sealed in place:
`.qaira/manifests/<workflowId>.json` lists its artifacts with SHA-256 and size and the audit
chain head when it finished, signed with the same evidence key when signing is enabled, and its
hash is recorded in the audit log. `qaira history --verify` checks them (missing, modified or
mismatched files; edited manifests; signatures). This is the "verified local history" level;
bundles are how that evidence travels.

## Signed manifests

Signing is opt-in and uses Ed25519. Generate a key pair outside the repository, keep the
private key secret, and enable the environment references in `.qaira/config.yaml`:

```bash
openssl genpkey -algorithm Ed25519 -out /secure/qaira-signing-private.pem
openssl pkey -in /secure/qaira-signing-private.pem -pubout \
  -out /secure/qaira-signing-public.pem
qaira config set evidence.signing.enabled true
qaira config set evidence.signing.keyId release-2026
```

Load the PEM values into the default environment variables before export or verification:

```powershell
$env:QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY = Get-Content C:\secure\qaira-private.pem -Raw
$env:QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY = Get-Content C:\secure\qaira-public.pem -Raw
qaira doctor
```

On POSIX shells, use `export QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY="$(cat /secure/qaira-signing-private.pem)"`
and the equivalent public-key command. Custom environment-variable names can be set with
`evidence.signing.privateKeyEnv` and `evidence.signing.publicKeyEnv`. Qaira never writes
key material to config or the bundle; the manifest contains only the key ID and SHA-256
public-key fingerprint.

When signing is enabled, export requires the private key and verify/pack/import require a
matching trusted public key and a signed bundle. A signed bundle presented without its
trusted public key fails verification. Unsigned v1 bundles remain valid when signing is
disabled. A signature proves authenticity only relative to the trusted key distribution
and protection process; run `qaira doctor` to detect missing, malformed, or mismatched keys.
