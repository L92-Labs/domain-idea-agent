import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addLogoSpend,
  checkLogoSpend,
  dailyLogoCap,
  DEFAULT_DAILY_LOGO_SPEND_CAP_USD,
  DAILY_LOGO_SPEND_TTL_SECONDS,
  logoSpendKey,
  resolveLogoCaller,
  type LogoCallerCtx,
} from "../src/core/logo/spend.ts";

/**
 * Unit tests for the daily-spend guardrail helper (PHASE 1, binding §14).
 *
 * The helper is the SEAM: it takes a `KVNamespace` + plain options, so we drive
 * it with an in-memory KV stub (no miniflare, no Recraft, no D1) and assert on
 * the public API. The route-level integration (429 path, KV pre-population) is
 * covered in logo-route.test.ts; this file proves the helper's CONTRACT.
 *
 * Coverage:
 *   - dailyLogoCap: defaults to $5; honors a positive finite override;
 *     ignores malformed (NaN / negative / non-finite) values.
 *   - resolveLogoCaller: verified identity -> `key:<userId>`; anon -> `ip:<ip>`;
 *     header fallbacks (cf-connecting-ip first, then x-forwarded-for); unknown
 *     -> `ip:unknown`.
 *   - checkLogoSpend: under-cap ok=true; over-cap ok=false; reads the running
 *     total from KV; emits `logo.spend` metric on every check.
 *   - addLogoSpend: writes total + cost; idempotent no-op on zero/negative;
 *     never throws on KV write error; writes with the 28h TTL.
 *   - cross-route budget sharing: initial then refine against the same caller
 *     see the SAME KV key (so /api/logo spend counts against /api/logo/refine).
 *   - KV read failure degrades to allow (ok=true, total=0); KV write failure is
 *     swallowed (returns void, never throws).
 */

/** In-memory KVNamespace stub. Tracks puts + TTLs so tests can assert on them. */
function makeKv(): KVNamespace & {
  values: Map<string, string>;
  ttls: Map<string, number>;
} {
  const values = new Map<string, string>();
  const ttls = new Map<string, number>();
  return {
    values,
    ttls,
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string, opts?: { expirationTtl?: number }) => {
      values.set(key, value);
      if (opts?.expirationTtl) ttls.set(key, opts.expirationTtl);
    }),
  } as unknown as KVNamespace & {
    values: Map<string, string>;
    ttls: Map<string, number>;
  };
}

/** KVNamespace stub whose `get` always throws — used to prove fail-open. */
function makeBrokenReadKv(): KVNamespace {
  return {
    get: vi.fn(async () => {
      throw new Error("kv unavailable");
    }),
    put: vi.fn(async () => {
      /* no-op */
    }),
  } as unknown as KVNamespace;
}

/** KVNamespace stub whose `put` always throws — used to prove swallow. */
function makeBrokenWriteKv(initialValue?: string): KVNamespace {
  return {
    get: vi.fn(async () => initialValue ?? null),
    put: vi.fn(async () => {
      throw new Error("kv write failed");
    }),
  } as unknown as KVNamespace;
}

function ctxFor(opts: {
  identity?: { userId: string } | null;
  ip?: string;
  xff?: string;
}): LogoCallerCtx {
  const headers: Record<string, string | undefined> = {};
  if (opts.ip) headers["cf-connecting-ip"] = opts.ip;
  if (opts.xff) headers["x-forwarded-for"] = opts.xff;
  return {
    req: { header: (n: string) => headers[n.toLowerCase()] },
    get: ((key: "identity") =>
      key === "identity" ? (opts.identity ?? null) : null) as LogoCallerCtx["get"],
  };
}

afterEach(() => vi.restoreAllMocks());

describe("dailyLogoCap", () => {
  it("defaults to $5 when env omits the override", () => {
    expect(dailyLogoCap({})).toBe(DEFAULT_DAILY_LOGO_SPEND_CAP_USD);
    expect(dailyLogoCap({})).toBe(5.0);
  });

  it("honors a positive finite override", () => {
    expect(dailyLogoCap({ DAILY_LOGO_SPEND_CAP_USD: 1.5 })).toBe(1.5);
    expect(dailyLogoCap({ DAILY_LOGO_SPEND_CAP_USD: 0.5 })).toBe(0.5);
    expect(dailyLogoCap({ DAILY_LOGO_SPEND_CAP_USD: 100 })).toBe(100);
  });

  it("ignores malformed overrides (NaN / negative / zero / non-finite)", () => {
    expect(dailyLogoCap({ DAILY_LOGO_SPEND_CAP_USD: Number.NaN })).toBe(5.0);
    expect(dailyLogoCap({ DAILY_LOGO_SPEND_CAP_USD: -1 })).toBe(5.0);
    expect(dailyLogoCap({ DAILY_LOGO_SPEND_CAP_USD: 0 })).toBe(5.0);
    expect(dailyLogoCap({ DAILY_LOGO_SPEND_CAP_USD: Number.POSITIVE_INFINITY })).toBe(5.0);
  });
});

