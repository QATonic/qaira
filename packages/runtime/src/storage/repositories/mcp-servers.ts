import type { SqliteDatabase } from '../sqlite.js';
import { McpServerConfig } from '@qaira/shared';

interface McpServerRow {
  name: string;
  type: string;
  command: string | null;
  url: string | null;
  args_json: string | null;
  env_json: string | null;
  enabled: number;
  installed_at: string;
  allowed_tools_json: string | null;
}

function rowToServer(row: McpServerRow): McpServerConfig {
  return McpServerConfig.parse({
    name: row.name,
    type: row.type,
    command: row.command ?? undefined,
    url: row.url ?? undefined,
    args: row.args_json ? (JSON.parse(row.args_json) as string[]) : [],
    env: row.env_json ? (JSON.parse(row.env_json) as Record<string, string>) : {},
    enabled: row.enabled === 1,
    installedAt: row.installed_at,
    allowedTools: row.allowed_tools_json ? (JSON.parse(row.allowed_tools_json) as string[]) : [],
  });
}

export class McpServersRepository {
  constructor(private readonly db: SqliteDatabase) {}

  upsert(input: McpServerConfig): McpServerConfig {
    const s = McpServerConfig.parse(input);
    this.db
      .prepare(
        `INSERT INTO mcp_servers
          (name, type, command, url, args_json, env_json, enabled, installed_at,
           allowed_tools_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
          type = excluded.type,
          command = excluded.command,
          url = excluded.url,
          args_json = excluded.args_json,
          env_json = excluded.env_json,
          enabled = excluded.enabled,
          allowed_tools_json = excluded.allowed_tools_json`,
      )
      .run(
        s.name,
        s.type,
        s.command ?? null,
        s.url ?? null,
        JSON.stringify(s.args),
        JSON.stringify(s.env),
        s.enabled ? 1 : 0,
        s.installedAt,
        JSON.stringify(s.allowedTools),
      );
    return s;
  }

  findByName(name: string): McpServerConfig | null {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE name = ?').get(name) as
      | McpServerRow
      | undefined;
    return row ? rowToServer(row) : null;
  }

  list(): McpServerConfig[] {
    const rows = this.db.prepare('SELECT * FROM mcp_servers ORDER BY name').all() as McpServerRow[];
    return rows.map(rowToServer);
  }

  setEnabled(name: string, enabled: boolean): McpServerConfig | null {
    this.db.prepare('UPDATE mcp_servers SET enabled = ? WHERE name = ?').run(enabled ? 1 : 0, name);
    return this.findByName(name);
  }

  remove(name: string): void {
    this.db.prepare('DELETE FROM mcp_servers WHERE name = ?').run(name);
  }
}
