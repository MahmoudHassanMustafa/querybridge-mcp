import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import type { DatabaseConfig, SSLConfig } from "./types.js";
import { log } from "./log.js";
import { createSSHTunnel, closeSSHTunnel } from "./ssh-tunnel.js";
import type { SSHTunnel } from "./ssh-tunnel.js";
import {
  DEFAULT_QUERY_TIMEOUT_MS,
  POOL_CONNECT_TIMEOUT_MS,
  POOL_QUEUE_LIMIT,
  RECONNECT_COOLDOWN_MS,
} from "./limits.js";
import { ConnectionNotFound, ReconnectCooldown } from "./errors.js";
import type { QueryRunner } from "./db/runner.js";
import { withTransientRetry, isTransient } from "./db/retry.js";

interface ManagedConnection {
  config: DatabaseConfig;
  /** The active query runner — pool-backed in prod, mock-backed in unit tests. */
  runner: QueryRunner;
  /**
   * Real mysql2 pool. Present for production connections; `undefined` for
   * mock connections registered by tests. Code that genuinely needs the
   * raw pool (cancellation via KILL QUERY, per-connection USE before
   * user SQL) must check for `undefined` and fall back gracefully.
   */
  pool?: Pool;
  tunnel?: SSHTunnel;
}

/**
 * Build a runner that wraps the given pool with the connection's
 * configured timeout. `queryWithTimeout` delegates to whichever runner
 * the connection registry holds, so swapping in a mock for tests is
 * just `registerMockConnection(name, mockRunner)`.
 */
function poolRunner(pool: Pool, timeoutMs: number): QueryRunner {
  return {
    async query<T>(sql: string, params: unknown[] = []): Promise<T> {
      const [rows] = await pool.query({ sql, timeout: timeoutMs }, params);
      return rows as T;
    },
  };
}

const connections = new Map<string, ManagedConnection>();

/**
 * Build mysql2 pool options from a database config. Shared by
 * `initConnection` (long-lived server pool) and `pingConnection`
 * (one-shot CLI connectivity test) so the security hardening —
 * `multipleStatements: false`, `flags: ["-LOCAL_FILES"]`,
 * `infileStreamFactory` — applies uniformly. Don't reach for mysql2
 * directly elsewhere; route through here.
 */
function buildPoolOptions(
  config: DatabaseConfig,
  host: string,
  port: number,
): mysql.PoolOptions {
  // Build incrementally so explicit-undefined keys don't break under
  // exactOptionalPropertyTypes (mysql2 declares password/database as
  // non-optional in its PoolOptions type).
  const poolOpts: mysql.PoolOptions = {
    host,
    port,
    user: config.user,
    waitForConnections: true,
    connectionLimit: config.poolSize,
    queueLimit: POOL_QUEUE_LIMIT,
    connectTimeout: POOL_CONNECT_TIMEOUT_MS,
    multipleStatements: false,
    // Disable LOAD DATA LOCAL INFILE on every pool. mysql2 ≥ 2.0 already
    // requires `infileStreamFactory` to opt in, but we drop the
    // LOCAL_FILES capability flag so the server isn't told we support it,
    // AND install a factory that throws — three defenses against any
    // future regression in mysql2's defaults.
    flags: ["-LOCAL_FILES"],
    infileStreamFactory: () => {
      throw new Error("LOAD DATA LOCAL INFILE is disabled by querybridge-mcp");
    },
  };
  if (config.password !== undefined) poolOpts.password = config.password;
  if (config.database) poolOpts.database = config.database;

  if (config.ssl) {
    if (config.ssl === true) {
      poolOpts.ssl = {};
    } else {
      const sslCfg = config.ssl as SSLConfig;
      if (sslCfg.rejectUnauthorized === false) {
        log(
          "warn",
          "SSL certificate validation is DISABLED; vulnerable to MITM",
          { connection: config.name },
        );
      }
      // Build incrementally so we don't emit explicit-undefined keys —
      // mysql2's SslOptions disallows `undefined` under exactOptionalPropertyTypes.
      const ssl: Record<string, unknown> = {
        rejectUnauthorized: sslCfg.rejectUnauthorized ?? true,
      };
      if (sslCfg.ca) ssl.ca = readFileSync(sslCfg.ca);
      if (sslCfg.cert) ssl.cert = readFileSync(sslCfg.cert);
      if (sslCfg.key) ssl.key = readFileSync(sslCfg.key);
      poolOpts.ssl = ssl as NonNullable<mysql.PoolOptions["ssl"]>;
    }
  }

  return poolOpts;
}

