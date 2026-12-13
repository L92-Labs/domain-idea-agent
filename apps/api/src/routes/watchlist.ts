import { Hono } from "hono";
import {
  watchlistCreateRequestSchema,
  type WatchlistItem,
} from "@domain-idea-agent/schemas";
import type { Env } from "../index.ts";
import type { AppVariables } from "../middleware/auth.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";
import { validateDomain } from "../core/availability/provider.ts";
import { readAvail } from "../core/cache.ts";
import {
  createWatchlist,
  deleteWatchlist,
  listWatchlists,
  type WatchlistRow,
} from "../core/db.ts";
import { emitMetric } from "../lib/metrics.ts";

/**
 * M3.6 POST/GET/DELETE /api/watchlist (spec §5; P3 amendment).
 *
 * Owns the watchlist lifecycle for a verified identity. Unlike /api/suggest and
 * /api/check (which are anonymous-allowed with auth only elevating limits), the
 * watchlist surface is identity-REQUIRED: a watch has an owner, and there is no
 * useful anonymous behavior.
 *
 * P3 — two identity flavors count as an owner:
 *   - `c.get('identity')` — a Bearer API key (M3, programmatic/MCP callers), or
 *   - `c.get('access')`   — an email-verified access token (P5, browser users),
 * which lets the web UI offer "watch this domain" to verified humans without
 * issuing API keys. Anonymous callers still get 401 — auth/access middleware is
 * non-blocking by design, so this gate lives HERE at the route.
 *
 * P3 — drop-date intel: when the domain is taken AND its availability is in
 * the KV cache with an RDAP-reported expiry, the row records `expires_at`.
 * The cron checks soon-to-expire rows first and the notification email cites
 * the date. Purely informational — never gates watch logic.
 *
 * Routes:
 *   GET    /api/watchlist            — list this user's watches, newest first.
 *   POST   /api/watchlist { domain } — add a watch (idempotent on UNIQUE pair).
 *   DELETE /api/watchlist/:id        — remove a watch (owner-scoped at SQL layer).
 *
 * Ownership is enforced in two places:
 *   - SELECT/DELETE WHERE user_id = ? (apps/api/src/core/db.ts) — the SQL never
 *     returns or removes another user's row even if the id is leaked.
 *   - The identity gate at the top of each handler — anonymous callers never
 * reach the SQL.
 */

export const watchlistRoute = new Hono<{
  Bindings: Env;
  Variables: AppVariables;
}>();

/** 401 body for unauthenticated callers. Distinct from Pro-gate 403. */
const UNAUTHORIZED_BODY = {
  error: {
    code: "unauthorized",
    message: "Watchlists require a verified API key or a verified email.",
  },
} as const;

/** Hard per-user ceiling on active watches (bounds D1 table growth per identity). */
const MAX_WATCHES_PER_USER = 50;

/**
 * Resolve the watch owner. API keys take precedence (a Pro key holder who also
 * verified their email still gets ONE watchlist, keyed by the API identity).
 */
function ownerOf(c: { get(key: "identity" | "access"): unknown }): {
  userId: string;
  kind: "key" | "email";
} | null {
  const identity = c.get("identity");
  if (identity) return { userId: (identity as { userId: string }).userId, kind: "key" };
  const access = c.get("access");
  if (access) return { userId: (access as { userId: string }).userId, kind: "email" };
  return null;
}

