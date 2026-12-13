import type { AvailabilityResult } from "@domain-idea-agent/schemas";
import type { AvailabilityProvider } from "./provider.ts";
import { CircuitBreaker } from "./breaker.ts";
import { emitMetric } from "../../lib/metrics.ts";

/**
 * Hybrid availability provider (ADR-4) with T3 resilience:
 *
 *   RDAP first → Registrar fallback → narrow registry WHOIS (.ai/.io).
 *
 * Resilience contract (T3) — `check` NEVER throws and NEVER lets one sick
 * source fail the request:
 *   - each source runs behind an isolate-local CircuitBreaker; an OPEN source
 *     is skipped for a cooldown window (one half-open probe after cooldown),
 *   - a source that THROWS is treated as "inconclusive for this batch" (its
 *     domains fall through to the next source or stay unknown) and counts as
 *     a breaker failure,
 *   - state changes emit `breaker` metrics (visible in tail + Analytics
 *     Engine).
 */

interface BreakerOpts {
  threshold?: number;
  cooldownMs?: number;
}

function guarded(
  name: string,
  source: AvailabilityProvider,
  opts: BreakerOpts = {},
): {
  check(domains: string[]): Promise<AvailabilityResult[]>;
  provider: AvailabilityProvider;
} {
  const breaker = new CircuitBreaker((state) => {
    emitMetric("breaker", { source: name, state });
  }, opts);
  return {
    provider: source,
    async check(domains: string[]): Promise<AvailabilityResult[]> {
      if (!breaker.canPass()) {
        emitMetric("breaker", { source: name, skipped: true });
        return [];
      }
      try {
        const results = await source.check(domains);
        breaker.onSuccess();
        return results;
      } catch (e) {
        breaker.onFailure();
        // Inconclusive batch — never propagate. The hybrid merge treats an
        // empty result set as "unresolved" and falls through to the next
        // source (or leaves `available: null` — never a guess).
        emitMetric("timeout", { source: `availability.${name}` });
        console.warn(`availability source "${name}" failed batch`, {
          count: domains.length,
          message: (e as Error)?.message?.slice(0, 120),
        });
        return [];
      }
    },
  };
}

export function createHybridProvider(
  rdap: AvailabilityProvider,
  registrar: AvailabilityProvider,
  whois: AvailabilityProvider,
  opts: { rdap?: BreakerOpts; registrar?: BreakerOpts; whois?: BreakerOpts } = {},
): AvailabilityProvider {
  const gRdap = guarded("rdap", rdap, opts.rdap);
  const gRegistrar = guarded("registrar", registrar, opts.registrar);
  const gWhois = guarded("whois", whois, opts.whois);

  return {
    name: "hybrid",

    async check(domains: string[]): Promise<AvailabilityResult[]> {
      const rdapResults = await gRdap.check(domains);
      const resolved = new Map<string, AvailabilityResult>();
      for (const result of rdapResults) {
        if (result.available !== null) resolved.set(result.domain, result);
      }

      const afterRdap = domains.filter((d) => !resolved.has(d));
      if (afterRdap.length > 0) {
        const registrarResults = await gRegistrar.check(afterRdap);
        for (const result of registrarResults) {
          if (result.available !== null) resolved.set(result.domain, result);
        }
      }

      const afterRegistrar = domains.filter((d) => !resolved.has(d));
      if (afterRegistrar.length > 0) {
        const whoisResults = await gWhois.check(afterRegistrar);
        for (const result of whoisResults) {
          if (result.available !== null) resolved.set(result.domain, result);
        }
      }

      // Assemble in input order; unresolved domains stay `available: null`
      // with the RDAP-provenanced reason when we have one (never a guess).
      const rdapByDomain = new Map(rdapResults.map((r) => [r.domain, r]));
      return domains.map((domain) => {
        const hit = resolved.get(domain);
        if (hit) return hit;
        const lastKnown = rdapByDomain.get(domain);
        return {
          domain,
          available: null,
          priceUsd: null,
          checkedAt: new Date().toISOString(),
          source: lastKnown?.source ?? "rdap",
          reason: lastKnown?.reason ?? "hybrid_inconclusive",
        } satisfies AvailabilityResult;
      });
    },

    registerUrl(domain: string): string | null {
      return (
        gRegistrar.provider.registerUrl(domain) ??
        gRdap.provider.registerUrl(domain) ??
        gWhois.provider.registerUrl(domain)
      );
    },
  };
}