/**
 * Establish the physical resources for a connection — SSH tunnel (if
 * configured) plus a hardened mysql2 pool — and verify liveness with
 * one synchronous handshake before returning.
 *
 * Shared by `initConnection` (first-time registration) and
 * `reconnectConnection` (recovery after a drop) so both paths get
 * identical hardening (`buildPoolOptions`, `hardenSession`) and
 * identical teardown-on-failure semantics.
 *
 * Deliberately does NOT touch the `connections` registry: it only
 * returns freshly-built resources (or throws). The caller decides how
 * to register/swap them. On any failure the tunnel + pool created here
 * are torn down before the error propagates, so a failed call never
 * leaks a socket or a dangling SSH channel.
 */
async function establishConnection(
  config: DatabaseConfig,
): Promise<{ pool: mysql.Pool; tunnel?: SSHTunnel }> {
  let mysqlHost = config.host;
  let mysqlPort = config.port;
  let tunnel: SSHTunnel | undefined;
  let pool: mysql.Pool | undefined;

  try {
    if (config.ssh) {
      tunnel = await createSSHTunnel(config);
      mysqlHost = tunnel.host;
      mysqlPort = tunnel.port;
    }

    // buildPoolOptions can throw (readFileSync on SSL certs). The outer
    // try guarantees the SSH tunnel is torn down if that happens — the
    // earlier nested-try shape leaked the tunnel on SSL-load failure.
    const poolOpts = buildPoolOptions(config, mysqlHost, mysqlPort);
    pool = mysql.createPool(poolOpts);
    hardenSession(pool, config);
    const conn = await pool.getConnection();
    conn.release();

    return tunnel ? { pool, tunnel } : { pool };
  } catch (err) {
    if (pool) await pool.end().catch(() => {});
    if (tunnel) closeSSHTunnel(tunnel);
    throw err;
  }
}

/**
 * Open and register a long-lived connection pool for `config.name`.
 * Establishes the SSH tunnel first (if configured), builds the pool
 * with hardening from `buildPoolOptions`, applies the read-only
 * session settings via `hardenSession`, and verifies the connection
 * with one synchronous handshake before returning.
 *
 * Idempotent: a second call with the same `config.name` is a no-op,
 * which is what the multi-connection startup loop relies on. To force a
 * fresh pool + tunnel on an already-registered connection (e.g. after
 * the DB became unreachable), use `reconnectConnection` instead.
 *
 * Throws on any failure. `establishConnection` tears down the tunnel
 * and pool it created, so a failed init never leaks resources.
 */
export async function initConnection(config: DatabaseConfig): Promise<void> {
  if (connections.has(config.name)) return;

  const { pool, tunnel } = await establishConnection(config);
  const managed: ManagedConnection = {
    config,
    pool,
    runner: poolRunner(pool, config.queryTimeout ?? DEFAULT_QUERY_TIMEOUT_MS),
  };
  if (tunnel) managed.tunnel = tunnel;
  connections.set(config.name, managed);
}

/** In-flight rebuilds, keyed by connection name — coalesced by
 *  `reconnectConnection` so concurrent failures trigger one rebuild. */
const reconnectsInFlight = new Map<string, Promise<void>>();
/** Timestamp (ms) of the last *failed* rebuild per connection — the
 *  circuit-breaker "open" marker. See `inReconnectCooldown`. */
