---
"querybridge-mcp": minor
---

Add `reconnect` tool. Rebuilds the mysql2 pool (and SSH tunnel) for a configured connection whose backing socket has dropped — a restarted database, a bastion that closed the tunnel, or a network partition — without restarting the whole MCP server. Reuses the connection's existing resolved config, so any `use_database` override and secrets resolved at startup carry over. Fresh resources are built and verified with a handshake before the stale pool/tunnel are retired, so a reconnect against a still-unreachable target fails without disturbing the current registration and can be safely retried once connectivity returns.
