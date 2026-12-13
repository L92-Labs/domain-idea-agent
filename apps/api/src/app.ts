import { Hono } from "hono";
import { cors } from "hono/cors";
import { healthRoute } from "./routes/health.ts";
import { checkRoute } from "./routes/check.ts";
import { suggestRoute } from "./routes/suggest.ts";
import { namespaceRoute } from "./routes/namespace.ts";
import { deepcheckRoute } from "./routes/deepcheck.ts";
import { rewriteRoute } from "./routes/rewrite.ts";
import { watchlistRoute } from "./routes/watchlist.ts";
import { eventRoute } from "./routes/event.ts";
import { handoffRoute } from "./routes/handoff.ts";
import { logoRoute } from "./routes/logo.ts";
import { brandKitRoute } from "./routes/brand-kit.ts";
import { shortlistRoute } from "./routes/shortlist.ts";
import { rateLimit } from "./middleware/rateLimit.ts";
import { authMiddleware, type AppVariables } from "./middleware/auth.ts";
import { accessMiddleware } from "./middleware/access.ts";
import { requireProUnlessOpen, requireLogoAccess } from "./middleware/requirePro.ts";
import type { Env } from "./index.ts";
import { accessRoute } from "./routes/access.ts";

/**
 * The Hono application, extracted from index.ts so the MCP server
 * (apps/api/src/mcp/server.ts) can invoke the SAME routes IN-PROCESS via
 * `app.fetch(internalRequest, env)` without a runtime circular import.
 *
 * Dependency direction (runtime, NOT type-only):
 *   index.ts -> app.ts (the app)
 *   index.ts -> mcp/server.ts (the McpServerDO class, exported for wrangler)
 *   mcp/server.ts -> app.ts (internal subrequests for the MCP tools)
 *   app.ts -> routes/middleware only (which type-import Env from index.ts —
 *             erased at runtime, so there is NO runtime cycle back to index.ts).
 *
 * Everything that the public Worker exposes under /api/* is mounted here. The
 * /mcp transport gate + serve() handler are mounted in index.ts (they need the
 * McpServerDO class, which would create a cycle if it lived here).
 */
export const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

// CORS: the web worker (apps/web) calls this API from a different origin.
const ALLOWED_ORIGINS = new Set([
  "http://localhost:3000",
  "http://127.0.0.1:3000",
]);
app.use(
  "/api/*",
  cors({
    origin: (origin) => (origin && ALLOWED_ORIGINS.has(origin) ? origin : null),
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["content-type", "authorization"],
    maxAge: 86400,
  }),
);

// M3 identity resolution (spec §5). Runs BEFORE rate limiting so downstream
// middleware can read `c.get('identity')` to apply tier-scoped buckets + Pro
// gating (later M3 phases). Non-blocking: a missing/invalid key → identity null
// (anonymous), identical to pre-M3 behavior. M1/M2 routes are unchanged.
app.use("/api/*", authMiddleware());

