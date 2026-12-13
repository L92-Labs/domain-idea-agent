import { beforeAll, describe, expect, it } from "vitest";
import { env as cfEnv, SELF } from "cloudflare:test";
import type { Env } from "../src/index.ts";
import { createUser } from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";

/**
 * M3.6 POST/GET/DELETE /api/watchlist (apps/api/src/routes/watchlist.ts).
 *
 * Drives the full mounted Worker (SELF.fetch) so the authMiddleware → route →
 * D1 chain runs end-to-end against miniflare D1. Three surfaces:
 *
 *   - Identity gate: a missing/invalid Bearer returns 401 `unauthorized`. The
 *     watchlist surface is identity-REQUIRED (unlike /api/suggest which is
 *     anonymous-allowed) — watches have owners.
 *   - CRUD: create (POST {domain}), list (GET), delete (DELETE /:id). Each is
 *     scoped to the caller's userId at the SQL layer (no cross-user leak).
 *   - Idempotency: re-POSTing the same (user, domain) returns the existing row
 *     rather than 409-ing, so client retries are safe.
 *
 * Pro/free keys are minted once in beforeAll (real generateApiKey + D1 insert),
 * mirroring entitlement.test.ts. Raw keys never leave this file.
 */

const env = cfEnv as unknown as Env;
const NOW = 1_700_000_000_000;

let freeKey = "";
let otherKey = "";

beforeAll(async () => {
  // Fake-clock deterministic: both beforeAll and route Date.now() (free-running
  // in the route) are fine because we only assert on shape + ordering, not on
  // exact timestamps. The ids below are stable across the suite.
  let mat = await generateApiKey();
  await createUser(env.DB, {
    id: "u_wl_free",
    email: "wl-free@example.com",
    api_key_hash: mat.keyHash,
    api_key_prefix: mat.keyPrefix,
    tier: "free",
    created_at: NOW,
  });
  freeKey = mat.rawKey;

  mat = await generateApiKey();
  await createUser(env.DB, {
    id: "u_wl_other",
    email: "wl-other@example.com",
    api_key_hash: mat.keyHash,
    api_key_prefix: mat.keyPrefix,
    tier: "free",
    created_at: NOW,
  });
  otherKey = mat.rawKey;
});

const UNAUTHORIZED_BODY = {
  error: {
    code: "unauthorized",
    message: "Watchlists require a verified API key or a verified email.",
  },
} as const;

function bearer(key: string): { authorization: string } {
  return { authorization: `Bearer ${key}` };
}

