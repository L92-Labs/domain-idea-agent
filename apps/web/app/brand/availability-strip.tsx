"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  checkAvailability,
  checkNamespace,
  type AvailabilityResult,
} from "@/lib/api";
import type { Avail, NamespaceSource } from "@domain-idea-agent/schemas";

/**
 * AvailabilityStrip — compact, lazy, live-availability summary shown at the top
 * of the brand studio. Secondary to the logo/kit flow: the panel does NOT wait
 * on it, and any failure degrades to an honest "unavailable right now" rather
 * than blocking the user (§14 fail-closed). Both queries are cached per name
 * for 1h (staleTime) so iterating on the same name doesn't refetch.
 *
 *   Domain availability — scans the default 3 endings (.com/.dev/.app) PLUS
 *   the carried TLD when the user arrived from a result row deep link. Each
 *   pill reuses the results-page vocabulary (tld-free/tld-taken/tld-unknown)
 *   so the signals read the same way across surfaces.
 *
 *   Namespace summary — github/npm/pypi/docker taken-or-available dots,
 *   mirroring the results row's NsSummary.
 *
 * The queryKey for the domain check includes the resolved TLD set so changing
 * the carried ending (a different deep link) refetches the right domains; the
 * namespace query is keyed by name only (it doesn't depend on the ending).
 */

/**
 * Default endings the brand studio probes when no TLD was carried from a
 * result row deep link. Capped at 3 to keep the /api/check call cheap and the
 * strip compact — these are the most-registered dev-tool endings.
 */
const DEFAULT_BRAND_TLDS = ["com", "dev", "app"] as const;

/**
 * Default code-registry sources for the namespace summary (§8b Tier A free
 * defaults). The strip surfaces taken/available per source so the user knows
 * whether their name is ownable across the common dev registries.
 */
const BRAND_NS_SOURCES: ReadonlyArray<NamespaceSource> = [
  "github",
  "npm",
  "pypi",
  "docker",
];

/** Compact, user-facing labels for the registry sources the strip probes. */
const BRAND_NS_TITLE: Record<string, string> = {
  github: "GitHub username or organization",
  npm: "npm JavaScript package",
  pypi: "PyPI Python package",
  docker: "Docker Hub image",
};

/** Friendly one-line explanation for an Avail bucket, mirrored from
 * results.tsx (small lookup table — duplicated rather than promoted to keep
 * the strip self-contained). */
function brandNsWord(avail: Avail): string {
  switch (avail) {
    case "available":
      return "free—you can take it";
    case "taken":
      return "already taken";
    case "unknown":
      return "couldn’t check";
  }
}

/** Friendly tooltip for a domain-ending pill, derived from the raw result. */
function brandAvailTitle(
  name: string,
  tld: string,
  result: AvailabilityResult | undefined,
): string {
  const domain = `${name}.${tld}`;
  if (!result) return `${domain}: availability couldn’t be verified`;
  const via = result.source
    ? ` (checked via ${result.source.toUpperCase()})`
    : "";
  if (result.available === true) {
    const price = result.priceUsd ? ` — about $${result.priceUsd}/yr` : "";
    return `${domain} is free${price}${via}`;
  }
  if (result.available === false) return `${domain} is already registered${via}`;
  return `${domain}: availability couldn’t be verified`;
}

export function AvailabilityStrip({
  name,
  tld,
}: {
  name: string;
  tld: string;
}) {
  // Dedupe + order-preserve the TLD set. Defaults first; carried TLD appended
  // when set and not already in the list (e.g. user clicked Brand on a .com
  // row -> no duplicate .com pill).
  const tlds = useMemo(() => {
    const out: string[] = [...DEFAULT_BRAND_TLDS];
    if (tld && !out.includes(tld)) out.push(tld);
    return out;
  }, [tld]);
  const domains = useMemo(
    () => tlds.map((t) => `${name}.${t}`),
    [name, tlds],
  );

  const checkQuery = useQuery({
    queryKey: ["brand-check", name, tlds.join("|")],
    queryFn: () => checkAvailability(domains),
    staleTime: 60 * 60 * 1000,
    enabled: name.trim().length > 0,
  });
  const nsQuery = useQuery({
    queryKey: ["brand-namespace", name],
    queryFn: () => checkNamespace(name, [...BRAND_NS_SOURCES]),
    staleTime: 60 * 60 * 1000,
    enabled: name.trim().length > 0,
  });

  // Index the (unordered) check results by domain for O(1) pill lookup.
  const byDomain = useMemo(() => {
    const m = new Map<string, AvailabilityResult>();
    for (const r of checkQuery.data?.results ?? []) m.set(r.domain, r);
    return m;
  }, [checkQuery.data]);

  // Both legs failed -> one honest outage line. A single leg failing renders
  // an inline per-section note so the user still gets partial signal.
  const bothFailed = checkQuery.isError && nsQuery.isError;

  return (
    <section
      className="brand-avail"
      aria-labelledby="brand-avail-title"
      aria-live="polite"
    >
      <div className="brand-avail-head">
        <h3 id="brand-avail-title">Live availability</h3>
        <span className="brand-avail-note">Live · checked on demand</span>
      </div>

      {bothFailed ? (
        <p className="brand-avail-error">
          Live availability is unavailable right now.
        </p>
      ) : (
        <>
          <div
            className="brand-avail-row"
            aria-label={`Domain endings for ${name}`}
          >
            {tlds.map((t) => {
              const domain = `${name}.${t}`;
              const result = byDomain.get(domain);
              const state =
                result?.available === true
                  ? "free"
                  : result?.available === false
                    ? "taken"
                    : "unknown";
              return (
                <span
                  key={t}
                  className={`tld-pill tld-${state}`}
                  title={brandAvailTitle(name, t, result)}
                >
                  .{t}
                </span>
              );
            })}
            {checkQuery.isPending && (
              <span className="brand-avail-pending">checking domains…</span>
            )}
            {checkQuery.isError && (
              <span className="brand-avail-pending">
                domain check unavailable
              </span>
            )}
          </div>

          <div
            className="brand-avail-ns"
            aria-label={`Registry name availability for ${name}`}
          >
            <span className="ns-label">Name on</span>
            {BRAND_NS_SOURCES.map((source) => {
              const avail = nsQuery.data?.namespaces[source] ?? "unknown";
              return (
                <span
                  key={source}
                  className={`nsdot ns-${avail}`}
                  title={`${BRAND_NS_TITLE[source] ?? source}: ${brandNsWord(avail)}`}
                  aria-label={`${source} ${avail}`}
                >
                  {source}
                </span>
              );
            })}
            {nsQuery.isPending && (
              <span className="brand-avail-pending">checking registries…</span>
            )}
            {nsQuery.isError && (
              <span className="brand-avail-pending">
                registry check unavailable
              </span>
            )}
          </div>
        </>
      )}
    </section>
  );
}