// §10 rate limiting on the public write paths (token-bucket DO). M3.4: the
// bucket is tier-derived — rateLimit reads c.get('identity') (set by
// authMiddleware above), so a verified Pro key gets elevated, key-scoped quotas
// while everyone else stays on the per-IP anon bucket. The DO is unchanged; it
// still receives (limit, window) per call.
// P5 — email-verified quota elevation: resolve the x-access-token identity
// BEFORE the suggest/rewrite/deepcheck buckets so rateLimit can key those
// buckets off the verified account instead of the raw IP. Non-blocking: an
// absent/invalid token degrades to anonymous. Order matters: accessMiddleware
// MUST precede rateLimit on the same path.
app.use("/api/suggest", accessMiddleware());
app.use("/api/suggest", rateLimit("suggest"));
// P2 — the NDJSON stream shares the suggest bucket (same cost profile: one
// name-gen call + availability batch per request).
app.use("/api/suggest/stream", accessMiddleware());
app.use("/api/suggest/stream", rateLimit("suggest"));
app.use("/api/rewrite", accessMiddleware());
app.use("/api/deepcheck", accessMiddleware());
app.use("/api/check", rateLimit("check"));
app.use("/api/rewrite", rateLimit("suggest"));
app.use("/api/deepcheck", rateLimit("deepcheck"));
app.use("/api/namespace", rateLimit("namespace")); // §8b: 30/hour/IP anon bucket
// M3.6 — watchlist writes are identity-required at the route, but still
// abuse-bounded by the IP/key bucket (free 30/h, pro 200/h) + a per-user row
// cap (routes/watchlist.ts). P3: accessMiddleware resolves the email-verified
// identity FIRST so the route can accept browser watchers too.
app.use("/api/watchlist", accessMiddleware());
app.use("/api/watchlist", rateLimit("watchlist"));
// M3.8 — anonymous client-event ingestion. 60/h/IP (see middleware/rateLimit.ts).
app.use("/api/event", rateLimit("event"));
// Brand-kit logo generation (binding Notion "Logo Identity Spec — Jul 19,
// 2026"). Free initial logos: non-Pro callers get 12/h (per IP, or per key for
// IP-less MCP subrequests) plus the shared daily budget; Pro keys get 200/h.
app.use("/api/logo", rateLimit("logo"));
// POST /api/logo/refine — Pro Recraft refinement of a selected mark ($0.30,
// opt-in). Shares the 'logo' rate-limit bucket + Pro gate so the paid surface
// stays abuse-bounded and anon/free callers are 403'd before the handler.
app.use("/api/logo/refine", rateLimit("logo"));
// Brand-kit LLM-tailored identity (binding Notion "Logo Identity Spec"). NOT
// Pro-gated (cheap Kimi call, like /api/suggest) but IS rate-limited (anon
// 20/h, pro 60/h) so the per-IP LLM spend stays bounded. The middleware path
// matches the route's public URL (/api/brand-kit) so the bucket actually fires.
app.use("/api/brand-kit", rateLimit("brandkit"));
// P4 — shareable shortlist writes (POST /api/shortlist). One D1 row per call;
// bounded so a single IP cannot fill the table via rapid POSTs.
app.use("/api/shortlist", rateLimit("shortlist"));
// P5 — email-capture access tier (code request + verify).
app.use("/api/access/request", rateLimit("access"));
app.use("/api/access/verify", rateLimit("accessVerify"));
// P6 — self-serve key issuance: resolve the access identity BEFORE the bucket.
app.use("/api/access/key", accessMiddleware());
app.use("/api/access/key", rateLimit("accessKey"));

// M3.5 Pro gating (decision #8). /api/deepcheck is Pro-only: a non-Pro caller
// (anon or free tier) gets 403 `forbidden` — placed AFTER rate limiting so anon
// traffic to this route is still abuse-bounded by the IP bucket before the 403.
// Professional-ready /api/suggest mode is gated INSIDE the route (it needs the
// parsed mode); see routes/suggest.ts.
app.use("/api/deepcheck", requireProUnlessOpen);
// Initial logos are free (permanent, bounded by FREE_LOGO_DAILY_BUDGET_CENTS).
// Refinement and other paid surfaces retain the normal Pro gate.
app.use("/api/logo", requireLogoAccess);
// Refine route inherits the same Pro gate (it is a PAID $0.30 call; binding
// policy: Pro refinement is opt-in only).
app.use("/api/logo/refine", requireProUnlessOpen);

app.route("/", healthRoute);
app.route("/", checkRoute);
app.route("/", suggestRoute);
app.route("/", rewriteRoute);
app.route("/", namespaceRoute); // §8b: POST /api/namespace
app.route("/", deepcheckRoute); // §8b v2: POST /api/deepcheck
app.route("/", watchlistRoute); // M3.6: /api/watchlist (auth-required)
app.route("/", eventRoute); // M3.8: POST /api/event (anon, allowlisted)
app.route("/", handoffRoute); // M3.8: GET /api/handoff (counted redirect)
app.route("/", logoRoute); // brand-kit: POST /api/logo (free tier + Pro; refine Pro-only)
app.route("/", brandKitRoute); // brand-kit: POST /api/brand-kit (LLM-tailored identity, rate-limited)
app.route("/", shortlistRoute); // P4: POST /api/shortlist + GET /api/shortlist/:id
app.route("/", accessRoute); // P5: POST /api/access/request + /api/access/verify

app.notFound((c) =>
  c.json({ error: { code: "NOT_FOUND", message: "Route not found." } }, 404),
);

app.onError((error, c) => {
  console.error("unhandled request error", error);
  return c.json(
    { error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred." } },
    500,
  );
});