describe("resolveLogoCaller", () => {
  it("uses key:<userId> when a verified identity is present", () => {
    const c = ctxFor({ identity: { userId: "u_123" } });
    expect(resolveLogoCaller(c)).toBe("key:u_123");
  });

  it("uses ip:<ip> from cf-connecting-ip when identity is null", () => {
    const c = ctxFor({ identity: null, ip: "198.51.100.42" });
    expect(resolveLogoCaller(c)).toBe("ip:198.51.100.42");
  });

  it("falls back to x-forwarded-for (first hop) when cf-connecting-ip is absent", () => {
    const c = ctxFor({ identity: null, xff: "203.0.113.1, 10.0.0.1" });
    expect(resolveLogoCaller(c)).toBe("ip:203.0.113.1");
  });

  it("returns ip:unknown when no identity and no IP headers are present", () => {
    const c = ctxFor({ identity: null });
    expect(resolveLogoCaller(c)).toBe("ip:unknown");
  });

  it("prefers identity over IP when both are present (matches rateLimit.ts)", () => {
    const c = ctxFor({ identity: { userId: "u_pro" }, ip: "198.51.100.42" });
    expect(resolveLogoCaller(c)).toBe("key:u_pro");
  });
});

describe("logoSpendKey", () => {
  it("produces the documented shape logo:spend:{date}:{caller}", () => {
    expect(logoSpendKey("key:u1", "2026-07-19")).toBe(
      "logo:spend:2026-07-19:key:u1",
    );
    expect(logoSpendKey("ip:1.2.3.4", "2026-07-19")).toBe(
      "logo:spend:2026-07-19:ip:1.2.3.4",
    );
  });

  it("defaults the date to today (UTC YYYY-MM-DD) when omitted", () => {
    const today = new Date().toISOString().slice(0, 10);
    expect(logoSpendKey("key:u1")).toBe(`logo:spend:${today}:key:u1`);
  });
});

describe("checkLogoSpend — under cap", () => {
  it("returns ok=true when the projected total is under the cap", async () => {
    const kv = makeKv();
    const r = await checkLogoSpend(kv, "key:u1", 0.24, 5.0);
    expect(r.ok).toBe(true);
    expect(r.total).toBe(0);
    expect(r.cap).toBe(5.0);
    expect(r.remaining).toBe(5.0);
  });

  it("returns ok=true when projected === cap (boundary inclusive)", async () => {
    const kv = makeKv();
    kv.values.set(logoSpendKey("key:u1"), "4.76");
    const r = await checkLogoSpend(kv, "key:u1", 0.24, 5.0);
    expect(r.ok).toBe(true);
    expect(r.total).toBe(4.76);
    expect(r.remaining).toBeCloseTo(0.24, 6);
  });

  it("reads the running total from KV and surfaces remaining", async () => {
    const kv = makeKv();
    kv.values.set(logoSpendKey("key:u1"), "1.5");
    const r = await checkLogoSpend(kv, "key:u1", 0.24, 5.0);
    expect(r.total).toBe(1.5);
    expect(r.remaining).toBeCloseTo(3.5, 6);
    expect(r.ok).toBe(true);
  });

  it("treats a malformed stored value as 0 (never NaN / never throws)", async () => {
    const kv = makeKv();
    kv.values.set(logoSpendKey("key:u1"), "not-a-number");
    const r = await checkLogoSpend(kv, "key:u1", 0.24, 5.0);
    expect(r.total).toBe(0);
    expect(r.ok).toBe(true);
  });

  it("degrades to allow (ok=true, total=0) when KV READ fails", async () => {
    const kv = makeBrokenReadKv();
    const r = await checkLogoSpend(kv, "key:u1", 0.24, 5.0);
    expect(r.ok).toBe(true);
    expect(r.total).toBe(0);
  });

  it("clamps a negative estimate to 0 (never negative projected total)", async () => {
    const kv = makeKv();
    const r = await checkLogoSpend(kv, "key:u1", -1, 5.0);
    expect(r.ok).toBe(true);
    expect(r.total).toBe(0);
  });
});

