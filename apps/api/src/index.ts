import { app } from "./app.ts";
import { runWatchSweep } from "./cron/watch.ts";
import { mcpUnauthorizedBody, resolveMcpIdentity } from "./mcp/auth.ts";
import { setMetricsSink } from "./lib/metrics.ts";

// Durable Object classes must be exported for Wrangler to bind them.
//   RateLimiter — §10 token-bucket DO.
//   McpServerDO — M3.1 McpAgent backing the Streamable HTTP /mcp transport.
export { RateLimiter } from "./do/rate-limiter.ts";
export { McpServerDO } from "./mcp/server.ts";

/**
 * Top-level Worker. The Hono `app` (apps/api/src/app.ts) carries every /api/*
 * route + middleware. This file adds:
 *   - the /mcp transport gate + McpAgent serve() handler (M3.1), and
 *   - the scheduled() cron entry point (M3.6, 6h watch sweep),
 * and exports the Durable Object classes wrangler.jsonc binds.
 *
 * Route map (mounted across this file + app.ts):
 *   M0: /healthz                              (app.ts)
 *   M1: /api/check, /api/suggest              (app.ts; behind rate limiting — §10)
 *   M2: /api/namespace, /api/deepcheck        (app.ts; §8b enrichment)
 *   M3: /api/watchlist (API-key auth, app.ts), /mcp (this file), 6h cron sweep
 *
 * Variables.identity is populated by authMiddleware on every /api/* request
 * (null for anonymous callers, { userId, tier } for a verified Bearer key). It
 * is non-blocking: a missing/invalid key downgrades to anon rather than failing.
 */
export interface Env {
  // Bindings
  CACHE: KVNamespace;
  DB: D1Database;
  AI: Ai; // Workers AI binding; name-gen routes through the AI Gateway via { gateway: { id } }.
  RATE_LIMITER: DurableObjectNamespace; // §10 token-bucket DO
  // T2 — Analytics Engine dataset (optional at runtime: tests and older
  // deploys omit it; emitMetric degrades to console-only).
  METRICS?: AnalyticsEngineDataset;
  // M3.1 — McpAgent DO backing /mcp. The binding name "MCP_OBJECT" is fixed by
  // McpAgent.serve() (its default); see apps/api/src/mcp/server.ts.
  MCP_OBJECT: DurableObjectNamespace;
  // Provider selection (ADR-4). "rdap" | "registrar" | "hybrid".
  AVAILABILITY_PROVIDER: string;
  // Gateway routing (per sibling big-data-agent pattern): id passed to ai.run() 3rd-arg.
  AI_GATEWAY_ID?: string;
  NAMEGEN_MODEL?: string; // default @cf/moonshotai/kimi-k2.6
  WEB_ANALYSIS_MODEL?: string; // defaults to NAMEGEN_MODEL; Brave-result review
  // Brand-kit LLM (cheap Kimi call). Defaults to NAMEGEN_MODEL, then kimi-k2.6.
  // NOT a paid Recraft call — the brand kit's palette/typography/voice/tagline
  // are LLM-tailored per (name + idea); only the SVG exports are deterministic.
  BRANDKIT_MODEL?: string;
  // POC-only escape hatch for the remaining Pro-only surfaces (logo refine,
  // deepcheck, professional suggest). When "false", requireProUnlessOpen + the
  // suggest professional gate let anon through (still rate-limited) for live
  // demos. Initial /api/logo is governed by FREE_LOGO_DAILY_BUDGET_CENTS, not
  // this flag. Default unset/"true" keeps these Pro-only. REVERT before launch.
  PRO_GATED?: string;
  // Free initial logos: shared daily budget in cents (default 1000 = $10).
  // "0" (or any invalid value) closes free logos; Pro keys are unaffected.
  // Refinement and other Pro routes stay gated.
  FREE_LOGO_DAILY_BUDGET_CENTS?: unknown;
  // PHASE 1 daily spend guardrail (binding §14; POC). Per-caller USD cap on
  // the PAID Recraft surface (/api/logo + /api/logo/refine share the budget).
  // KV-backed + best-effort; ADDITIONAL to the §10 rate limiter, NOT a Pro
  // gate. Default 5.0 (see core/logo/spend.ts). The cap is read as a NUMBER —
  // set via `wrangler.jsonc` `vars` (JSON number) or via `wrangler secret put`
  // when ready to bind a stringified value (the dailyLogoCap helper only
  // accepts a finite positive number).
  DAILY_LOGO_SPEND_CAP_USD?: number;
  // Secrets — present in deployed envs, absent locally. Code must fail closed if missing.
  CF_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_REGISTRAR_API_TOKEN?: string;
  AI_GATEWAY_TOKEN?: string; // only for external (non-Workers-AI) providers
  TURNSTILE_SECRET?: string;
  EMAIL_API_KEY?: string;
  TURNSTILE_SITE_KEY?: string;
  // Emergency opt-out only: set exactly "false" to disable anonymous Turnstile.
  // Omit in normal environments so enforcement stays fail-closed by default.
  TURNSTILE_ENABLED?: string;
  GITHUB_TOKEN?: string; // §8b: read-only PAT, lifts github namespace checks 60/h → 5000/h
  // Issue #6 — optional Docker Hub creds; docker namespace probes 429 from
  // shared Worker egress IPs without them (unknown), authenticated retry with.
  DOCKERHUB_USERNAME?: string;
  DOCKERHUB_PAT?: string;
  FIRECRAWL_API_KEY?: string; // stored; NOT used in domainagent per §14 (P12)
  BRAVE_API_KEY?: string; // §8b v2 deep check + professional-ready screening
  // P5 — HMAC secret for email-verified access tokens (web quota elevation).
  // Missing → /api/access/* 503s and suggest/rewrite ignore x-access-token
  // (the tier degrades to "off", never to "insecure"). Rotate to revoke all.
  ACCESS_TOKEN_SECRET?: string;
  // M3.7 — email dispatcher (spec §11). "log" (default; console only, dev/staging)
  // or "resend" (POST api.resend.com/emails Bearer EMAIL_API_KEY). When "resend"
  // is selected and EMAIL_API_KEY is missing, the adapter FAILS CLOSED (§14).
  EMAIL_ADAPTER?: string;
  // M3.7 — verified sender (e.g. "Domain Idea Agent <notify@yourdomain.com>").
  // Required for real sends; defaults to Resend's sandbox sender for tests.
  EMAIL_FROM?: string;
  // Cloudflare Email Service binding (native, no API key). Used when
  // EMAIL_ADAPTER=cf. Requires the domain onboarded for SPF/DKIM/DMARC.
  SEND_EMAIL?: {
    send(msg: {
      to: string;
      from: string;
      subject: string;
      text: string;
      html?: string;
    }): Promise<{ messageId: string }>;
  };
}

