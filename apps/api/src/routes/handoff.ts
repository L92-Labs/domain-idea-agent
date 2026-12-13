import { Hono } from "hono";
import type { Env } from "../index.ts";
import type { AppVariables } from "../middleware/auth.ts";
import { emitMetric } from "../lib/metrics.ts";
import { validateDomain } from "../core/availability/provider.ts";
import { CF_REGISTRAR_HANDOFF_URL } from "../core/availability/registrar.ts";

/**
 * M3.8 — GET /api/handoff (spec §5/§15; IMPLEMENTATION_PLAN.md M3.8).
 *
 * Counted redirect to the account-neutral Cloudflare Registrar handoff URL
 * (the same one the registrar provider returns as `registerUrl`). It exists so
 * the "user clicked Buy" conversion event is measurable SERVER-SIDE, not only
 * through a best-effort JS `fetch` to `/api/event` that can be lost on tab
 * close or popup-blocked navigations.
 *
 * Why a server-side redirect vs. only emitting from the client:
 *   - The redirect is the navigation itself. The emit happens before the 302,
 *     so a successful log line == a real user actually reached Cloudflare.
 *   - Works without JS (a direct link click or a curl follow still records).
 *
 * Account-neutral (binding, §14): we 302 to the hardcoded
 * CF_REGISTRAR_HANDOFF_URL — no account id, no operator info, no per-user
 * token. The `domain` query is used ONLY to derive the TLD for the metric
 * (so the operator can see which endings convert); it is never forwarded.
 *
 * Privacy: domain is already in the public /api/suggest response (it's the
 * thing the user just searched for). Logging it would not be a regression,
 * but we keep ONLY the TLD on the metric line to stay narrowly scoped — the
 * conversion question is "which endings get bought", not "which exact name".
 *
 * No rate limiting: the endpoint is a 302 to a static URL with a single log
 * line. It is no more abusable than the existing /healthz surface; the cost of
 * a flood is bounded by Workers log retention and is, by design, the operator's
 * signal that something is wrong. (A misbehaving crawler hitting this URL
 * cannot leak an account id or trigger a paid call.)
 */
export const handoffRoute = new Hono<{ Bindings: Env; Variables: AppVariables }>();

handoffRoute.get("/api/handoff", async (c) => {
  const rawDomain = c.req.query("domain") ?? "";
  const domain = validateDomain(rawDomain);

  // Even on an invalid domain we still 302 to the registrar — the navigation
  // intent was real, and "user typed a bad URL" should not strand them on a
  // 404. We just log `tld: null` so the operator sees the malformed count.
  const tld = domain ? domain.split(".").pop() ?? null : null;

  emitMetric("handoff.click", { source: "redirect", tld });

  return c.redirect(CF_REGISTRAR_HANDOFF_URL, 302);
});