describe("checkLogoSpend — over cap", () => {
  it("returns ok=false when the projected total EXCEEDS the cap", async () => {
    const kv = makeKv();
    kv.values.set(logoSpendKey("key:u1"), "4.90");
    // 4.90 + 0.24 = 5.14 > 5.00 -> blocked.
    const r = await checkLogoSpend(kv, "key:u1", 0.24, 5.0);
    expect(r.ok).toBe(false);
    expect(r.total).toBe(4.9);
    expect(r.cap).toBe(5.0);
    expect(r.remaining).toBeCloseTo(0.1, 6);
  });

  it("returns ok=false when the running total ALREADY exceeds the cap", async () => {
    const kv = makeKv();
    kv.values.set(logoSpendKey("key:u1"), "5.50");
    const r = await checkLogoSpend(kv, "key:u1", 0.0, 5.0);
    expect(r.ok).toBe(false);
    expect(r.remaining).toBe(0);
  });

  it("emits a logo.spend metric on every check (ok and blocked)", async () => {
    const kv = makeKv();
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await checkLogoSpend(kv, "key:u1", 0.24, 5.0);
    await checkLogoSpend(kv, "key:u1", 100, 0.01); // blocked
    const metricLines = spy.mock.calls
      .map((a) => String(a[0]))
      .filter((s) => s.includes('"event":"logo.spend"'));
    expect(metricLines.length).toBe(2);
    // Both lines carry the REDACTED caller (kind + hash, never raw ip/userId)
    // + a cap + total. The cap is the value passed to each call (5.0 then 0.01),
    // proving the metric fires on BOTH paths.
    expect(metricLines[0]).toContain('"callerKind":"key"');
    expect(metricLines[0]).not.toContain('"key:u1"'); // raw caller never leaked
    expect(metricLines[0]).toContain('"cap":5');
    expect(metricLines[0]).toContain('"total":0');
    expect(metricLines[1]).toContain('"callerKind":"key"');
    expect(metricLines[1]).toContain('"cap":0.01');
  });
});

describe("addLogoSpend — post-call increment", () => {
  it("adds the cost to the running total and writes back with the 28h TTL", async () => {
    const kv = makeKv();
    await addLogoSpend(kv, "key:u1", 0.24);
    expect(kv.values.get(logoSpendKey("key:u1"))).toBe("0.24");
    expect(kv.ttls.get(logoSpendKey("key:u1"))).toBe(DAILY_LOGO_SPEND_TTL_SECONDS);
  });

  it("accumulates across multiple calls (running total)", async () => {
    const kv = makeKv();
    await addLogoSpend(kv, "key:u1", 0.24);
    await addLogoSpend(kv, "key:u1", 0.08);
    await addLogoSpend(kv, "key:u1", 0.3);
    expect(Number(kv.values.get(logoSpendKey("key:u1")))).toBeCloseTo(0.62, 6);
  });

  it("is a no-op on zero cost (cache hit path)", async () => {
    const kv = makeKv();
    await addLogoSpend(kv, "key:u1", 0);
    expect(kv.values.has(logoSpendKey("key:u1"))).toBe(false);
  });

  it("is a no-op on negative cost (defensive)", async () => {
    const kv = makeKv();
    await addLogoSpend(kv, "key:u1", -1);
    expect(kv.values.has(logoSpendKey("key:u1"))).toBe(false);
  });

  it("never throws when the KV WRITE fails (logs + swallows)", async () => {
    const kv = makeBrokenWriteKv("1.0");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(addLogoSpend(kv, "key:u1", 0.24)).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalled();
  });
});

describe("cross-route budget sharing (initial /api/logo + /api/logo/refine)", () => {
  it("both routes resolve the SAME caller key for the same identity", () => {
    // /api/logo and /api/logo/refine both call resolveLogoCaller(c) with the
    // SAME c -> identical bucket. The composite key is what makes the budget
    // shared; this test pins that invariant.
    const initialCtx = ctxFor({ identity: { userId: "u_pro" } });
    const refineCtx = ctxFor({ identity: { userId: "u_pro" } });
    expect(resolveLogoCaller(initialCtx)).toBe(resolveLogoCaller(refineCtx));
    expect(resolveLogoCaller(initialCtx)).toBe("key:u_pro");
  });

  it("an initial-call increment THEN a refine pre-check see the same total", async () => {
    const kv = makeKv();
    const caller = "key:u_pro_shared";

    // /api/logo fires 3 concepts (3 * $0.08 = $0.24 actual spend).
    await addLogoSpend(kv, caller, 3 * 0.08);
    expect(Number(kv.values.get(logoSpendKey(caller)))).toBeCloseTo(0.24, 6);

    // /api/logo/refine pre-check now sees the $0.24 already consumed.
    const r = await checkLogoSpend(kv, caller, 0.3, 0.5);
    expect(r.total).toBeCloseTo(0.24, 6);
    // 0.24 + 0.30 = 0.54 > 0.50 -> refine is BLOCKED by the initial spend.
    expect(r.ok).toBe(false);
  });

  it("under-cap: a small initial spend leaves room for a refine against the same caller", async () => {
    const kv = makeKv();
    const caller = "key:u_pro_roomy";
    await addLogoSpend(kv, caller, 0.24);
    const r = await checkLogoSpend(kv, caller, 0.3, 5.0);
    expect(r.ok).toBe(true);
    expect(r.remaining).toBeCloseTo(5.0 - 0.24, 6);
  });
});
