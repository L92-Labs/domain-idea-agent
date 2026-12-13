import { Hono } from "hono";
import {
  shortlistCreateRequestSchema,
  type ShortlistSnapshot,
} from "@domain-idea-agent/schemas";
import type { Env } from "../index.ts";
import type { AppVariables } from "../middleware/auth.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";
import { createShortlist, getShortlist } from "../core/db.ts";
import { emitMetric } from "../lib/metrics.ts";

/**
 * P4 — shareable shortlists.
 *
 *   POST /api/shortlist      { idea?, results: NameResult[] (1..25) }
 *                           → { id }  (client composes /s/<id>)
 *   GET  /api/shortlist/:id → stored snapshot verbatim + createdAt
 *
 * These are capability URLs, not access-controlled documents: the id IS the
 * secret (random 12-char token, 36^12 ≈ 4.7e18). No auth, no PII — the POST
 * body stores only what the creator chose to publish. Anonymous writes are
 * abuse-bounded by the `shortlist` rate bucket; reads are cheap D1 lookups
 * and unauthenticated by design (a shared link must open for anyone).
 */
export const shortlistRoute = new Hono<{ Bindings: Env; Variables: AppVariables }>();

const ID_ALPHABET = "abcdefghijkmnopqrstuvwxyz23456789"; // no 0/o/1/l lookalikes
const ID_LENGTH = 12;

/** Random URL-safe id from the CSPRNG (Workers: crypto.getRandomValues). */
export function mintShortlistId(): string {
  const bytes = new Uint8Array(ID_LENGTH);
  crypto.getRandomValues(bytes);
  let id = "";
  for (const b of bytes) id += ID_ALPHABET[b % ID_ALPHABET.length];
  return id;
}

shortlistRoute.post("/api/shortlist", async (c) => {
  const parsed = await parseBody(c, shortlistCreateRequestSchema);
  if (!parsed.ok) {
    return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);
  }

  const snapshot: ShortlistSnapshot = {
    ...(parsed.data.idea ? { idea: parsed.data.idea } : {}),
    results: parsed.data.results,
  };

  // Retry once on the (astronomically unlikely) id collision.
  for (let attempt = 0; attempt < 2; attempt++) {
    const id = mintShortlistId();
    try {
      await createShortlist(c.env.DB, {
        id,
        payload: JSON.stringify(snapshot),
        created_at: Date.now(),
      });
      emitMetric("shortlist.created", { size: snapshot.results.length });
      return c.json({ id });
    } catch {
      // UNIQUE collision or transient D1 error — retry once, then give up.
      if (attempt === 1) {
        return errorResponse(
          c,
          "SHORTLIST_WRITE_FAILED",
          "Could not create the share link. Try again.",
          503,
        );
      }
    }
  }
  // Unreachable (loop returns), satisfies the type checker.
  return errorResponse(c, "SHORTLIST_WRITE_FAILED", "Could not create the share link.", 503);
});

shortlistRoute.get("/api/shortlist/:id", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-z0-9]{6,32}$/.test(id)) {
    return errorResponse(c, "NOT_FOUND", "Shortlist not found.", 404);
  }
  const row = await getShortlist(c.env.DB, id);
  if (!row) {
    return errorResponse(c, "NOT_FOUND", "Shortlist not found.", 404);
  }
  let shortlist: ShortlistSnapshot;
  try {
    shortlist = JSON.parse(row.payload) as ShortlistSnapshot;
  } catch {
    return errorResponse(c, "SHORTLIST_CORRUPT", "Shortlist data is unreadable.", 502);
  }
  return c.json({
    id: row.id,
    shortlist,
    createdAt: new Date(row.created_at).toISOString(),
  });
});
