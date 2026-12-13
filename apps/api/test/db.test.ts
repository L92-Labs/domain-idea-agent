import { describe, it, expect } from "vitest";
import { env as cfEnv } from "cloudflare:test";
import type { Env } from "../src/index.ts";
import {
  createUser,
  createWatchlist,
  deleteWatchlist,
  getUserById,
  getUserByKeyHash,
  listWatchlists,
} from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";

/**
 * D1 access layer (src/core/db.ts) exercised against the real miniflare D1
 * binding. miniflare auto-applies migrations 0001 + 0002 from wrangler.jsonc's
 * migrations_dir on first DB access, so `api_key_prefix` exists in these tests.
 *
 * These tests also PROVE the issuance contract end-to-end: a row created from
 * ApiKeyMaterial stores hash + prefix but NOT the raw key, and a hash lookup
 * round-trips the user.
 */

// `cloudflare:test`'s env is typed as the ambient empty Cloudflare.Env; cast to
// our module Env so the D1 binding is statically visible. Same pattern as
// health.test.ts's per-use casts, aliased once for brevity.
const env = cfEnv as unknown as Env;

const NOW = 1_700_000_000_000;

describe("users table (migration 0001 + 0002)", () => {
  it("createUser stores hash + prefix (NOT the raw key) and round-trips via getUserById", async () => {
    const m = await generateApiKey();
    const row = await createUser(env.DB, {
      id: "u_1",
      email: "owner@example.com",
      api_key_hash: m.keyHash,
      api_key_prefix: m.keyPrefix,
      tier: "pro",
      created_at: NOW,
    });

    expect(row).toEqual({
      id: "u_1",
      email: "owner@example.com",
      api_key_hash: m.keyHash,
      api_key_prefix: m.keyPrefix,
      tier: "pro",
      created_at: NOW,
    });

    // The raw key must NOT be stored anywhere in the row.
    expect(JSON.stringify(row)).not.toContain(m.rawKey);
    // And the raw secret portion must not appear either.
    expect(JSON.stringify(row)).not.toContain(m.rawKey.slice("sk_live_".length));

    // Round-trip by id.
    const got = await getUserById(env.DB, "u_1");
    expect(got?.id).toBe("u_1");
    expect(got?.tier).toBe("pro");
  });

  it("getUserByKeyHash finds the user on the UNIQUE hash index", async () => {
    const m = await generateApiKey();
    await createUser(env.DB, {
      id: "u_2",
      email: "hash@example.com",
      api_key_hash: m.keyHash,
      api_key_prefix: m.keyPrefix,
      created_at: NOW,
    });

    const found = await getUserByKeyHash(env.DB, m.keyHash);
    expect(found?.id).toBe("u_2");
    expect(found?.api_key_hash).toBe(m.keyHash);
    expect(found?.api_key_prefix).toBe(m.keyPrefix);
  });

  it("getUserByKeyHash returns null for an unknown hash (no row)", async () => {
    const m = await generateApiKey();
    expect(await getUserByKeyHash(env.DB, m.keyHash)).toBeNull();
  });

  it("createUser defaults tier to 'free'", async () => {
    const m = await generateApiKey();
    await createUser(env.DB, {
      id: "u_3",
      email: "free@example.com",
      api_key_hash: m.keyHash,
      api_key_prefix: m.keyPrefix,
      created_at: NOW,
    });
    const got = await getUserById(env.DB, "u_3");
    expect(got?.tier).toBe("free");
  });

  it("rejects a duplicate email (UNIQUE constraint)", async () => {
    const m1 = await generateApiKey();
    await createUser(env.DB, {
      id: "u_4a",
      email: "dup@example.com",
      api_key_hash: m1.keyHash,
      api_key_prefix: m1.keyPrefix,
      created_at: NOW,
    });
    const m2 = await generateApiKey();
    await expect(
      createUser(env.DB, {
        id: "u_4b",
        email: "dup@example.com",
        api_key_hash: m2.keyHash,
        api_key_prefix: m2.keyPrefix,
        created_at: NOW,
      }),
    ).rejects.toThrow();
  });

  it("rejects a duplicate api_key_hash (UNIQUE constraint)", async () => {
    const m = await generateApiKey();
    await createUser(env.DB, {
      id: "u_5a",
      email: "a@example.com",
      api_key_hash: m.keyHash,
      api_key_prefix: m.keyPrefix,
      created_at: NOW,
    });
    await expect(
      createUser(env.DB, {
        id: "u_5b",
        email: "b@example.com",
        api_key_hash: m.keyHash, // same hash
        api_key_prefix: m.keyPrefix,
        created_at: NOW,
      }),
    ).rejects.toThrow();
  });

  it("the api_key_prefix column exists (migration 0002 applied)", async () => {
    // Roundabout check: createUser + getUserById would have failed above if the
    // column were missing. This explicit query documents the column presence.
    const m = await generateApiKey();
    await createUser(env.DB, {
      id: "u_col",
      email: "col@example.com",
      api_key_hash: m.keyHash,
      api_key_prefix: m.keyPrefix,
      created_at: NOW,
    });
    const raw = await env.DB.prepare("SELECT api_key_prefix FROM users WHERE id = ?")
      .bind("u_col")
      .first<{ api_key_prefix: string }>();
    expect(raw?.api_key_prefix).toBe(m.keyPrefix);
  });
});

