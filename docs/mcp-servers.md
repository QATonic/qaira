# MCP servers

Qaira uses the [Model Context Protocol](https://modelcontextprotocol.io) for optional
external integrations. The current release supports **stdio subprocess servers only**.
HTTP and SSE configurations are retained only so older project databases can be
diagnosed; new registrations are rejected.

## Supported integration path

GitHub and Jira defect targets can use a configured stdio MCP server that exposes the
tool names expected by Qaira. Browser execution uses Qaira's direct Playwright runtime
and does not require an MCP server. Slack is not a supported defect target.

Every skill declares an `allowedTools` list. The runtime checks that allow-list before
invoking an MCP tool, so a skill cannot call an undeclared capability.

## Register a stdio server

Pass the executable as the positional command and optional arguments separately:

```bash
qaira mcp add github npx --arg=-y --arg=@modelcontextprotocol/server-github
qaira mcp list
qaira mcp test github
```

`qaira mcp test` performs a live handshake and lists tools. `qaira doctor` only checks
the local stored configuration; it does not start every server.

## Allow tools for the agent

The agent's `call_mcp_tool` can call only the tools you allow for a server, and it still asks
before every call. A server registered without `--allow-tool` allows none (`list_mcp_tools`
marks each tool allowed or not). Re-register with `--replace` to change the list:

```bash
qaira mcp add github npx --arg=-y --arg=@modelcontextprotocol/server-github   --env GITHUB_TOKEN='$GITHUB_TOKEN' --replace --allow-tool create_issue --allow-tool get_issue
```

Defect filing (`qaira run`, `file_defect`) uses its own fixed tool (`create_issue`) and needs no
allowlist entry. Servers registered before Qaira 0.2 allow no agent tools until you re-register.

Server configuration is stored in the project's SQLite database under `.qaira/`.
Environment entries should contain references such as `$GITHUB_TOKEN`, never literal
tokens. Qaira resolves references when it launches the subprocess and refuses values
that look like plaintext secrets.

## Manage servers

```bash
qaira mcp disable github
qaira mcp enable github
qaira mcp remove github
```

Disabled servers are not available to skills. Removing a server deletes its stored
configuration; it does not modify the referenced environment variable.

## Troubleshooting

- `qaira.mcp.transport_not_supported`: use a local stdio command, not a URL.
- `qaira.mcp.connection_failed`: run the command directly and confirm it starts.
- `qaira.mcp.tool_not_found`: the server does not expose the requested tool name.
- `qaira.mcp.timeout`: the handshake or tool call exceeded its deadline.

Run `qaira mcp test <name> --json` for structured diagnostics. Use `--debug` when a
deeper local trace is needed.
