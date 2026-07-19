import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  getConnectionConfig,
  listConnectionNames,
  queryWithTimeout,
  reconnectConnection,
  setActiveDatabase,
} from "../connection.js";
import { databaseExists, listDatabaseNames } from "../db/introspection.js";
import { toolOk, toolError, toolHandler } from "../tool-runtime.js";

// ── Handlers (exported for unit tests) ───────────────────────────

export const handleUseDatabase = toolHandler(
  "use_database",
  async ({
    connection,
    database,
  }: {
    connection: string;
    database: string;
  }) => {
    if (!(await databaseExists(connection, database))) {
      return toolError(`Database "${database}" not found`, {
        code: "DATABASE_NOT_FOUND",
        hint: "Run list_databases on this connection to see what exists.",
        suggestions: [
          {
            tool: "list_databases",
            reason: "enumerate databases visible on this connection",
            args: { connection },
          },
        ],
      });
    }
    setActiveDatabase(connection, database);
    return toolOk(`Switched to database "${database}" on ${connection}`, {
      connection,
      database,
    });
  },
);

export const handleReconnect = toolHandler(
  "reconnect",
  async ({ connection }: { connection: string }) => {
    // Rebuild the pool + SSH tunnel. Throws ConnectionNotFound (with a
    // list_connections suggestion) for a typo'd name, which toolHandler
    // converts. On a real connectivity failure the old registration is
    // left intact and the throw becomes a sanitized toolError, so the
    // operator can retry once the target is reachable again.
    await reconnectConnection(connection);

    // Prove the rebuilt pool is actually serving queries — the handshake
    // in establishConnection already ran, but a VERSION() round-trip is
    // the confirmation the operator (and the agent) actually wants.
    const rows = await queryWithTimeout<Array<{ version: string }>>(
      connection,
      "SELECT VERSION() AS version",
    );
    const version = rows[0]?.version ?? "unknown";

    const cfg = getConnectionConfig(connection);
    const tunnelRebuilt = cfg.ssh !== undefined;
    const parts = [
      `Reconnected "${connection}" to ${cfg.host}:${cfg.port}`,
      tunnelRebuilt ? ` via SSH tunnel (${cfg.ssh?.host})` : "",
      `.\nServer version: ${version}`,
      cfg.database ? `\nActive database: ${cfg.database}` : "",
    ];
    return toolOk(parts.join(""), {
      connection,
      host: cfg.host,
      port: cfg.port,
      database: cfg.database ?? null,
      tunnelRebuilt,
      version,
    });
  },
);

// ── Tool registration ────────────────────────────────────────────

export function registerConnectionTools(server: McpServer) {
  server.registerTool(
    "list_connections",
    {
      title: "List MySQL connections",
      description: "List all configured database connections and their status",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    toolHandler("list_connections", async () => {
      const names = listConnectionNames();
      const items = names.map((name) => {
        const cfg = getConnectionConfig(name);
        return {
          name,
          host: cfg.host,
          port: cfg.port,
          database: cfg.database ?? null,
          ssh: cfg.ssh ? { host: cfg.ssh.host, port: cfg.ssh.port } : null,
          ssl: cfg.ssl ? true : false,
          readonly: cfg.readonly !== false,
        };
      });
      const lines = items.map((c) => {
        const db = c.database ? ` (db: ${c.database})` : "";
        const tunnel = c.ssh ? ` [SSH: ${c.ssh.host}]` : "";
        const ssl = c.ssl ? " [SSL]" : "";
        const mode = c.readonly ? " [read-only]" : " [read-write]";
        return `- ${c.name}: ${c.host}:${c.port}${db}${tunnel}${ssl}${mode}`;
      });
      return toolOk(lines.join("\n") || "No connections configured", {
        connections: items,
      });
    }),
  );

  server.registerTool(
    "list_databases",
    {
      title: "List databases",
      description: "List all databases on a connection",
      inputSchema: { connection: z.string().describe("Connection name") },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    toolHandler("list_databases", async ({ connection }) => {
      const databases = await listDatabaseNames(connection);
      return toolOk(
        `${databases.join("\n")}\n\n${databases.length} database(s)`,
        { databases },
      );
    }),
  );

  server.registerTool(
    "use_database",
    {
      title: "Set active database",
      description: "Switch the active database/schema for a connection",
      inputSchema: {
        connection: z.string().describe("Connection name"),
        database: z.string().describe("Database name to switch to"),
      },
      annotations: {
        // Mutates server-side connection state, not DB content. Not destructive.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    handleUseDatabase,
  );

  server.registerTool(
    "reconnect",
    {
      title: "Reconnect a connection",
      description:
        "Rebuild the connection pool (and SSH tunnel) for a configured connection whose backing socket has dropped — a restarted database, a bastion that closed the tunnel, or a network partition. Reuses the existing config, so the active database and resolved secrets carry over. If the target is still unreachable the reconnect fails without disturbing the current registration, so it's safe to retry once connectivity returns. Use this instead of restarting the whole MCP server when a single connection goes stale.",
      inputSchema: {
        connection: z.string().describe("Connection name to reconnect"),
      },
      annotations: {
        // Rebuilds the pool/tunnel (server-side connection state). No DB
        // content is mutated, so not destructive. Idempotent: reconnecting
        // an already-healthy connection just yields another healthy pool.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    handleReconnect,
  );
}