const reconnectFailedAt = new Map<string, number>();
/** Count of actual rebuilds performed; a test seam for single-flight. */
let reconnectCount = 0;
/** Cooldown window; a module-level `let` so tests can shorten it. */
let reconnectCooldownMs = RECONNECT_COOLDOWN_MS;

/**
 * True while a connection is inside its post-failure cooldown: a recent
 * automatic rebuild failed and the window hasn't elapsed. Callers fail
 * fast instead of re-attempting an expensive doomed rebuild.
 */
function inReconnectCooldown(name: string): boolean {
  const failedAt = reconnectFailedAt.get(name);
  return failedAt !== undefined && Date.now() - failedAt < reconnectCooldownMs;
}

/**
 * The actual rebuild. Not exported — callers go through
 * `reconnectConnection`, which coalesces concurrent calls onto one
 * in-flight rebuild.
 *
 * Rebuild the pool (and SSH tunnel) for an already-registered connection
 * whose backing socket died — a dropped DB, a bastion that closed the
 * tunnel, or a network partition. Reuses the connection's existing
 * resolved config, so any `use_database` override and every secret
 * resolved at startup carry over untouched.
 *
 * Order matters and is the whole point: fresh resources are built and
 * verified with a handshake *before* the stale ones are retired. So if
 * the target is still unreachable, the reconnect throws and the old
 * registration stays in place — retryable once connectivity returns,
 * rather than losing the connection entirely.
 *
 * Success clears the cooldown marker; failure sets it, so the breaker
 * opens for both automatic callers and a manual `reconnect` that fails.
 */
async function performReconnect(name: string): Promise<void> {
  reconnectCount++;
  const existing = connections.get(name);
  if (!existing) throw new ConnectionNotFound(name);
  const { config } = existing;

  let pool: mysql.Pool;
  let tunnel: SSHTunnel | undefined;
  try {
    // Build + verify the replacement before touching anything live.
    ({ pool, tunnel } = await establishConnection(config));
  } catch (err) {
    reconnectFailedAt.set(name, Date.now()); // open the breaker
    throw err;
  }

  // Replacement is healthy — retire the stale resources. Best-effort:
  // the old pool/tunnel may already be half-dead, which is exactly why
  // we're here.
  if (existing.pool) await existing.pool.end().catch(() => {});
  if (existing.tunnel) closeSSHTunnel(existing.tunnel);

  const managed: ManagedConnection = {
    config,
    pool,
    runner: poolRunner(pool, config.queryTimeout ?? DEFAULT_QUERY_TIMEOUT_MS),
  };
  if (tunnel) managed.tunnel = tunnel;
  connections.set(name, managed);
  reconnectFailedAt.delete(name); // close the breaker
}

/**
 * Single-flight wrapper over `performReconnect`. If a rebuild for
 * `name` is already running — e.g. several concurrent tool calls all hit
 * the same dead tunnel and each try to recover — the later callers await
 * the in-flight rebuild instead of stacking N teardown/rebuild cycles on
 * top of each other. The map entry is set synchronously before the first
 * `await`, so same-tick callers coalesce correctly.
 *
 * Deliberately does NOT consult the cooldown — the `reconnect` tool calls
 * this directly, and an operator asking to reconnect must always be able
 * to force an attempt. `withReconnect` is where the cooldown gates
 * *automatic* rebuilds.
 */
export function reconnectConnection(name: string): Promise<void> {
  const inflight = reconnectsInFlight.get(name);
  if (inflight) return inflight;
  const p = performReconnect(name).finally(() => {
    reconnectsInFlight.delete(name);
  });
  reconnectsInFlight.set(name, p);
  return p;
}

