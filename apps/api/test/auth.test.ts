import { describe, it, expect } from "vitest";
import { env as cfEnv, SELF } from "cloudflare:test";
import { Hono } from "hono";
import type { Env } from "../src/index.ts";
import type { AppVariables } from "../src/middleware/auth.ts";
import { authMiddleware } from "../src/middleware/auth.ts";
import { createUser } from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";

// `cloudflare:test`'s env is typed as the ambient empty Cloudflare.Env; cast to
// our module Env so `env.DB` is statically visible AND `env` is assignable to
// Hono's Bindings param when passed to `app.request(url, init, env)`.
const env = cfEnv as unknown as Env;

/**
 * authMiddleware (src/middleware/auth.ts) exercised two ways:
 *
 *   1. An INLINE Hono app that mounts only the middleware and reads
 *      `c.get('identity')` back — lets us assert the resolved identity against
 *      miniflare D1 deterministically, without needing a public route.
 *   2. SELF.fetch smoke tests confirming the mounted middleware on the real
 *      Worker never breaks normal traffic (with or without a Bearer header).
 *
 * Both paths use the REAL miniflare D1 binding (`env.DB`), so this is a true
 * integration test of identity → hash → D1 → constant-time compare.
 */

const NOW = 1_700_000_000_000;

/** Build a tiny app whose only job is to echo the resolved identity. */
function idApp() {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.use("/api/*", authMiddleware());
  app.all("/api/_id", (c) => c.json({ identity: c.get("identity") }));
  return app;
}

async function seedUser(opts: { id: string; email: string; tier: string }) {
  const mat = await generateApiKey();
  await createUser(env.DB, {
    id: opts.id,
    email: opts.email,
    api_key_hash: mat.keyHash,
    api_key_prefix: mat.keyPrefix,
    tier: opts.tier,
    created_at: NOW,
  });
  return mat;
}

describe("authMiddleware: identity resolution", () => {
  it("resolves a verified pro key to { userId, tier: 'pro' }", async () => {
    const mat = await seedUser({ id: "u_pro", email: "pro@example.com", tier: "pro" });
    const app = idApp();
    const res = await app.request(
      "http://x/api/_id",
      { headers: { authorization: `Bearer ${mat.rawKey}` } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { identity: { userId: string; tier: string } | null };
    expect(body.identity).toEqual({ userId: "u_pro", tier: "pro" });
  });

  it("resolves a verified free key to { userId, tier: 'free' }", async () => {
    const mat = await seedUser({ id: "u_free", email: "free@example.com", tier: "free" });
    const app = idApp();
    const res = await app.request(
      "http://x/api/_id",
      { headers: { authorization: `Bearer ${mat.rawKey}` } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { identity: { userId: string; tier: string } | null };
    expect(body.identity).toEqual({ userId: "u_free", tier: "free" });
  });

  it("downgrades to anonymous (identity = null) when no Authorization header is present", async () => {
    const app = idApp();
    const res = await app.request("http://x/api/_id", {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { identity: unknown };
    expect(body.identity).toBeNull();
  });

  it("downgrades to anonymous on a well-formed but UNKNOWN key (no oracle)", async () => {
    const app = idApp();
    const stranger = await generateApiKey(); // not seeded anywhere
    const res = await app.request(
      "http://x/api/_id",
      { headers: { authorization: `Bearer ${stranger.rawKey}` } },
      env,
    );
    expect(res.status).toBe(200); // NOT 401 — non-blocking contract
    const body = (await res.json()) as { identity: unknown };
    expect(body.identity).toBeNull();
  });

  it("downgrades to anonymous on a malformed Authorization header", async () => {
    const app = idApp();
    for (const header of [
      "Bearer not-a-key",
      "Bearer sk_live_short",
      "Basic abc",
      "Bearer",
      "",
    ]) {
      const res = await app.request(
        "http://x/api/_id",
        { headers: header ? { authorization: header } : {} },
        env,
      );
      expect(res.status, `header=${JSON.stringify(header)}`).toBe(200);
      const body = (await res.json()) as { identity: unknown };
      expect(body.identity, `header=${JSON.stringify(header)}`).toBeNull();
    }
  });

  it("does NOT accept a key whose hash matches a stored PREFIX (prefix is not a credential)", async () => {
    // Defense-in-depth: prefix is a hash slice. An attacker who learns the
    // prefix must NOT be able to authenticate by sending it as a key. The
    // middleware hashes the presented token; the prefix is 24 hex chars, not a
    // valid 32-hex key, so parseBearerToken rejects it outright AND the hash
    // would not match even if it parsed.
    const mat = await seedUser({ id: "u_pre", email: "pre@example.com", tier: "pro" });
    const app = idApp();
    const res = await app.request(
      "http://x/api/_id",
      { headers: { authorization: `Bearer sk_live_${mat.keyPrefix}` } }, // 24 hex, not 32
      env,
    );
    const body = (await res.json()) as { identity: unknown };
    expect(body.identity).toBeNull();
  });
});

describe("authMiddleware: non-blocking contract via the mounted Worker", () => {
  it("a request WITHOUT Authorization still behaves exactly as before (validation 400, not 500)", async () => {
    const res = await SELF.fetch("http://example.com/api/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ names: [] }),
    });
    expect(res.status).toBe(400); // pre-M3 behavior preserved
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("a request WITH a valid Bearer key still reaches the handler (no 5xx, no auth failure)", async () => {
    const mat = await seedUser({ id: "u_smoke", email: "smoke@example.com", tier: "pro" });
    const res = await SELF.fetch("http://example.com/api/check", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mat.rawKey}`,
      },
      body: JSON.stringify({ names: [] }),
    });
    // 400 because names is empty — but that proves the request passed the auth
    // middleware and reached validation, i.e. the key was not rejected.
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("a request WITH a garbage Bearer header still reaches the handler (downgrades silently)", async () => {
    const res = await SELF.fetch("http://example.com/api/check", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk_live_short",
      },
      body: JSON.stringify({ names: [] }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });
});
