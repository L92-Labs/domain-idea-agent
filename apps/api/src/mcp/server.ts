import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Env } from "../index.ts";
import { emitMetric } from "../lib/metrics.ts";
import { clientIpFromHeaders } from "../core/logo/spend.ts";
import { registerMcpTools, MCP_TOOL_NAMES } from "./register.ts";

/**
 * M3.1 — McpAgent Durable Object backing the /mcp Streamable HTTP transport
 * (spec §5; IMPLEMENTATION_PLAN.md M3.1; agents-framework pattern).
 *
 * Why a DO (not the stateless `createMcpHandler`): the task plan mandates the
 * McpAgent DO pattern + an `MCP_OBJECT` wrangler binding + a `v2-mcp` migration.
 * The DO also gives the Streamable HTTP transport a per-session home for its
 * transport state, which the agents framework persists in the DO's SQLite
 * storage (so a dropped SSE stream can resume via Last-Event-ID).
 *
 * Tool set (6 — grew past IMPLEMENTATION_PLAN.md M3.1's original four):
 *   suggest_domains     wraps /api/suggest (explore default; professional=Pro)
 *   check_availability  wraps /api/check
 *   check_namespace     wraps /api/namespace
 *   watch_domain        wraps /api/watchlist (owner-scoped to the caller)
 *   generate_logo       wraps /api/logo (free within the shared daily budget)
 *   derive_brand_kit    wraps /api/brand-kit
 *
 * The tool registrations live in apps/api/src/mcp/register.ts so snapshots and
 * tool-listing tests can run them on a standalone McpServer with no DO. Each
 * handler delegates to apps/api/src/mcp/handlers.ts, which issues an in-process
 * subrequest to the corresponding /api/* route forwarding the caller's Bearer
 * key — so auth, rate limiting, Pro gating, and caching are uniform with the
 * HTTP API. See handlers.ts for why that's load-bearing.
 *
 * Auth: the /mcp Hono gate (apps/api/src/index.ts) verifies the Bearer key and
 * 401s anonymous callers BEFORE this DO runs. The serve() handler then forwards
 * every original header (Authorization included) onto our `fetch()` override,
 * which stashes the key in `currentAuth` for the duration of this POST's tool
 * call. The key is NEVER persisted (transient instance field); it is re-read
 * on every POST because every MCP request re-carries it.
 */
export class McpServerDO extends McpAgent<Env> {
  // The MCP server instance. Name+version are advertised in `initialize`
  // responses so clients (Inspector, Claude Code) can label the server.
  server = new McpServer({
    name: "domain-idea-agent",
    version: "0.1.0",
  });

  /**
   * Transient per-POST capture of the caller's Authorization header. The serve()
   * handler forwards the original request headers into our fetch(); we read the
   * key here and thread it into the in-process subrequests our tools issue.
   *
   * NOT persisted: Durable Object storage is never written from this field. It
   * is valid only for the lifetime of the current request, and re-captured on
   * the next POST (MCP Streamable HTTP carries Authorization on every request).
   * One DO instance == one MCP session (the framework keys the DO by session
   * id), so there is no cross-session leakage.
   */
  private currentAuth: string | null = null;

  /**
   * Transient per-POST capture of the caller's client IP (cf-connecting-ip,
   * falling back to the first x-forwarded-for hop), threaded into the
   * in-process subrequests so FREE MCP callers bucket by their machine (the
   * 12/h IP bucket + the free fair-share) exactly like HTTP callers, instead
   * of drawing a separate key:<userId> share next to the same machine's
   * anonymous browser traffic. Same lifetime rules as currentAuth.
   */
  private currentClientIp: string | null = null;

  /**
   * Capture the Authorization header from each incoming POST before delegating
   * to the framework's transport handling. `super.fetch` runs the Streamable
   * HTTP transport (WS upgrade, session state, message dispatch); we only
   * pre-read one header, which cannot perturb that flow.
   */
  override async fetch(request: Request): Promise<Response> {
    this.currentAuth = request.headers.get("authorization");
    this.currentClientIp = clientIpFromHeaders(request.headers) ?? null;
    return super.fetch(request);
  }

  /**
   * Register the tools via the shared registerMcpTools helper (also used
   * by snapshot generation + tool-listing tests). Runs once per DO instance
   * (per session) on first activation.
   */
  async init(): Promise<void> {
    registerMcpTools(this.server, {
      env: this.env,
      getAuth: () => this.currentAuth,
      getClientIp: () => this.currentClientIp,
    });
    // Count from the single source of truth (register.ts's MCP_TOOL_NAMES) —
    // a hardcoded 4 went stale when generate_logo + derive_brand_kit landed.
    emitMetric("mcp.init", { tools: MCP_TOOL_NAMES.length });
  }
}
