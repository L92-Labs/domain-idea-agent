# Domain Idea Agent — MCP server (`/mcp`)

The API worker exposes a **Streamable HTTP** Model Context Protocol server at
`/mcp`. It lets MCP-compatible clients (Cloudflare MCP Inspector, Claude Code,
Cursor, …) drive the same domain pipelines the HTTP API exposes —
`suggest`, `check`, `namespace`, and watchlist — as authenticated tool calls.

The server is an
`agents`-framework `McpAgent` Durable Object bound as `MCP_OBJECT`.

## Tools

| Tool | Wraps | Notes |
| --- | --- | --- |
| `suggest_domains` | `POST /api/suggest` | Explore mode by default; `searchMode: "professional"` requires a Pro key. |
| `check_availability` | `POST /api/check` | 1–100 fully-qualified domains. |
| `check_namespace` | `POST /api/namespace` | Per-source availability across github/npm/pypi/docker/… |
| `watch_domain` | `POST /api/watchlist` | Owner-scoped to the caller; 6h cron notifies on availability. |
| `generate_logo` | `POST /api/logo` | Monochrome SVG logo candidates: up to 3/call free (shared daily budget + per-caller fair-share), up to 6 with a Pro key. |
| `derive_brand_kit` | `POST /api/brand-kit` | Tailored palette/typography/voice/tagline; optional `markSvg` adds deterministic SVG exports. |


Each tool returns its route's JSON body verbatim as a single `text` content
block (UTF-8 JSON). Non-2xx route responses become `isError: true` with the
route's own `{ error: { code, message } }` envelope — a Pro-required `403` or a
rate-limit `429` surfaces to the agent exactly as it would to an HTTP client.

Input shapes are committed as JSON Schema snapshots in
[`snapshots/`](./snapshots/); the parity test (`apps/api/test/mcp.test.ts`)
fails if the live `tools/list` shape drifts from them.

## Authentication — MCP is an authenticated surface

Every `/mcp` request MUST carry a verified API key:

```
Authorization: Bearer sk_live_<32hex>
```

Anonymous callers (no key / malformed / unknown) are rejected with **401
`unauthorized`** at the transport, before the McpAgent runs. This is stronger
than the HTTP `/api/*` surface, where auth is non-blocking (a missing key
downgrades to anonymous). The two intentionally differ: there is no useful
anonymous MCP behavior, and every tool wraps an authenticated action.

Issue a key locally (the raw key is shown once):

```bash
pnpm --filter @domain-idea-agent/api issue-key -- --email you@example.com --tier pro
# Apply the printed INSERT locally + remotely:
pnpm db:migrate:local
pnpm db:migrate:remote   # after wrangler d1 execute, per the printed command
```

The `/mcp` gate verifies the key against D1 (sha256 hash + UNIQUE lookup +
constant-time compare) using the same primitives as the HTTP auth middleware.

## Run against local dev

1. Start the API worker:

   ```bash
   pnpm dev:api
   # -> http://localhost:8787  (wrangler dev)
   ```

2. Make sure a user row exists in the LOCAL D1 (the gate resolves the key
   against D1 — an empty local DB denies everyone). Apply the INSERT printed by
   `issue-key` against local D1:

   ```bash
   pnpm db:migrate:local   # runs the 0001+0002 schema migrations if needed
   pnpm --filter @domain-idea-agent/api exec wrangler d1 execute domainagent --local \
     --command "<INSERT printed by issue-key>"
   ```

### Option A — MCP Inspector (browser)

```bash
npx @modelcontextprotocol/inspector
```

In the Inspector UI:

- **Transport type:** `Streamable HTTP`
- **URL:** `http://localhost:8787/mcp`
- **Headers:** add `Authorization: Bearer sk_live_<your 32-hex key>`

Click **Connect** → **List Tools** → you should see all six tools. Invoke a
tool; the result text block carries the route's JSON.

### Option B — Claude Code (desktop)

Add the server to your Claude Code config (`~/.claude/mcp_settings.json` or the
project-scoped equivalent):

```jsonc
{
  "mcpServers": {
    "domain-idea-agent": {
      "url": "http://localhost:8787/mcp",
      "headers": {
        "Authorization": "Bearer sk_live_<your 32-hex key>"
      }
    }
  }
}
```

Restart Claude Code; the tools are available as `mcp__domain-idea-agent__*`.

### Option C — raw JSON-RPC (smoke test)

```bash
curl -X POST http://localhost:8787/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $KEY" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0"}}}'
# -> 200 + an "mcp-session-id" response header; echo it on subsequent requests.
```

`tools/list` and `tools/call` require that `mcp-session-id` header on every
request. (This is what `apps/api/test/mcp.test.ts` does — the "Inspector-style"
E2E there drives the transport end-to-end via `SELF.fetch`.)

## Regenerating the schema snapshots

The committed tool input schemas live in [`snapshots/*.json`](./snapshots/).
Regenerate them whenever a tool's input shape or description changes in
`packages/schemas/src/index.ts` or `apps/api/src/mcp/tool-meta.ts`:

```bash
pnpm --filter @domain-idea-agent/api test:mcp-snapshots
```

This runs a Node-pool vitest file (`test/mcp-snapshots.gen.test.ts`) that drives
a standalone `McpServer` through an in-memory MCP client and writes the wire
JSON Schema for each tool. Commit the resulting diff. The cloudflare-pool
parity test then fails if a future PR changes a shape without regenerating.

## Architecture notes

- **Why a Durable Object:** the task plan mandates the `McpAgent` DO pattern
  with an `MCP_OBJECT` wrangler binding + a `v2-mcp` migration. The DO also
  gives the Streamable HTTP transport a per-session home for its transport
  state (SSE resumability across the ~5-min edge idle watchdog).
- **Why tools wrap the routes (in-process subrequests):** zero pipeline
  duplication and uniform gates. Each tool issues an in-process
  `app.fetch(internalRequest, env)` to its `/api/*` route, forwarding the
  caller's Bearer key — so `authMiddleware`, `rateLimit`, `requirePro`, and the
  suggest Pro-gate all run identically for an MCP caller and an HTTP caller.
  See `apps/api/src/mcp/handlers.ts` for the rationale.
- **Key handling:** the McpAgent captures the per-POST `Authorization` header in
  a transient instance field (`currentAuth`) and forwards it on the internal
  subrequest. The raw key is NEVER persisted (Durable Object storage is not
  written from that field); it is re-read on every request because Streamable
  HTTP re-carries it on every POST.