describe("watchlists table (migration 0001)", () => {
  async function seedUser(prefix: string): Promise<{ id: string; mat: Awaited<ReturnType<typeof generateApiKey>> }> {
    const mat = await generateApiKey();
    const id = `w_${prefix}`;
    await createUser(env.DB, {
      id,
      // D1 state persists across tests within this file, so every email/id must
      // be globally unique here. The `wl_` namespace keeps watchlist seeds off
      // the emails used in the users-table block above (e.g. "a@example.com").
      email: `wl_${prefix}@example.com`,
      api_key_hash: mat.keyHash,
      api_key_prefix: mat.keyPrefix,
      created_at: NOW,
    });
    return { id, mat };
  }

  it("createWatchlist inserts with status 'watching' and round-trips", async () => {
    const { id } = await seedUser("a");
    const wl = await createWatchlist(env.DB, {
      id: "wl_1",
      user_id: id,
      domain: "example.com",
      created_at: NOW,
    });
    expect(wl).toEqual({
      id: "wl_1",
      user_id: id,
      domain: "example.com",
      status: "watching",
      last_checked_at: null,
      notified_at: null,
      created_at: NOW,
      expires_at: null,
    });
  });

  it("listWatchlists returns rows for the user, newest first", async () => {
    const { id } = await seedUser("b");
    await createWatchlist(env.DB, { id: "wl_o", user_id: id, domain: "old.com", created_at: NOW });
    await createWatchlist(env.DB, { id: "wl_n", user_id: id, domain: "new.com", created_at: NOW + 1000 });

    const list = await listWatchlists(env.DB, id);
    expect(list.map((w) => w.id)).toEqual(["wl_n", "wl_o"]);
  });

  it("listWatchlists isolates per user (no cross-user leak)", async () => {
    const a = await seedUser("c");
    const b = await seedUser("d");
    await createWatchlist(env.DB, { id: "wl_c", user_id: a.id, domain: "a.com", created_at: NOW });
    await createWatchlist(env.DB, { id: "wl_d", user_id: b.id, domain: "b.com", created_at: NOW });

    expect((await listWatchlists(env.DB, a.id)).map((w) => w.id)).toEqual(["wl_c"]);
    expect((await listWatchlists(env.DB, b.id)).map((w) => w.id)).toEqual(["wl_d"]);
  });

  it("createWatchlist rejects a duplicate (user, domain) pair", async () => {
    const { id } = await seedUser("e");
    await createWatchlist(env.DB, { id: "wl_e1", user_id: id, domain: "same.com", created_at: NOW });
    await expect(
      createWatchlist(env.DB, { id: "wl_e2", user_id: id, domain: "same.com", created_at: NOW }),
    ).rejects.toThrow();
    // Same domain is fine for a DIFFERENT user.
    const other = await seedUser("f");
    await expect(
      createWatchlist(env.DB, { id: "wl_f1", user_id: other.id, domain: "same.com", created_at: NOW }),
    ).resolves.toBeDefined();
  });

  it("deleteWatchlist is scoped to the owning user", async () => {
    const a = await seedUser("g");
    const b = await seedUser("h");
    await createWatchlist(env.DB, { id: "wl_g", user_id: a.id, domain: "g.com", created_at: NOW });

    // b cannot delete a's row even knowing the id.
    expect(await deleteWatchlist(env.DB, { id: "wl_g", user_id: b.id })).toBe(false);
    expect((await listWatchlists(env.DB, a.id)).length).toBe(1);

    // Owner can.
    expect(await deleteWatchlist(env.DB, { id: "wl_g", user_id: a.id })).toBe(true);
    expect(await deleteWatchlist(env.DB, { id: "wl_g", user_id: a.id })).toBe(false); // already gone
    expect((await listWatchlists(env.DB, a.id)).length).toBe(0);
  });
});
