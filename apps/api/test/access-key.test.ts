import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Env } from "../src/index.ts";
import type { AppVariables } from "../src/middleware/auth.ts";
import { accessMiddleware } from "../src/middleware/access.ts";
import { accessRoute } from "../src/routes/access.ts";

// Route-level harness: mount the SAME accessMiddleware the production app
// mounts before this route (it resolves x-access-token -> c.get("access")).
const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
app.use("*", accessMiddleware());
app.route("/", accessRoute);

/**
 * P6 — self-serve key issuance for email-verified users: verify → mint →
 * key works exactly once; a second mint 409s.
 */

function makeKv(): KVNamespace {
  const values = new Map<string, string>();
  const store = {
    values,
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      values.delete(key);
    }),
  };
  return store as unknown as KVNamespace;
}

interface UserRowShape {
  id: string;
  email: string;
  api_key_hash: string | null;
  api_key_prefix: string | null;
  tier: string;
  created_at: number;
}

function makeD1() {
  const users = new Map<string, UserRowShape>();
  return {
    users,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              if (sql.startsWith("INSERT INTO users")) {
                // upsertAccessUser binds (id, email, created_at); tier is the
                // inline 'free' literal in the SQL.
                const [id, email, created_at] = args as [string, string, number];
                if ([...users.values()].some((u) => u.email === email)) return { meta: { changes: 0 } };
                users.set(id, {
                  id, email, api_key_hash: null, api_key_prefix: null,
                  tier: "free", created_at,
                });
                return { meta: { changes: 1 } };
              }
              if (sql.startsWith("UPDATE users")) {
                const [keyHash, keyPrefix, userId] = args as [string, string, string];
                const user = users.get(userId);
                if (!user || user.api_key_hash) return { meta: { changes: 0 } };
                (user as { api_key_hash: string; api_key_prefix: string }).api_key_hash = keyHash;
                (user as { api_key_prefix: string }).api_key_prefix = keyPrefix;
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
            async first() {
              if (sql.includes("FROM users WHERE email =")) {
                const [email] = args as [string];
                return [...users.values()].find((u) => u.email === email) ?? null;
              }
              if (sql.includes("FROM users WHERE api_key_hash =")) {
                const [hash] = args as [string];
                return [...users.values()].find((u) => u.api_key_hash === hash) ?? null;
              }
              if (sql.includes("FROM users WHERE id =")) {
                const [id] = args as [string];
                return users.get(id) ?? null;
              }
              return null;
            },
          };
        },
      };
    },
  } as unknown as D1Database & { users: Map<string, UserRowShape> };
}

function makeEnv(kv = makeKv(), db = makeD1()): Env {
  return {
    CACHE: kv,
    DB: db,
    ACCESS_TOKEN_SECRET: "test-secret",
  } as unknown as Env;
}

async function verifyAndGetToken(env: Env, kv: KVNamespace): Promise<string> {
  await app.request("http://example.com/api/access/request", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "builder@example.com" }),
  }, env);
  const code = (kv as unknown as { values: Map<string, string> }).values.get(
    "access-code:builder@example.com",
  )!;
  const res = await app.request("http://example.com/api/access/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "builder@example.com", code }),
  }, env);
  const body = (await res.json()) as { accessToken: string };
  return body.accessToken;
}

describe("POST /api/access/key (P6 self-serve keys)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("mints exactly one free key for a verified email", async () => {
    const kv = makeKv();
    const env = makeEnv(kv);
    const token = await verifyAndGetToken(env, kv);

    const mint = await app.request("http://example.com/api/access/key", {
      method: "POST",
      headers: { "x-access-token": token },
    }, env);
    expect(mint.status).toBe(200);
    const body = (await mint.json()) as {
      apiKey: string;
      keyPrefix: string;
      email: string;
      tier: string;
    };
    expect(body.apiKey).toMatch(/^sk_live_[0-9a-f]{32}$/);
    expect(body.tier).toBe("free");
    expect(body.email).toBe("builder@example.com");

    // The stored hash must NOT be the raw key.
    const stored = [...(env as unknown as { DB: { users: Map<string, UserRowShape> } }).DB.users.values()]
      .find((u) => u.email === body.email)!;
    expect(stored.api_key_hash).not.toBe(body.apiKey);
    expect(stored.api_key_prefix).toBe(body.keyPrefix);

    // Second mint → 409 (one-time issuance; rotation is manual).
    const again = await app.request("http://example.com/api/access/key", {
      method: "POST",
      headers: { "x-access-token": token },
    }, env);
    expect(again.status).toBe(409);
  });

  it("rejects unauthenticated requests", async () => {
    const res = await app.request("http://example.com/api/access/key", {
      method: "POST",
    }, makeEnv());
    expect(res.status).toBe(401);
  });
});
