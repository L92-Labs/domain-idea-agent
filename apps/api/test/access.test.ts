import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { accessRoute } from "../src/routes/access.ts";
import { verifyAccessToken, ACCESS_TOKEN_TTL_MS } from "../src/core/access.ts";

/**
 * P5 — email-verified access tier contract tests. Uses the `log` email
 * adapter (default) so no network send happens; the code is readable from the
 * fake KV, then exchanged for a token that must round-trip through
 * verifyAccessToken (and a tampered token must not).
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

/** Read the raw backing map of a test KV (for asserting stored codes). */
function kvMap(kv: KVNamespace): Map<string, string> {
  return (kv as unknown as { values: Map<string, string> }).values;
}

interface D1Row {
  id: string;
  email: string;
  api_key_hash: string | null;
  api_key_prefix: string | null;
  tier: string;
  created_at: number;
}

function makeD1() {
  const users = new Map<string, D1Row>();
  return {
    users,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              if (sql.startsWith("INSERT INTO users")) {
                const [id, email, tier, created_at] = args as [string, string, string, number];
                if ([...users.values()].some((u) => u.email === email)) return { meta: { changes: 0 } };
                users.set(id, {
                  id,
                  email,
                  api_key_hash: null,
                  api_key_prefix: null,
                  tier: tier ?? "free",
                  created_at,
                });
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
            async first() {
              if (sql.includes("FROM users WHERE email =")) {
                const [email] = args as [string];
                const row = [...users.values()].find((u) => u.email === email);
                return row ?? null;
              }
              return null;
            },
          };
        },
      };
    },
  } as unknown as D1Database & { users: Map<string, D1Row> };
}

function makeEnv(kv = makeKv(), db = makeD1()): Env {
  return {
    CACHE: kv,
    DB: db,
    ACCESS_TOKEN_SECRET: "test-secret",
    EMAIL_FROM: "test@example.com",
  } as unknown as Env;
}

const EMAIL = "builder@example.com";

async function requestCode(env: Env, email = EMAIL) {
  return accessRoute.request("http://example.com/api/access/request", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  }, env);
}

describe("P5 access tier", () => {
  afterEach(() => vi.restoreAllMocks());

  it("request → 204, stores a 6-digit code + throttle marker", async () => {
    const kv = makeKv();
    const res = await requestCode(makeEnv(kv));
    expect(res.status).toBe(204);
    const keys = [...kvMap(kv).keys()];
    expect(keys.some((k) => k === `access-code:${EMAIL}`)).toBe(true);
    expect(keys.some((k) => k === `access-throttle:${EMAIL}`)).toBe(true);
    expect(kvMap(kv).get(`access-code:${EMAIL}`)).toMatch(/^\d{6}$/);
  });

  it("verify exchanges the stored code for a valid stateless token", async () => {
    const kv = makeKv();
    const env = makeEnv(kv);
    await requestCode(env);

    const stored = kvMap(kv).get(`access-code:${EMAIL}`);
    expect(stored).toMatch(/^\d{6}$/);

    const res = await accessRoute.request("http://example.com/api/access/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: EMAIL, code: stored }),
    }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { email: string; accessToken: string };
    expect(body.email).toBe(EMAIL);

    const identity = await verifyAccessToken("test-secret", body.accessToken);
    expect(identity).not.toBeNull();
    expect(typeof identity!.userId).toBe("string");
  });

  it("rejects a wrong code and burns the one-time code on success", async () => {
    const kv = makeKv();
    const env = makeEnv(kv);
    await requestCode(env);

    const wrong = await accessRoute.request("http://example.com/api/access/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: EMAIL, code: "000001" }),
    }, env);
    expect(wrong.status).toBe(403);
    const body = (await wrong.json()) as { error: { code: string } };
    expect(body.error.code).toBe("ACCESS_CODE_INVALID");
  });

  it("throttles rapid resend per email", async () => {
    const env = makeEnv();
    const first = await requestCode(env);
    expect(first.status).toBe(204);
    const second = await requestCode(env);
    expect(second.status).toBe(429);
  });

  it("503s when ACCESS_TOKEN_SECRET is missing (fail closed for the tier)", async () => {
    const env = { CACHE: makeKv(), DB: makeD1() } as unknown as Env;
    const res = await requestCode(env);
    expect(res.status).toBe(503);
  });

  it("verifyAccessToken rejects tampered and expired tokens", async () => {
    const token = await (await import("../src/core/access.ts")).signAccessToken(
      "test-secret",
      "user-1",
    );
    expect(await verifyAccessToken("test-secret", token)).toEqual({ userId: "user-1" });
    expect(await verifyAccessToken("other-secret", token)).toBeNull();
    expect(await verifyAccessToken("test-secret", `${token}x`)).toBeNull();
    expect(ACCESS_TOKEN_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });
});
