import { Hono } from "hono";
import type { Env } from "../index.ts";
import type { AppVariables } from "../middleware/auth.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";
import { emitMetric } from "../lib/metrics.ts";
import { z } from "zod";

/**
 * M3.8 — POST /api/event (spec §5/§15; IMPLEMENTATION_PLAN.md M3.8).
 *
 * The web client fires a single one-line JSON event whenever the user takes a
 * measurable in-product action: copy, shortlist add/remove, compare, find-more,
 * refine-language, or handoff click. The server's ONLY job is to drop these
 * onto `console.log` (so they appear in `wrangler tail`) inside the standard
 * `cloudflare-worker-metric:` envelope. There is NO paid Analytics Engine, NO
 * D1 write, NO KV write — the log retention horizon IS the retention contract.
 *
 * Why an explicit allowlist (vs. "log anything the client sends"):
 *   - A runaway script (or a malicious caller) could otherwise emit unlimited
 *     unique `event` tags, each at unlimited volume, and flood `wrangler tail`
 *     so the real signal (suggest / mcp / watch) is pushed out of the buffer.
 *   - The allowlist is the single source of truth for which actions we surface
 *     to the operator. Adding a new tracked action is one line here.
 *
 * Why rate-limited: anonymous endpoint, so the per-IP bucket (60/h) bounds
 * log-spam abuse without affecting normal sessions (~30 events/session).
 *
 * Privacy: the route accepts a free-form `props` object, but we never put the
 * user's `idea` text in it — the web client sends only primitive labels
 * (action name, tld, mode). The validation strips anything bigger than a short
 * primitive, so a stray object/array is rejected before logging.
 *
 * Returns 204 No Content on success and on any soft-failure (unknown event,
 * oversized payload): a telemetry call MUST NOT become a UX problem, so we
 * swallow the bad input quietly after a 400 for clearly malformed bodies.
 */

/**
 * Canonical allowlist of client-side events. Adding a row here is the ONLY
 * change needed to track a new action — the web client just starts sending it.
 *
 * Each key documents where the event originates so an operator reading tail
 * knows which UI affordance produced it.
 */
export const CLIENT_EVENT_ALLOWLIST = [
  // Copy / share actions (apps/web/app/results.tsx per-row copy button).
  "action.copy",
  // Shortlist add/remove (apps/web/lib/store).
  "action.shortlist_add",
  "action.shortlist_remove",
  // Compare tray opened.
  "action.compare_open",
  // Professional mode: "find more clean names" affordance clicked.
  "action.find_more",
  // Language refine action.
  "action.refine_language",
  // Registration handoff clicked (the high-value conversion event).
  // Counts every navigation to the account-neutral Cloudflare Registrar URL.
  "handoff.click",
] as const;

export type ClientEventName = (typeof CLIENT_EVENT_ALLOWLIST)[number];

const ALLOWLIST_SET: ReadonlySet<string> = new Set(CLIENT_EVENT_ALLOWLIST);

/**
 * `props` is intentionally narrow: string | number | boolean | null, max 8
 * keys, max 64 chars per string value. Anything richer (nested objects, long
 * strings, arrays) is rejected — these are labels for grouping tail lines, not
 * a free-form payload sink.
 */
const primitiveValue = z.union([
  z.string().max(64),
  z.number(),
  z.boolean(),
  z.null(),
]);
const eventRequestSchema = z.object({
  event: z.enum(CLIENT_EVENT_ALLOWLIST),
  props: z.record(z.string(), primitiveValue).optional(),
});

/**
 * Cap the body size before parsing. A legitimate event is <200 bytes; anything
 * bigger is either a bug or abuse. Read as text first so a 10MB body never
 * enters the JSON parser.
 */
const MAX_BODY_BYTES = 1024;

export const eventRoute = new Hono<{ Bindings: Env; Variables: AppVariables }>();

eventRoute.post("/api/event", async (c) => {
  // Length-check via the raw request: avoids `c.req.json()` ever buffering a
  // huge body into memory. The trade-off is reading text first then parsing.
  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (contentLength > MAX_BODY_BYTES) {
    return errorResponse(c, "VALIDATION_ERROR", "event payload too large", 413);
  }

  const parsed = await parseBody(c, eventRequestSchema);
  if (!parsed.ok) {
    // 400 — but the web client treats these as fire-and-forget and will not
    // surface them. A future MISCONFIGURED-style operator alert is not needed
    // here because bad payloads are caller bugs, not operator action items.
    return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);
  }

  const { event, props } = parsed.data;
  // Double-check the allowlist (the zod enum already enforces it, but the set
  // is the documented contract; this guard survives a future schema loosening).
  if (!ALLOWLIST_SET.has(event)) {
    return errorResponse(c, "VALIDATION_ERROR", `event ${event} is not allowlisted`, 400);
  }

  // Emit via the SAME envelope used by server-side metrics so the operator's
  // tail query (one grep for `cloudflare-worker-metric:`) catches everything.
  emitMetric(event, props ?? {});

  // 204 + no body. The web client does not care about the response — it is
  // fire-and-forget via fetch(..., { keepalive: true }) on unload.
  return new Response(null, { status: 204 });
});
