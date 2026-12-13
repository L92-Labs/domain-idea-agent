import { describe, expect, it } from "vitest";
import { CircuitBreaker } from "../src/core/availability/breaker.ts";
import { createHybridProvider } from "../src/core/availability/hybrid.ts";
import type { AvailabilityProvider } from "../src/core/availability/provider.ts";
import type { AvailabilityResult } from "@domain-idea-agent/schemas";

/**
 * T3 — breaker + hybrid resilience: a misbehaving source must never fail the
 * request, must open after repeated failures, must half-open probe after the
 * cooldown, and the hybrid merge must preserve input order with honest
 * unknowns.
 */

function fakeSource(behavior: (domains: string[]) => Promise<AvailabilityResult[]>): AvailabilityProvider {
  return {
    name: "rdap",
    check: behavior,
    registerUrl: () => null,
  };
}

function res(domain: string, available: boolean | null): AvailabilityResult {
  return {
    domain,
    available,
    priceUsd: null,
    checkedAt: new Date().toISOString(),
    source: "rdap",
  };
}

describe("CircuitBreaker (T3)", () => {
  it("opens after `threshold` consecutive failures and refuses passage", () => {
    const b = new CircuitBreaker(undefined, { threshold: 3, cooldownMs: 1000 }, () => 0);
    b.onFailure();
    b.onFailure();
    expect(b.state).toBe("closed");
    expect(b.canPass()).toBe(true);
    b.onFailure();
    expect(b.state).toBe("open");
    expect(b.canPass()).toBe(false);
  });

  it("half-opens after the cooldown and admits exactly one probe", () => {
    const clock = { now: 0 };
    const b = new CircuitBreaker(undefined, { threshold: 1, cooldownMs: 1000 }, () => clock.now);
    b.onFailure();
    expect(b.state).toBe("open");
    clock.now = 1500;
    expect(b.canPass()).toBe(true); // the one probe
    expect(b.state).toBe("half-open");
    expect(b.canPass()).toBe(false); // probe consumed — no stampede
    b.onSuccess();
    expect(b.state).toBe("half-open"); // needs successResetCount (default 2)
    b.onSuccess();
    expect(b.state).toBe("closed");
    expect(b.canPass()).toBe(true);
  });

  it("a failed half-open probe reopens immediately", () => {
    let clock = 0;
    const b = new CircuitBreaker(undefined, { threshold: 1, cooldownMs: 1000 }, () => clock);
    b.onFailure();
    clock = 1500;
    b.canPass();
    b.onFailure();
    expect(b.state).toBe("open");
    expect(b.canPass()).toBe(false);
  });

  it("announces transitions to the metric hook", () => {
    const transitions: string[] = [];
    const b = new CircuitBreaker((s) => transitions.push(s), { threshold: 1, cooldownMs: 1 }, () => 0);
    b.onFailure();
    expect(transitions).toEqual(["open"]);
  });
});

describe("createHybridProvider resilience (T3)", () => {
  it("never throws when every source throws — returns honest unknowns", async () => {
    const boom = fakeSource(async () => {
      throw new Error("upstream sick");
    });
    const provider = createHybridProvider(boom, boom, boom);
    const results = await provider.check(["example.com"]);
    expect(results).toHaveLength(1);
    expect(results[0]!.domain).toBe("example.com");
    expect(results[0]!.available).toBeNull();
  });

  it("falls through to the next source when the first throws", async () => {
    let registrarCalls = 0;
    const sickRdap = fakeSource(async () => {
      throw new Error("rdap down");
    });
    const healthyRegistrar = fakeSource(async (domains: string[]) => {
      registrarCalls += 1;
      return domains.map((d) => res(d, false));
    });
    const provider = createHybridProvider(sickRdap, healthyRegistrar, sickRdap);
    const results = await provider.check(["a.com", "b.com"]);
    expect(registrarCalls).toBe(1);
    expect(results.map((r) => r.available)).toEqual([false, false]);
  });

  it("opens the breaker after repeated failures and skips the doomed source", async () => {
    let calls = 0;
    const sick = fakeSource(async () => {
      calls += 1;
      throw new Error("still sick");
    });
    const healthy = fakeSource(async (domains: string[]) => domains.map((d) => res(d, true)));
    const provider = createHybridProvider(sick, healthy, healthy, {
      rdap: { threshold: 2, cooldownMs: 60_000 },
    });

    await provider.check(["a.com"]); // failure 1
    await provider.check(["b.com"]); // failure 2 → opens
    expect(calls).toBe(2);
    await provider.check(["c.com"]); // breaker open → rdap skipped entirely
    expect(calls).toBe(2);
    const results = await provider.check(["d.com"]);
    expect(results[0]!.available).toBe(true); // healthy sources still answer
  });
});