describe("/api/watchlist — identity gate", () => {
  it("GET without Authorization -> 401 unauthorized", async () => {
    const res = await SELF.fetch("http://example.com/api/watchlist");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(UNAUTHORIZED_BODY);
  });

  it("POST without Authorization -> 401 unauthorized", async () => {
    const res = await SELF.fetch("http://example.com/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ domain: "example.com" }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(UNAUTHORIZED_BODY);
  });

  it("DELETE without Authorization -> 401 unauthorized", async () => {
    const res = await SELF.fetch("http://example.com/api/watchlist/wl_x", {
      method: "DELETE",
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(UNAUTHORIZED_BODY);
  });

  it("a well-formed but UNKNOWN Bearer is still 401 (auth middleware downgrades to anon)", async () => {
    const stranger = await generateApiKey(); // not seeded
    const res = await SELF.fetch("http://example.com/api/watchlist", {
      headers: bearer(stranger.rawKey),
    });
    expect(res.status).toBe(401);
  });
});

describe("/api/watchlist — CRUD", () => {
  it("POST {domain} creates a watch, returns 201 with item", async () => {
    const res = await SELF.fetch("http://example.com/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(freeKey) },
      body: JSON.stringify({ domain: "crd-example.com" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      item: { id: string; domain: string; status: string };
    };
    expect(body.item.domain).toBe("crd-example.com");
    expect(body.item.status).toBe("watching");
    expect(body.item.id).toBeTruthy();
  });

  it("GET lists the caller's watches", async () => {
    // free user has at least crd-example.com from the previous test (D1 state
    // persists across tests within this file).
    const res = await SELF.fetch("http://example.com/api/watchlist", {
      headers: bearer(freeKey),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { domain: string }[] };
    const domains = body.items.map((i) => i.domain);
    expect(domains).toContain("crd-example.com");
  });

  it("POST normalizes the domain (uppercase + leading dot stripped)", async () => {
    const res = await SELF.fetch("http://example.com/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(freeKey) },
      body: JSON.stringify({ domain: "NormalizeTest.COM" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { item: { domain: string } };
    expect(body.item.domain).toBe("normalizetest.com");
  });

  it("POST rejects an invalid domain with VALIDATION_ERROR 400", async () => {
    const res = await SELF.fetch("http://example.com/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(freeKey) },
      body: JSON.stringify({ domain: "not_a_domain" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("POST rejects a single-label 'domain' (no TLD)", async () => {
    const res = await SELF.fetch("http://example.com/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(freeKey) },
      body: JSON.stringify({ domain: "localhost" }),
    });
    expect(res.status).toBe(400);
  });

  it("POST is idempotent on (user, domain) — re-POST returns the existing row, no 409", async () => {
    const first = await SELF.fetch("http://example.com/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(freeKey) },
      body: JSON.stringify({ domain: "idem-example.com" }),
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { item: { id: string } };

    const second = await SELF.fetch("http://example.com/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(freeKey) },
      body: JSON.stringify({ domain: "idem-example.com" }),
    });
    // Idempotent: 200 (not 201), same id.
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { item: { id: string } };
    expect(secondBody.item.id).toBe(firstBody.item.id);
  });

  it("DELETE removes the caller's watch and returns {deleted:true}", async () => {
    const create = await SELF.fetch("http://example.com/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(freeKey) },
      body: JSON.stringify({ domain: "del-example.com" }),
    });
    const created = (await create.json()) as { item: { id: string } };

    const res = await SELF.fetch(
      `http://example.com/api/watchlist/${created.item.id}`,
      { method: "DELETE", headers: bearer(freeKey) },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });

    // Second DELETE returns 404 — already gone.
    const again = await SELF.fetch(
      `http://example.com/api/watchlist/${created.item.id}`,
      { method: "DELETE", headers: bearer(freeKey) },
    );
    expect(again.status).toBe(404);
  });
});

describe("/api/watchlist — scoping (no cross-user leak)", () => {
  it("user A cannot see user B's watches via GET", async () => {
    await SELF.fetch("http://example.com/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(freeKey) },
      body: JSON.stringify({ domain: "scope-private-a.com" }),
    });

    const otherList = await SELF.fetch("http://example.com/api/watchlist", {
      headers: bearer(otherKey),
    });
    const body = (await otherList.json()) as { items: { domain: string }[] };
    expect(body.items.map((i) => i.domain)).not.toContain("scope-private-a.com");
  });

  it("user B cannot DELETE user A's watch (knowing the id) — 404, not 200", async () => {
    const create = await SELF.fetch("http://example.com/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(freeKey) },
      body: JSON.stringify({ domain: "scope-del-a.com" }),
    });
    const created = (await create.json()) as { item: { id: string } };

    // otherKey tries to delete freeKey's row.
    const attempt = await SELF.fetch(
      `http://example.com/api/watchlist/${created.item.id}`,
      { method: "DELETE", headers: bearer(otherKey) },
    );
    expect(attempt.status).toBe(404);

    // Owner can still see it.
    const list = await SELF.fetch("http://example.com/api/watchlist", {
      headers: bearer(freeKey),
    });
    const body = (await list.json()) as { items: { domain: string }[] };
    expect(body.items.map((i) => i.domain)).toContain("scope-del-a.com");
  });
});
