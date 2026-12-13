import { app } from "../app.ts";
import type { Env } from "../index.ts";
import { emitMetric, startTimer } from "../lib/metrics.ts";
import type {
  McpBrandKitInput,
  McpCheckInput,
  McpLogoInput,
  McpNamespaceInput,
  McpSuggestInput,
  McpWatchInput,
} from "@domain-idea-agent/schemas";
import {
  foldSuggestEvents,
  type SuggestEvent,
} from "../core/pipeline/events.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/**
 * M3.1 — MCP tool handlers (spec §5; IMPLEMENTATION_PLAN.md M3.1).
 *
 * Each handler "wraps" its HTTP route by issuing an IN-PROCESS subrequest via
 * `app.fetch(internalRequest, env)`. This is deliberate:
 *
 *   1. Zero pipeline duplication. The 850-line suggest pipeline, the hybrid
 *      availability provider, the namespace enricher, and the watchlist CRUD
 *      each live in exactly one place (their route). The MCP tools call them.
 *   2. Uniform gates. The internal subrequest carries the caller's Bearer key,
 *      so authMiddleware re-runs (re-resolving identity), rateLimit applies the
 *      tier-correct bucket (Pro keys get their own per-key quota), requirePro
 *      enforces /api/deepcheck, and the suggest route's Pro gate enforces the
 *      `professional` mode. An MCP caller and an HTTP caller CANNOT diverge in
 *      entitlement — they hit the identical code path.
 *   3. Testability. The handlers are plain async functions: a unit test calls
 *      `suggestDomains(env, authHeader, args)` against a miniflare env and
 *      asserts the structured JSON it returns, with no MCP transport at all.
 *
 * The McpAgent (apps/api/src/mcp/server.ts) captures the Bearer key from its
 * incoming request per POST and passes it here as `authHeader`. That key is
 * NEVER persisted — it lives only for the duration of the tool call.
 *
 * Return shape: the standard MCP tool result. The route's JSON body is returned
 * verbatim as `text` content (UTF-8 JSON); MCP clients (Claude Code, Inspector)
 * parse it. Non-2xx route responses become `isError: true` with the route's own
 * `{ error: { code, message } }` envelope, so a Pro-required 403 or a rate
 * limit 429 surfaces to the agent exactly as it would to an HTTP client.
 */

/** MCP tool result — aliased to the SDK's CallToolResult so tool callbacks in
 * server.ts satisfy `server.tool(...)`'s return-type contract verbatim. */
export type McpToolResult = CallToolResult;

/** Internal-origin base for in-process subrequests. Host is irrelevant — the */
const INTERNAL_ORIGIN = "http://mcp.local";

/**
 * Issue an in-process JSON subrequest to a /api/* route, forwarding the
 * verified Bearer key so authMiddleware + rateLimit + entitlement run normally.
 * Returns the route's JSON body and status. Never throws — a thrown subrequest
 * becomes a structured 500-style MCP error so the agent sees a clean failure.
 */
