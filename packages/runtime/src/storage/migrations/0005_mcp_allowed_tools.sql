-- 0005 — per-server MCP tool allowlist (Qaira 0.2).
-- Source of truth: docs/internal/QAIRA_DataSchemas.md "mcp_servers".
-- Forward-only; no down-migrations in v0.x.
--
-- The agent's `call_mcp_tool` may call only the tools listed here for a server
-- (`qaira mcp add ... --allow-tool <tool>`). Before this, the list it enforced was
-- built from the model's own request, so any tool on any configured server could
-- be called. NULL (every existing server) allows none until the user lists them.

ALTER TABLE mcp_servers ADD COLUMN allowed_tools_json TEXT;
