import type { PoolConnection } from "mysql2/promise";
import { log } from "../log.js";
import { toolError, type ToolResult } from "../tool-runtime.js";
import { CancelledByClient } from "../errors.js";
import { raw, sql } from "../sql/template.js";
import { withTransientRetry } from "./retry.js";
import { getPool, withReconnect } from "../connection.js";

/**
 * Run `fn` against a pool worker connection with cooperative
 * cancellation wired up.
 *
 * Lifecycle:
 *   1. If the abort signal is already fired, bail with toolError.
 *   2. Acquire a worker connection, capture its CONNECTION_ID() so a
 *      later KILL QUERY can target it specifically.
 *   3. On signal abort: open a sibling connection (the worker is busy)
 *      and issue `KILL QUERY <id>`. Distinguish "killed by us" from
 *      other thrown errors via the `killed` flag.
 *   4. In `finally`: detach the abort listener and release the worker.
 *
 * Used by execute_query and explain_query — the only two tools that
 * run user-controlled queries long enough to merit cancellation.
 * Other tools rely on the pool-level `queryTimeout` instead.
 *
 * The pool is resolved by name (not passed in) so that a tier-2 rebuild
 * during acquisition — which swaps the registry entry for a fresh pool —
 * is picked up by both the worker acquisition and the KILL channel.
 */
export async function withCancellableQuery(
  opts: {
    connection: string;
    toolName: string;
    signal?: AbortSignal | undefined;
  },
  fn: (worker: PoolConnection) => Promise<ToolResult>,
): Promise<ToolResult> {
  if (opts.signal?.aborted) {
    return toolError("Request was cancelled before execution started.");
  }

  let worker: PoolConnection | undefined;
  let connectionId: number | undefined;
  let killed = false;

  const onAbort = async (): Promise<void> => {
    if (connectionId == null) return;
    killed = true;
    try {
      // Resolve the pool fresh: if acquisition triggered a tier-2
      // rebuild, KILL must target the connection's *current* pool.
      const killer = await withTransientRetry(
        () => getPool(opts.connection).getConnection(),
        { connection: opts.connection, operation: "kill-channel" },
      );
      try {
        // KILL does not accept a `?` placeholder for the thread id;
        // the value has to be inlined. `raw()` enforces it's a finite
        // integer at runtime — connectionId already comes from MySQL's
        // own `SELECT CONNECTION_ID()` so this is belt-and-suspenders.
        await killer.query(sql`KILL QUERY ${raw(connectionId)}`);
        // toolName is in ambient context via toolHandler's
        // runWithContext, so the merged log line already shows it.
        log("info", "cancelled by client", {
          connection: opts.connection,
          connectionId,
        });
      } finally {
        killer.release();
      }
    } catch (err) {
      log("warn", "KILL failed", {
        connection: opts.connection,
        connectionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  opts.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    // Acquisition happens *before* the user's statement is sent, so it's
    // safe to recover aggressively: a plain retry for a transient drop,
    // and a full pool + tunnel rebuild if the tunnel itself died
    // (`withReconnect`). Retrying the user's query itself would be unsafe
    // — that's why only acquisition, not `fn(worker)`, is wrapped.
    worker = await withReconnect(opts.connection, "pool.getConnection", () =>
      getPool(opts.connection).getConnection(),
    );
    const [idRows] = await worker.query("SELECT CONNECTION_ID() AS id");
    connectionId = (idRows as Array<{ id: number }>)[0]?.id;
    return await fn(worker);
  } catch (err) {
    // CancelledByClient flows through toolHandler so the operator
    // log records `code=CANCELLED_BY_CLIENT` rather than a generic
    // failure with the underlying mysql2 message.
    if (killed) throw new CancelledByClient(opts.toolName);
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    worker?.release();
  }
}