/** Map a D1 row (epoch-ms timestamps) to the API shape (ISO strings). */
function rowToItem(r: WatchlistRow): WatchlistItem {
  return {
    id: r.id,
    domain: r.domain,
    status: r.status as WatchlistItem["status"],
    lastCheckedAt:
      r.last_checked_at !== null ? new Date(r.last_checked_at).toISOString() : null,
    notifiedAt:
      r.notified_at !== null ? new Date(r.notified_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    ...(r.expires_at ? { expiresAt: r.expires_at } : {}),
  };
}

// GET /api/watchlist — list this user's watches.
watchlistRoute.get("/api/watchlist", async (c) => {
  const owner = ownerOf(c);
  if (!owner) return c.json(UNAUTHORIZED_BODY, 401);

  const rows = await listWatchlists(c.env.DB, owner.userId);
  return c.json({ items: rows.map(rowToItem) });
});

// POST /api/watchlist { domain } — add a watch.
watchlistRoute.post("/api/watchlist", async (c) => {
  const owner = ownerOf(c);
  if (!owner) return c.json(UNAUTHORIZED_BODY, 401);

  const parsed = await parseBody(c, watchlistCreateRequestSchema);
  if (!parsed.ok) return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);

  // Strict FQDN validation (SSRF guard on the registrar/RDAP sink later used by
  // the cron). Reject anything that isn't a well-formed multi-label domain.
  const domain = validateDomain(parsed.data.domain);
  if (!domain) {
    return errorResponse(
      c,
      "VALIDATION_ERROR",
      "domain: must be a well-formed multi-label domain (e.g. example.com)",
      400,
    );
  }

  // Idempotency: if this (user, domain) is already watched, return the existing
  // row instead of 409-ing. The D1 UNIQUE(user_id, domain) constraint is the
  // last-line guard; we look up first so the happy path is one round-trip and a
  // retry of the same request is a no-op (no second row, no error).
  const existing = await listWatchlists(c.env.DB, owner.userId);
  const prior = existing.find((w) => w.domain === domain);
  if (prior) {
    return c.json({ item: rowToItem(prior) });
  }

  // Per-user row cap (hard ceiling on table growth per identity). A verified
  // free or pro user may hold at most MAX_WATCHES_PER_USER active watches; the
  // rate limit (app.ts) only bounds write velocity, not total volume.
  if (existing.length >= MAX_WATCHES_PER_USER) {
    return errorResponse(
      c,
      "QUOTA_EXCEEDED",
      `watchlist full: at most ${MAX_WATCHES_PER_USER} watches per account; delete one before adding another`,
      422,
    );
  }

  // P3 — record the registry expiry when the availability cache already knows
  // it (the suggest/check flow populates this for taken RDAP domains). Never
  // blocks creation; absent cache → null expiry.
  let expiresAt: string | null = null;
  try {
    const avail = await readAvail(c.env.CACHE, domain);
    if (avail?.available === false && avail.expiresAt) expiresAt = avail.expiresAt;
  } catch {
    // Cache read failure must never block a watch.
  }
  emitMetric("watch.created", { owner: owner.kind, withExpiry: expiresAt !== null });

  let row: WatchlistRow;
  try {
    row = await createWatchlist(c.env.DB, {
      id: crypto.randomUUID(),
      user_id: owner.userId,
      domain,
      created_at: Date.now(),
      expires_at: expiresAt,
    });
  } catch (err) {
    // The UNIQUE pair race (two concurrent POSTs of the same domain) lands here.
    // Re-read so the response is still the canonical row — the caller cannot
    // tell the race happened.
    const after = await listWatchlists(c.env.DB, owner.userId);
    const winner = after.find((w) => w.domain === domain);
    if (winner) {
      return c.json({ item: rowToItem(winner) });
    }
    throw err;
  }
  return c.json({ item: rowToItem(row) }, 201);
});

// DELETE /api/watchlist/:id — remove a watch (owner-scoped at the SQL layer).
watchlistRoute.delete("/api/watchlist/:id", async (c) => {
  const owner = ownerOf(c);
  if (!owner) return c.json(UNAUTHORIZED_BODY, 401);

  const id = c.req.param("id");
  // deleteWatchlist scopes by user_id — a leaked id from another user is a
  // silent no-op (false), which we surface as 404 (the row "does not exist"
  // from this caller's point of view). This avoids an oracle that distinguishes
  // "exists but not yours" from "doesn't exist".
  const removed = await deleteWatchlist(c.env.DB, {
    id,
    user_id: owner.userId,
  });
  if (!removed) {
    return errorResponse(c, "NOT_FOUND", "watchlist item not found", 404);
  }
  return c.json({ deleted: true as const });
});
