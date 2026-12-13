import { describe, it, expect } from "vitest";
import { RateLimiter, bucketKey } from "../src/do/rate-limiter.ts";

/**
 * The DO class only depends on `this.ctx.storage` (transactional) and
 * `this.ctx.blockConcurrencyWhile` (runs the fn synchronously). We inject a
 * fake ctx so we don't need a wrangler DO binding to exercise the algorithm.
 */

interface FakeStorage {
  get<T>(k: string): Promise<T | undefined>;
  put<T>(k: string, v: T): Promise<void>;
  delete(k: string): Promise<boolean>;
  list<T>(): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(t: number): Promise<void>;
}

function makeFakeStorage(): FakeStorage {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    async get<T>(k: string) {
      return map.get(k) as T | undefined;
    },
    async put<T>(k: string, v: T) {
      map.set(k, v);
    },
    async delete(k: string) {
      return map.delete(k);
    },
    async list<T>() {
      return new Map<string, T>(map as Map<string, T>);
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(t: number) {
      alarm = t;
    },
  };
}

function makeRateLimiter(): { do: RateLimiter; storage: FakeStorage } {
  const storage = makeFakeStorage();
  const ctx = {
    storage,
    // Run the callback immediately — single-threaded test, no concurrency to block.
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
  };
  const instance = Object.create(RateLimiter.prototype) as RateLimiter;
  // The DurableObject base class stores state on `this.ctx`; mirror that contract.
  (instance as unknown as { ctx: unknown }).ctx = ctx;
  return { do: instance, storage };
}

describe("RateLimiter.take", () => {
  it("allows the first request and reports remaining tokens", async () => {
    const { do: rl } = makeRateLimiter();
    const decision = await rl.take("1.2.3.4", "suggest", 1, 10, 3600);
    expect(decision.allowed).toBe(true);
    expect(decision.remaining).toBe(9);
    expect(decision.retryAfter).toBe(0);
  });

  it("denies once the bucket is drained", async () => {
    const { do: rl } = makeRateLimiter();
    for (let i = 0; i < 10; i++) {
      const d = await rl.take("ip", "suggest", 1, 10, 3600);
      expect(d.allowed).toBe(true);
    }
    const denied = await rl.take("ip", "suggest", 1, 10, 3600);
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
    // One hour window with 10 tokens => 1 token / 360s => retryAfter >= 360.
    expect(denied.retryAfter).toBeGreaterThanOrEqual(360);
  });

  it("isolates buckets per (action, key)", async () => {
    const { do: rl } = makeRateLimiter();
    await rl.take("ipA", "suggest", 1, 1, 3600);
    // Same key, different action: independent bucket.
    expect((await rl.take("ipA", "check", 1, 1, 3600)).allowed).toBe(true);
    // Same action, different key: independent bucket.
    expect((await rl.take("ipB", "suggest", 1, 1, 3600)).allowed).toBe(true);
  });

  it("refills tokens proportionally to elapsed time", async () => {
    const { do: rl, storage } = makeRateLimiter();
    // Drain completely (limit = 10).
    for (let i = 0; i < 10; i++) await rl.take("ip", "suggest", 1, 10, 3600);

    // Simulate 360s elapsed (10% of the 1h window => 1 token refilled).
    const key = bucketKey("suggest", "ip");
    const state = (await storage.get<{ tokens: number; lastRefill: number }>(key))!;
    await storage.put(key, { ...state, lastRefill: Date.now() - 360_000 });

    const d = await rl.take("ip", "suggest", 1, 10, 3600);
    expect(d.allowed).toBe(true);
    expect(d.remaining).toBe(0);
  });

  it("caps refill at the bucket limit", async () => {
    const { do: rl, storage } = makeRateLimiter();
    await rl.take("ip", "suggest", 5, 10, 3600); // remaining 5
    // Pretend a year passed — should refill only to 10.
    const key = bucketKey("suggest", "ip");
    const state = (await storage.get<{ tokens: number; lastRefill: number }>(key))!;
    await storage.put(key, { ...state, lastRefill: Date.now() - 86_400_000 });

    const d = await rl.take("ip", "suggest", 1, 10, 3600);
    expect(d.allowed).toBe(true);
    expect(d.remaining).toBe(9);
  });

  it("supports multi-token cost in a single call", async () => {
    const { do: rl } = makeRateLimiter();
    const d = await rl.take("ip", "suggest", 5, 10, 3600);
    expect(d.allowed).toBe(true);
    expect(d.remaining).toBe(5);
  });

  it("fails closed with a window-length retryAfter when cost > limit", async () => {
    const { do: rl } = makeRateLimiter();
    const d = await rl.take("ip", "suggest", 100, 10, 3600);
    expect(d.allowed).toBe(false);
    expect(d.retryAfter).toBe(3600);
  });

  it("throws on non-positive parameters", async () => {
    const { do: rl } = makeRateLimiter();
    await expect(rl.take("ip", "suggest", 0, 10, 3600)).rejects.toThrow();
    await expect(rl.take("ip", "suggest", 1, 0, 3600)).rejects.toThrow();
    await expect(rl.take("ip", "suggest", 1, 10, 0)).rejects.toThrow();
  });

  it("arms the GC alarm on first use", async () => {
    const { do: rl, storage } = makeRateLimiter();
    expect(await storage.getAlarm()).toBe(null);
    await rl.take("ip", "suggest", 1, 10, 3600);
    expect(await storage.getAlarm()).not.toBe(null);
  });
});

describe("RateLimiter.alarm", () => {
  it("deletes buckets untouched for over 24h and re-arms itself", async () => {
    const { do: rl, storage } = makeRateLimiter();
    const freshKey = bucketKey("suggest", "fresh");
    const staleKey = bucketKey("suggest", "stale");
    await storage.put(freshKey, { tokens: 5, lastRefill: Date.now() });
    await storage.put(staleKey, {
      tokens: 5,
      lastRefill: Date.now() - 25 * 60 * 60 * 1000,
    });
    expect(await storage.get(freshKey)).toBeDefined();
    expect(await storage.get(staleKey)).toBeDefined();

    await rl.alarm();

    expect(await storage.get(freshKey)).toBeDefined();
    expect(await storage.get(staleKey)).toBeUndefined();
    expect(await storage.getAlarm()).not.toBe(null);
  });
});
