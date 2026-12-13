import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { shortlistRoute, mintShortlistId } from "../src/routes/shortlist.ts";

/**
 * P4 — /api/shortlist contract tests. Writes insert one D1 row and return a
 * capability id; reads are unauthenticated and return the stored snapshot.
 */

function makeD1() {
  const rows = new Map<string, { payload: string; created_at: number }>();
  return {
    rows,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              if (sql.startsWith("INSERT INTO shortlists")) {
                const [id, payload, created_at] = args as [string, string, number];
                if (rows.has(id)) throw new Error("UNIQUE constraint failed");
                rows.set(id, { payload, created_at });
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
            async first() {
              if (sql.startsWith("SELECT id, payload, created_at FROM shortlists")) {
                const [id] = args as [string];
                const row = rows.get(id);
                return row ? { id, ...row } : null;
              }
              return null;
            },
          };
        },
      };
    },
  } as unknown as D1Database & { rows: Map<string, { payload: string; created_at: number }> };
}

function makeEnv(db: D1Database): Env {
  return { DB: db } as unknown as Env;
}

const RESULT = {
  name: "namera",
  score: 87,
  scoreBreakdown: { brandability: 28, length: 25, pronounceability: 14, clean: 10, tm: 10 },
  crowding: "unknown",
  tlds: [
    {
      tld: "com",
      domain: "namera.com",
      available: true,
      priceUsd: null,
      tier: 1,
      score: 95,
      registerUrl: null,
    },
  ],
};

describe("POST /api/shortlist (P4)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("stores a snapshot and returns a capability id", async () => {
    const db = makeD1();
    const res = await shortlistRoute.request("http://example.com/api/shortlist", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idea: "a naming tool", results: [RESULT] }),
    }, makeEnv(db));
    expect(res.status).toBe(200);
    const { id } = (await res.json()) as { id: string };
    expect(id).toMatch(/^[a-z0-9]{12}$/);
    expect(db.rows.size).toBe(1);
  });

  it("rejects an empty results array", async () => {
    const res = await shortlistRoute.request("http://example.com/api/shortlist", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ results: [] }),
    }, makeEnv(makeD1()));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("round-trips a snapshot through GET by id", async () => {
    const db = makeD1();
    const post = await shortlistRoute.request("http://example.com/api/shortlist", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ results: [RESULT] }),
    }, makeEnv(db));
    const { id } = (await post.json()) as { id: string };

    const get = await shortlistRoute.request(`http://example.com/api/shortlist/${id}`, {}, makeEnv(db));
    expect(get.status).toBe(200);
    const body = (await get.json()) as {
      id: string;
      shortlist: { results: { name: string }[] };
      createdAt: string;
    };
    expect(body.id).toBe(id);
    expect(body.shortlist.results).toHaveLength(1);
    expect(body.shortlist.results[0]!.name).toBe("namera");
    expect(new Date(body.createdAt).getTime()).toBeGreaterThan(0);
  });

  it("404s on an unknown or malformed id", async () => {
    const env = makeEnv(makeD1());
    const missing = await shortlistRoute.request(
      "http://example.com/api/shortlist/zzzzzzzzzzzz",
      {},
      env,
    );
    expect(missing.status).toBe(404);
    const malformed = await shortlistRoute.request(
      "http://example.com/api/shortlist/NOT_A_VALID_ID!!",
      {},
      env,
    );
    expect(malformed.status).toBe(404);
  });

  it("mints ids from the unambiguous alphabet", () => {
    for (let i = 0; i < 50; i++) {
      expect(mintShortlistId()).toMatch(/^[abcdefghijkmnopqrstuvwxyz23456789]{12}$/);
    }
  });
});