/**
 * Run a **read-safe** DB operation, transparently recovering from a
 * dropped connection. Two tiers:
 *
 *  1. A plain single retry (`withTransientRetry`) — enough when the SSH
 *     tunnel / socket underneath is fine and mysql2 just needs to swap a
 *     dead pooled connection for a fresh one. Skipped for ECONNREFUSED,
 *     which means the tunnel's local port is closed: a retry hits the
 *     same dead port, so fall straight through to the rebuild.
 *  2. If it still fails with a connection-lost error, rebuild the pool +
 *     SSH tunnel (`reconnectConnection`) and retry once. Tier 2 is the
 *     *only* thing that recovers a dead tunnel — mysql2 has no knowledge
 *     of the ssh2 channel, so it keeps hitting the closed local port
 *     with ECONNREFUSED forever otherwise.
 *
 * Guardrails:
 *  - **Read-safe only.** ONLY wrap reads, or pool acquisition *before* a
 *    statement is sent. NEVER wrap a write — a connection lost mid-write
 *    leaves commit-or-not ambiguous.
 *  - **Circuit breaker.** After a rebuild fails, the connection is in
 *    cooldown (`inReconnectCooldown`); during it we throw
 *    `ReconnectCooldown` immediately rather than make every call eat a
 *    doomed multi-second rebuild.
 *  - **Opt-out.** `autoReconnect: false` on the connection disables the
 *    tier-2 rebuild entirely (a cheap tier-1 retry still happens).
 *
 * `op` must re-resolve any pool/runner it needs on each call, because a
 * tier-2 rebuild swaps the registry entry for `connection` (new pool,
 * new runner).
 */
export async function withReconnect<T>(
  connection: string,
  operation: string,
  op: () => Promise<T>,
): Promise<T> {
  const autoReconnect =
    connections.get(connection)?.config.autoReconnect !== false;

  // Fail fast while the breaker is open — don't attempt a doomed rebuild
  // (or even the tier-1 retry) on every call during an outage.
  if (autoReconnect && inReconnectCooldown(connection)) {
    throw new ReconnectCooldown(connection);
  }

  try {
    return await withTransientRetry(op, {
      connection,
      operation,
      // ECONNREFUSED = dead tunnel local port; retrying is pointless, so
      // let it fall through to the tier-2 rebuild below.
      retryable: (e) =>
        isTransient(e) && (e as { code?: string }).code !== "ECONNREFUSED",
    });
  } catch (err) {
    if (!isTransient(err)) throw err;
    // Rebuild disabled, or the breaker opened while we were retrying.
    if (!autoReconnect) throw err;
    if (inReconnectCooldown(connection))
      throw new ReconnectCooldown(connection);
    log("warn", "connection lost; rebuilding pool + tunnel", {
      connection,
      operation,
      code: (err as { code?: string }).code,
    });
    await reconnectConnection(connection); // single-flight; opens breaker on failure
    return op();
  }
}

/** Test-only: number of pool rebuilds performed. Lets the single-flight
 *  behavior of `reconnectConnection` be asserted deterministically. */
export function __reconnectCountForTests(): number {
  return reconnectCount;
}

/** Test-only: shorten (or lengthen) the reconnect cooldown window so
 *  breaker behavior can be exercised without real-time waits. Returns the
 *  previous value so the test can restore it. */
export function __setReconnectCooldownForTests(ms: number): number {
  const prev = reconnectCooldownMs;
  reconnectCooldownMs = ms;
  return prev;
}

/**
 * One-shot connectivity check. Builds a single-connection pool using
 * the same hardening as `initConnection`, runs `SELECT VERSION()` and
 * `SHOW DATABASES`, then tears everything down. Used by the CLI's
 * test command so changes to pool hardening propagate automatically.
 *
 * Throws on any failure — caller decides how to render the message.
 */