/**
 * M3.1 — /mcp transport gate.
 *
 * MCP is an AUTHENTICATED surface (IMPLEMENTATION_PLAN.md M3.1): anonymous
 * callers are denied before the McpAgent DO ever runs. The gate verifies the
 * Bearer key against D1 (hash → UNIQUE lookup → constant-time compare) using the
 * SAME primitives as apps/api/src/middleware/auth.ts; if identity resolves null
 * (no key / malformed / unknown) we return 401 `unauthorized`. The original
 * request — Authorization header and all — is then handed to McpServerDO.serve()
 * which routes it to the McpAgent DO for the Streamable HTTP transport.
 *
 * The serve() handler forwards every original header (incl. `authorization`)
 * onto the DO's fetch, so the McpAgent re-captures the Bearer key per request
 * and threads it into the in-process /api/* subrequests its tools make — which
 * means authMiddleware re-runs inside each tool call and entitlement (Pro gating,
 * per-key rate buckets) is applied uniformly with the HTTP API.
 */
app.all("/mcp/*", async (c) => {
  const identity = await resolveMcpIdentity(c.env, c.req.header("authorization"));
  if (identity === null) {
    return c.json(mcpUnauthorizedBody, 401, {
      // RFC 9728 advertises the auth scheme clients should use. MCP clients
      // (Claude Code, Inspector) read this to discover they must send a Bearer
      // key; pointing them at the /api shell is enough — no OAuth server here.
      "WWW-Authenticate": 'Bearer realm="Domain Idea Agent MCP"',
    });
  }
  // identity is now verified; hand off to the McpAgent serve() handler. It
  // derives the DO id from the Mcp-Session-Id header (or mints one on
  // `initialize`) and runs the Streamable HTTP transport inside the DO.
  return mcpFetch(c.req.raw, c.env, c.executionCtx);
});

// Lazily build the McpAgent serve() handler so the import of McpServerDO (and
// the agents/mcp + @modelcontextprotocol/sdk it pulls in) is paid only when /mcp
// is first hit, not at Worker boot. `serve()` returns a plain
// `(request, env, ctx) => Promise<Response>`; we cache the function (the path
// and options are fixed) so the per-request cost is one function call.
//
// `ctx` is typed `unknown` because the agents framework's ExecutionContext
// carries a `tracing` field the @cloudflare/workers-types ExecutionContext does
// not declare — a type-only mismatch that has no runtime effect (Workers EC
// exposes tracing at runtime). Loosening the param keeps the cast local instead
// of bleeding agents' types into the Worker entry.
type McpFetchFn = (request: Request, env: Env, ctx: unknown) => Promise<Response>;
let _mcpHandler: McpFetchFn | null = null;
async function mcpFetch(
  request: Request,
  env: Env,
  // `unknown` (not the bare `ExecutionContext` identifier): the `agents`
  // package ships its own generic `ExecutionContext<T>` that shadows the
  // Workers-runtime global here, so the bare name resolves to the wrong type.
  // Hono's `c.executionCtx` is the real Workers EC; `unknown` accepts it and
  // forwards it verbatim to serve().fetch, which only needs it for waitUntil.
  ctx: unknown,
): Promise<Response> {
  if (_mcpHandler === null) {
    // Import inline to keep it out of the /api/* hot path and to avoid any
    // module-init ordering surprise in the Worker entry.
    const { McpServerDO } = await import("./mcp/server.ts");
    _mcpHandler = McpServerDO.serve("/mcp").fetch as unknown as McpFetchFn;
  }
  return _mcpHandler(request, env, ctx);
}

// M3.6 — scheduled() drives the 6h cron sweep declared in wrangler.jsonc
// (`triggers.crons = ["0 */6 * * *"]`). Wrangler requires the default export
// to surface BOTH handlers when a Worker has a cron trigger; we expose them as
// a single object so fetch and scheduled stay mounted together. runWatchSweep
// is bounded + idempotent + never-throwing (see apps/api/src/cron/watch.ts).
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // T2 — bind the Analytics Engine sink once per isolate-constant env.
    setMetricsSink(env.METRICS);
    return app.fetch(request, env, ctx);
  },
  async scheduled(
    event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    void event;
    setMetricsSink(env.METRICS);
    // The sweep is IO-heavy (D1 + provider + email). waitUntil lets the runtime
    // keep the invocation alive past return so a failure surfaces in
    // `wrangler tail` instead of being orphaned.
    ctx.waitUntil(runWatchSweep(env));
  },
};