async function callRoute(
  env: Env,
  authHeader: string | null,
  path: string,
  body: unknown,
  clientIp?: string | null,
): Promise<{ status: number; json: unknown }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  // Forward the verified key so the wrapped route re-resolves identity through
  // the canonical authMiddleware (D1 hash lookup + constant-time compare). The
  // gate already verified this key; the second lookup is the price of reusing
  // the route's tier-scoped rate bucket + Pro gate unchanged.
  if (authHeader) headers.authorization = authHeader;
  // Forward the MCP client's IP so the wrapped route buckets FREE callers by
  // their machine (the 12/h IP bucket + the free fair-share), exactly like an
  // HTTP caller. Without it the in-process subrequest is IP-less and a free
  // MCP key would draw a second, separate share next to the same machine's
  // anonymous browser traffic.
  if (clientIp) headers["cf-connecting-ip"] = clientIp;
  const req = new Request(`${INTERNAL_ORIGIN}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const res = await app.fetch(req, env);
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

/**
 * Wrap a route response as an MCP tool result (2xx → data; else → isError).
 *
 * M3.8 — every tool emits ONE `mcp.tool` metric line carrying tool/status/ok
 * plus a `durationMs` (so the weekly tail query can compute p50/p95 per tool).
 * A previous `mcp.suggest` event was removed: it duplicated `mcp.tool` for one
 * tool only, and a single canonical event keeps the rollup query a one-liner.
 */
function toToolResult(
  tool: string,
  status: number,
  json: unknown,
  durationMs?: number,
): McpToolResult {
  const text = JSON.stringify(json ?? { status });
  const isError = status < 200 || status >= 300;
  const fields: Record<string, unknown> = { tool, status, ok: !isError };
  if (durationMs !== undefined) fields.durationMs = durationMs;
  emitMetric("mcp.tool", fields);
  return { content: [{ type: "text", text }], isError: isError || undefined };
}

/**
 * suggest_domains — wraps POST /api/suggest. Explore mode is the default;
 * `searchMode: "professional"` requires a Pro key (the route enforces it and
 * returns 403 `forbidden` otherwise, which surfaces here as isError).
 */
/**
 * Optional MCP progress surface (issue #8): when the calling client supplied a
 * `progressToken` in the tools/call `_meta`, the suggest handler consumes the
 * pipeline's NDJSON stream and emits a `notifications/progress` per stage
 * event, so clients with generous activity-based read timeouts hold the
 * connection open legitimately instead of killing a silent 60-90s request.
 */
export interface McpProgress {
  progressToken: unknown;
  sendNotification: (notification: Record<string, unknown>) => Promise<void>;
}

function describeSuggestEvent(event: SuggestEvent): string {
  if (event.type === "status") return `${event.stage} (round ${event.round})`;
  if (event.type === "error") return `error: ${event.code}`;
  return event.type;
}

async function suggestDomainsWithProgress(
  env: Env,
  authHeader: string | null,
  args: McpSuggestInput,
  clientIp: string | null | undefined,
  progress: McpProgress,
): Promise<{ status: number; json: unknown } | null> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/x-ndjson",
  };
  if (authHeader) headers.authorization = authHeader;
  if (clientIp) headers["cf-connecting-ip"] = clientIp;
  const constraints: Record<string, unknown> = {};
  if (args.direction !== undefined) constraints.direction = args.direction;
  if (args.tlds !== undefined) constraints.tlds = args.tlds;
  if (args.count !== undefined) constraints.count = args.count;
  if (args.language !== undefined) constraints.language = args.language;
  if (args.searchMode !== undefined) constraints.searchMode = args.searchMode;
  const body: Record<string, unknown> = { idea: args.idea };
  if (Object.keys(constraints).length > 0) body.constraints = constraints;

  let res: Response;
  try {
    res = await app.fetch(
      new Request(`${INTERNAL_ORIGIN}/api/suggest/stream`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
      env,
    );
  } catch {
    return null; // fall back to the plain JSON route
  }
  // Pre-pipeline failures arrive as plain JSON with their normal status codes;
  // pass them through untouched (same contract as callRoute).
  const ctype = res.headers.get("content-type") ?? "";
  if (res.status !== 200 || !ctype.includes("ndjson")) {
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  }
  if (!res.body) return null;

  // Consume the NDJSON event stream, emitting progress per event.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: SuggestEvent[] = [];
  let count = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length > 0) {
          try {
            const event = JSON.parse(line) as SuggestEvent;
            events.push(event);
            count += 1;
            await progress.sendNotification({
              method: "notifications/progress",
              params: {
                progressToken: progress.progressToken,
                progress: count,
                message: describeSuggestEvent(event),
              },
            });
          } catch {
            // A malformed line never kills the tool result; the fold below
            // still sees every well-formed event collected so far.
          }
        }
        nl = buffer.indexOf("\n");
      }
    }
  } catch {
    return null; // stream broke mid-flight — fall back to the JSON route
  }
  try {
    void reader.cancel();
  } catch {
    /* already closed */
  }
  const folded = foldSuggestEvents(events);
  return { status: 200, json: folded };
}

export async function suggestDomains(
  env: Env,
  authHeader: string | null,
  args: McpSuggestInput,
  clientIp?: string | null,
  progress?: McpProgress,
): Promise<McpToolResult> {
  const t = startTimer();
  // Progress path only when the client actually asked for it (a truthy
  // progressToken); otherwise the plain JSON route is strictly simpler.
  if (progress?.progressToken !== undefined && progress.progressToken !== null) {
    const streamed = await suggestDomainsWithProgress(
      env,
      authHeader,
      args,
      clientIp,
      progress,
    );
    if (streamed !== null) {
      return toToolResult("suggest_domains", streamed.status, streamed.json, t.elapsedMs());
    }
    // fall through to the non-streaming path
  }
  // Translate the flat MCP input into the route's { idea, constraints, ... }
  // envelope. `constraints` is optional in the schema; we only set the keys the
  // caller provided so server defaults (TLDs, count, language) still apply.
  const constraints: Record<string, unknown> = {};
  if (args.direction !== undefined) constraints.direction = args.direction;
  if (args.tlds !== undefined) constraints.tlds = args.tlds;
  if (args.count !== undefined) constraints.count = args.count;
  if (args.language !== undefined) constraints.language = args.language;
  if (args.searchMode !== undefined) constraints.searchMode = args.searchMode;
  const body: Record<string, unknown> = { idea: args.idea };
  if (Object.keys(constraints).length > 0) body.constraints = constraints;
  // Authenticated callers skip Turnstile (routes/suggest.ts), so no token here.
  const { status, json } = await callRoute(env, authHeader, "/api/suggest", body, clientIp);
  return toToolResult("suggest_domains", status, json, t.elapsedMs());
}

/** check_availability — wraps POST /api/check. */
export async function checkAvailability(
  env: Env,
  authHeader: string | null,
  args: McpCheckInput,
  clientIp?: string | null,
): Promise<McpToolResult> {
  const t = startTimer();
  const { status, json } = await callRoute(env, authHeader, "/api/check", {
    names: args.names,
  }, clientIp);
  return toToolResult("check_availability", status, json, t.elapsedMs());
}

/** check_namespace — wraps POST /api/namespace. */
export async function checkNamespace(
  env: Env,
  authHeader: string | null,
  args: McpNamespaceInput,
  clientIp?: string | null,
): Promise<McpToolResult> {
  const t = startTimer();
  const body: Record<string, unknown> = { name: args.name };
  if (args.ecosystem !== undefined) body.ecosystem = args.ecosystem;
  if (args.sources !== undefined) body.sources = args.sources;
  const { status, json } = await callRoute(env, authHeader, "/api/namespace", body, clientIp);
  return toToolResult("check_namespace", status, json, t.elapsedMs());
}

/**
 * watch_domain — wraps POST /api/watchlist for the authenticated identity.
 * The route is owner-scoped (it reads identity from authMiddleware, which
 * re-resolves the forwarded Bearer key), so a watch is always created against
 * the caller's own account.
 */
export async function watchDomain(
  env: Env,
  authHeader: string | null,
  args: McpWatchInput,
  clientIp?: string | null,
): Promise<McpToolResult> {
  const t = startTimer();
  const { status, json } = await callRoute(env, authHeader, "/api/watchlist", {
    domain: args.domain,
  }, clientIp);
  return toToolResult("watch_domain", status, json, t.elapsedMs());
}

/**
 * generate_logo — wraps POST /api/logo (Recraft vector logo generation).
 * Free within the shared daily budget (the route's requireLogoAccess gate);
 * Pro keys bypass the shared budget. Returns monochrome concept SVGs.
 */
export async function generateLogo(
  env: Env,
  authHeader: string | null,
  args: McpLogoInput,
  clientIp?: string | null,
): Promise<McpToolResult> {
  const t = startTimer();
  const body: Record<string, unknown> = { name: args.name };
  if (args.brief !== undefined) body.brief = args.brief;
  if (args.style !== undefined) body.style = args.style;
  if (args.concepts !== undefined) body.concepts = args.concepts;
  const { status, json } = await callRoute(env, authHeader, "/api/logo", body, clientIp);
  return toToolResult("generate_logo", status, json, t.elapsedMs());
}

/**
 * derive_brand_kit — wraps POST /api/brand-kit (tailored palette/type/voice).
 * Returns 8 distinct palette options + typography + voice + tagline + tokens +
 * deterministic SVG exports (when markSvg is provided from a logo generation).
 */
export async function deriveBrandKit(
  env: Env,
  authHeader: string | null,
  args: McpBrandKitInput,
  clientIp?: string | null,
): Promise<McpToolResult> {
  const t = startTimer();
  const body: Record<string, unknown> = { name: args.name };
  if (args.idea !== undefined) body.idea = args.idea;
  if (args.markSvg !== undefined) body.markSvg = args.markSvg;
  if (args.paletteAnchor !== undefined) body.paletteAnchor = args.paletteAnchor;
  if (args.fast !== undefined) body.fast = args.fast;
  const { status, json } = await callRoute(env, authHeader, "/api/brand-kit", body, clientIp);
  return toToolResult("derive_brand_kit", status, json, t.elapsedMs());
}