export async function pingConnection(
  config: DatabaseConfig,
): Promise<{ version: string; databaseCount: number }> {
  let mysqlHost = config.host;
  let mysqlPort = config.port;
  let tunnel: SSHTunnel | undefined;
  let pool: mysql.Pool | undefined;

  try {
    if (config.ssh) {
      tunnel = await createSSHTunnel(config);
      mysqlHost = tunnel.host;
      mysqlPort = tunnel.port;
    }

    const poolOpts = buildPoolOptions(config, mysqlHost, mysqlPort);
    // Connectivity check needs a single connection, not the configured
    // pool size — keep it tight so the test doesn't open more sockets
    // than necessary.
    poolOpts.connectionLimit = 1;
    pool = mysql.createPool(poolOpts);

    const conn = await pool.getConnection();
    try {
      const [verRows] = await conn.query("SELECT VERSION() AS version");
      const version =
        (verRows as Array<{ version: string }>)[0]?.version ?? "unknown";

      const [dbs] = await conn.query("SHOW DATABASES");
      const databaseCount = (dbs as unknown[]).length;

      return { version, databaseCount };
    } finally {
      conn.release();
    }
  } finally {
    if (pool) await pool.end().catch(() => {});
    if (tunnel) closeSSHTunnel(tunnel);
  }
}

/**
 * Run session-hardening statements on every new physical connection in
 * the pool. The `connection` event fires synchronously when mysql2 adds
 * a freshly-opened connection to its internal list — before any caller
 * issues their first query — so these statements queue ahead of user
 * work on each connection.
 *
 *  - `transaction_read_only` is the SESSION variable (persists for the
 *    connection's lifetime). Plain `SET TRANSACTION READ ONLY` would
 *    only apply to the next transaction, so we use the variable form.
 *  - `sql_safe_updates` blocks UPDATE/DELETE without an indexed WHERE,
 *    in case the SQL-text whitelist is ever bypassed.
 *
 * Only applied to readonly: true connections. Failures are logged but
 * don't break the pool — they'd typically mean an older MySQL/MariaDB
 * version that doesn't recognise the variable name.
 */
function hardenSession(pool: Pool, config: DatabaseConfig): void {
  if (!config.readonly) return;
  pool.on("connection", (conn) => {
    // mysql2 quirk: the `connection` event always delivers the
    // callback-style PoolConnection — even when the pool was created
    // via mysql2/promise. Calling `.query(sql)` without a callback
    // dispatches the query but logs a "not a promise" misuse warning
    // to stderr. Use the callback signature explicitly to avoid that
    // and to actually surface failures.
    const callbackConn = conn as unknown as {
      query: (sql: string, cb: (err: Error | null) => void) => void;
    };
    callbackConn.query(
      "SET SESSION transaction_read_only = 1, SESSION sql_safe_updates = 1",
      (err) => {
        if (err) {
          log("warn", "failed to apply read-only session hardening", {
            connection: config.name,
            error: err.message,
          });
        }
      },
    );
  });
}

/**
 * Look up the mysql2 pool for a registered connection. Throws if the
 * connection name has never been initialized, or if the connection
 * was registered as a unit-test mock (no real pool).
 *
 * Code that genuinely needs the raw pool — `withCancellableQuery` for
 * sibling-connection KILL, `execute_query` for `USE <db>` on the
 * worker — uses this. Anything that just runs a single query should
 * use `queryWithTimeout` instead so it stays mockable.
 */
export function getPool(name: string): Pool {
  const managed = connections.get(name);
  if (!managed) throw new ConnectionNotFound(name);
  if (!managed.pool) {
    throw new Error(
      `Connection "${name}" is a mock without a backing pool — cancellation/USE paths require a real connection.`,
    );
  }
  return managed.pool;
}

/** Look up the resolved config for a registered connection. Throws if
 *  the connection is not initialized. */
export function getConnectionConfig(name: string): DatabaseConfig {
  const managed = connections.get(name);
  if (!managed) throw new ConnectionNotFound(name);
  return managed.config;
}

/**
 * Mutate the in-memory active database for a connection (the value
 * `use_database` updates). The pool itself does not switch — every
 * subsequent query that resolves a default schema picks this up via
 * `resolveDb` / `getConnectionConfig`.
 */
