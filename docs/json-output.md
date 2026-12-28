# JSON and JSONL Protocol

All commands support the versioned CLI protocol. Use exactly one machine flag:

- `--json` emits one terminal `result` or `error` object.
- `--jsonl` emits zero or more `event` objects followed by exactly one terminal object.

Machine records are compact JSON with no ANSI styling. Qaira writes protocol records to
stdout and uses the process exit code as the authoritative automation signal. Command
implementations are silenced in machine mode, preventing human text or legacy JSON from
appearing in the stream.

```json
{
  "schemaVersion": "1.1.0",
  "kind": "result",
  "command": "history",
  "status": "ok",
  "exitCode": 0,
  "data": { "workflows": [] }
}
```

JSONL event records add a zero-based sequence and preserve the domain event under
`event`. The final record has the same shape as `--json`; event arrays already emitted
as records are omitted from its `data` object.

```jsonl
{"schemaVersion":"1.1.0","kind":"event","command":"test","sequence":0,"event":{"type":"phase.started"}}
{"schemaVersion":"1.1.0","kind":"result","command":"test","status":"ok","exitCode":0,"data":{"workflowId":"01ABC"}}
```

Failures use `kind: "error"` and retain the command's stable `qaira.*` reason code.
`error.category` maps directly to the closed exit-code taxonomy: `user`, `gate`, `tool`,
`llm`, `internal`, `network_divergence`, `test_failure` or `cancelled`. A command that ran
and found a red result (a failed test, a visual regression, an accessibility violation) exits
`7` with category `test_failure`, so automation can tell it from a `user` error (exit `1`).

```json
{
  "schemaVersion": "1.1.0",
  "kind": "error",
  "command": "history",
  "status": "error",
  "exitCode": 1,
  "data": {},
  "error": { "code": "qaira.history.bad_since", "message": "Invalid duration.", "category": "user" }
}
```

The published record schema is
[`schemas/cli-protocol-v1.schema.json`](schemas/cli-protocol-v1.schema.json). Within major
protocol version 1, consumers must ignore unknown fields. Qaira may add fields but will
not remove fields, change their meaning, or renumber exit codes. A breaking record change
requires a new protocol major version.

Protocol `1.1.0` (Qaira 0.3) added exit code `7` and the `test_failure` category. Before it,
failed tests, regressions and violations exited `1` with category `user`; a consumer that
gates on exit `1` for a red suite must now check for `7`. Human `--help` and `--version` output are not
protocol records.