export function setActiveDatabase(name: string, database: string): void {
  const managed = connections.get(name);
  if (!managed) throw new ConnectionNotFound(name);
  managed.config.database = database;
}

/** Names of every currently-initialized connection, in insertion order. */
export function listConnectionNames(): string[] {
  return [...connections.keys()];
}

/** Resolved query timeout for a connection — falls back to the global
 *  default if the connection has no explicit override. */
export function getQueryTimeout(name: string): number {
  return getConnectionConfig(name).queryTimeout ?? DEFAULT_QUERY_TIMEOUT_MS;
}

/**
 * Run a query through the pool with the connection's configured timeout
 * applied as the mysql2 client-side timeout. Returns just the rows.
 *
 * Use this for information_schema reads and other schema-introspection
 * queries that can be slow on large servers — without a timeout, a slow
 * query would hang the MCP tool call past Claude Code's request deadline.
 * On timeout expiry mysql2 destroys the underlying connection; the pool
 * replaces it on the next call.
 */
export async function queryWithTimeout<T = unknown>(
  connection: string,
  sql: string,
  params: unknown[] = [],
): Promise<T> {
  const managed = connections.get(connection);
  if (!managed) throw new ConnectionNotFound(connection);
  // Mock connections (unit tests) have no pool to rebuild — run direct.
  if (!managed.pool) return managed.runner.query<T>(sql, params);
  // Real pools: transparently recover from a dropped connection or a
  // dead SSH tunnel. Safe to auto-retry because every queryWithTimeout
  // caller is an introspection read. Re-resolve the runner on each
  // attempt — a rebuild swaps the registry entry for a fresh pool.
  return withReconnect(connection, "query", () => {
    const current = connections.get(connection);
    if (!current) throw new ConnectionNotFound(connection);
    return current.runner.query<T>(sql, params);
  });
}

/**
 * Tear down every registered connection: end the pool, close the SSH
 * tunnel, remove from the registry. Errors during shutdown are logged
 * but never thrown — shutdown is best-effort and must not block the
 * process from exiting.
 */
export async function closeAll(): Promise<void> {
  for (const [name, managed] of connections) {
    try {
      // Mock connections registered by tests have no pool to end.
      if (managed.pool) await managed.pool.end();
    } catch (err) {
      log("warn", "pool close failed during shutdown", {
        connection: name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (managed.tunnel) closeSSHTunnel(managed.tunnel);
    connections.delete(name);
    reconnectFailedAt.delete(name);
  }
}

/**
 * Register a connection backed by a custom `QueryRunner` instead of a
 * real mysql2 pool. Intended for unit tests — production code never
 * calls this.
 *
 * After registration, every call that goes through `queryWithTimeout`
 * (and therefore every `db/introspection.ts` helper) is served by the
 * runner. Real-pool-only paths like `getPool(name)`,
 * `withCancellableQuery`, and `execute_query`'s `USE` step will throw
 * with a clear message because the mock has no underlying socket to
 * cancel.
 *
 * The provided `config` is shallow-merged onto a sensible default so
 * tests don't have to repeat the boilerplate.
 */
export function registerMockConnection(
  name: string,
  runner: QueryRunner,
  config: Partial<DatabaseConfig> = {},
): void {
  const merged: DatabaseConfig = {
    name,
    host: "mock",
    port: 0,
    user: "mock",
    readonly: true,
    autoReconnect: true,
    poolSize: 1,
    ...config,
  };
  connections.set(name, { config: merged, runner });
}

/**
 * Test-only helper: drop all registered connections (real or mock)
 * without going through pool teardown. Use in `afterEach` so test
 * suites stay isolated.
 */
export function __resetConnectionsForTests(): void {
  connections.clear();
  reconnectsInFlight.clear();
  reconnectFailedAt.clear();
  reconnectCooldownMs = RECONNECT_COOLDOWN_MS;
}
