import type {
  Avail,
  Enrichment,
  EnrichmentHistory,
  NamespaceSource,
} from "@domain-idea-agent/schemas";
import { resolveSources, ECOSYSTEM_SOURCES } from "./ecosystem.ts";
import { checkNamespaceCached } from "./namespace.ts";
import {
  probeHistory,
  deriveLiability,
  readHistory,
  writeHistory,
} from "./history.ts";
import { assessCollisionSplit } from "./collision.ts";
import { emitMetric } from "../../lib/metrics.ts";

/**
 * §8b enrichment orchestrator.
 *
 * Two-phase contract: the caller (suggest.ts) passes ONLY the top 10 domains —
 * enrichment never runs over the full candidate list. We compute, per domain:
 *
 *   namespaces: { source: avail } for the resolved Tier-A source set
 *   history:    wayback + crt.sh + DoH
 *   collision:  wikidata exact match ∪ namespace-proxy
 *   liability:  "clean" | "prior_use" | "unknown"
 *
 * Per-source hard timeout 1500ms (enforced inside each probe module and by an
 * outer withTimeout race). Every failure — timeout, network, bad JSON — is
 * converted to an "unknown"-equivalent. Enrichment NEVER throws and NEVER
 * blocks the request: if all sources fail, we still return a fully-populated
 * Enrichment with conservative "unknown" / false values.
 */

export interface EnrichEnv {
  GITHUB_TOKEN?: string;
  /** Issue #6 — Docker Hub creds; without them docker stays "unknown" on Workers. */
  DOCKERHUB_USERNAME?: string;
  DOCKERHUB_PAT?: string;
}

export interface EnrichInput {
  /** Pre-resolved sources. If omitted, the ecosystem map (or default) is used. */
  sources?: NamespaceSource[];
  /** Ecosystem hint; ignored when `sources` is supplied. */
  ecosystem?: string;
}

/** All probes share this ceiling so a single hung fetch can never block us. */
const ENRICH_BUDGET_MS = 1500;

/**
 * M1.6 unified orchestration budget. The whole per-domain enrichment (namespace
 * research + collision + history) must resolve within this wall-clock cap. Per-
 * source 1500ms ceilings still apply inside each branch; this overall deadline
 * guarantees a hung source in one branch can't stack on top of the other, so a
 * single domain never blocks longer than ~2.5s. On timeout we return whatever
 * partial results landed (unknown for whatever didn't resolve). Exposed for tests.
 */
export const ORCHESTRATION_BUDGET_MS = 2500;

export const UNKNOWN_HISTORY: EnrichmentHistory = {
  hadWaybackSnapshots: false,
  firstSeenYear: null,
  hadTlsCert: false,
  resolvesNow: false,
  hasMx: false,
  // All probes failed — recorded so consumers reading UNKNOWN_HISTORY can tell
  // these are not confirmed absences. Never cached (enrichHistory returns ok:false).
  probes: { wayback: "fail", crt: "fail", dns: "fail" },
};

/** Resolve the source set for a single name, honouring caller override. */
export function sourcesFor(input: EnrichInput): NamespaceSource[] {
  if (input.sources && input.sources.length > 0) return [...input.sources];
  if (input.ecosystem && ECOSYSTEM_SOURCES[input.ecosystem]) {
    return [...ECOSYSTEM_SOURCES[input.ecosystem]!];
  }
  return resolveSources({});
}

/** Race any promise against a hard timeout. Returns `null` on timeout/reject. */
function withTimeout<T>(p: Promise<T>): Promise<T | null> {
  const timer = new Promise<T | null>((resolve) =>
    setTimeout(() => resolve(null), ENRICH_BUDGET_MS),
  );
  // Wrap p so a rejection resolves to null rather than rejecting the race.
  const safe = p.then(
    (v) => v,
    () => null,
  );
  return Promise.race([safe, timer]);
}

/**
 * Run the namespace bundle for one name. KV is consulted first (cache-first per
 * source); misses are probed concurrently and written back. Never throws.
 */
async function enrichNamespaces(
  kv: KVNamespace,
  name: string,
  sources: NamespaceSource[],
  env: EnrichEnv,
): Promise<Partial<Record<NamespaceSource, Avail>>> {
  const out: Partial<Record<NamespaceSource, Avail>> = {};
  await Promise.allSettled(
    sources.map(async (src) => {
      // checkNamespaceCached never throws — it returns "unknown" on any internal
      // failure (timeout, network, 5xx, 429). Spec §8b: "unknown is never cached",
      // so an "unknown" here == a fresh probe failure this run. We log those so
      // the operator can spot a chronically flaky upstream (GitHub rate-limit,
      // npm 502) without grepping suggest.source.unknown across requests.
      const avail = await checkNamespaceCached(kv, src, name, env);
      out[src] = avail;
      if (avail === "unknown") {
        // M3.8 — per-source probe failure (timeout / network / non-404 error).
        // We don't distinguish timeout vs. network from here — the per-probe
        // AbortSignal.timeout in checkNamespaceCached is the authority and the
        // operator's action is the same either way (look at the source's health).
        emitMetric("timeout", { source: "enrich.namespace", namespace: src });
      }
    }),
  );
  return out;
}

/**
 * NAME-level pre-research: namespaces + collision only (no domain history).
 * This is the per-candidate phase of the Jul 18 amendment — cheap enough
 * (cache-first, 1500ms budgets) to run for EVERY unique generated name so
 * crowding can inform ranking. Never throws.
 *
 * M2.4 — also surfaces the collision split (`collisionExact` /
 * `collisionEntity`). The combined `collision` rollup stays populated for
 * backward compatibility; crowding continues to derive from it.
 */
export interface NameResearch {
  namespaces: Partial<Record<NamespaceSource, Avail>>;
  collision: "likely" | "unlikely" | "unknown";
  /** M2.4 — namespace-registry collision (github/npm/etc). */
  collisionExact?: "likely" | "unlikely" | "unknown";
  /** M2.4 — Wikidata entity collision; wider-web footprint folded in upstream. */
  collisionEntity?: "likely" | "unlikely" | "unknown";
}

export async function researchName(
  name: string,
  kv: KVNamespace,
  env: EnrichEnv,
  input: EnrichInput = {},
): Promise<NameResearch> {
  const sources = sourcesFor(input);
  const namespaces = await enrichNamespaces(kv, name, sources, env);
  const split = await withTimeout(assessCollisionSplit(name, namespaces));
  if (!split) {
    // M3.8 — collision assessment blew through the 1500ms budget.
    emitMetric("timeout", { source: "enrich.collision" });
    return { namespaces, collision: "unknown" };
  }
  return {
    namespaces,
    collision: split.collision,
    collisionExact: split.exact,
    collisionEntity: split.entity,
  };
}

/**
 * DOMAIN-level history (cache-first, TTL 7d). `ok: false` means the probe
 * failed entirely — callers must surface liability "unknown", not "clean".
 * Never throws.
 */
export async function enrichHistory(
  domain: string,
  kv: KVNamespace,
): Promise<{ history: EnrichmentHistory; ok: boolean }> {
  let history: EnrichmentHistory | null;
  try {
    history = await readHistory(kv, domain);
  } catch {
    history = null;
  }
  if (history) return { history, ok: true };

  const probed = await withTimeout(probeHistory(domain));
  if (probed) {
    try {
      await writeHistory(kv, domain, probed);
    } catch {
      // cache write failure is non-fatal
    }
    return { history: probed, ok: true };
  }
  // M3.8 — history probe blew through the 1500ms budget OR errored. We can't
  // tell which from here (withTimeout swallows both as null), so we tag the
  // source as `enrich.history` and the operator can spot chronic latency.
  emitMetric("timeout", { source: "enrich.history" });
  return { history: UNKNOWN_HISTORY, ok: false };
}

/**
 * Enrich a single domain. Returns a complete Enrichment object; never throws.
 *
 * M1.6 — unified orchestration budget: namespace research (namespaces +
 * collision) and domain history run CONCURRENTLY under a single overall
 * deadline (`ORCHESTRATION_BUDGET_MS`). Previously these were two sequential
 * awaits that could stack to ~3s/name; now the wall-clock is the max of the two
 * branches, hard-capped at the budget. Per-source 1500ms ceilings still apply
 * inside each branch. On overall timeout we return whatever partial results
 * landed (unknown for whatever didn't resolve) — enrichment never blocks.
 */
export async function enrichDomain(
  domain: string,
  kv: KVNamespace,
  env: EnrichEnv,
  input: EnrichInput = {},
): Promise<Enrichment> {
  const baseName = domain.split(".")[0] ?? domain;

  // Shared accumulators — each branch writes into these as it resolves.
  let namespaces: Partial<Record<NamespaceSource, Avail>> = {};
  let collision: "likely" | "unlikely" | "unknown" = "unknown";
  let history: EnrichmentHistory = UNKNOWN_HISTORY;
  let historyOk = false;

  // 1+3) Namespaces + collision (per-name research phase).
  const researchTask = researchName(baseName, kv, env, input).then(
    (r) => {
      namespaces = r.namespaces;
      collision = r.collision;
    },
    () => {
      /* branch failure → leave defaults (unknown) */
    },
  );
  // 2) History (cache-first at the domain level; TTL 7d).
  const historyTask = enrichHistory(domain, kv).then(
    (r) => {
      history = r.history;
      historyOk = r.ok;
    },
    () => {
      /* branch failure → leave defaults (UNKNOWN_HISTORY, ok=false) */
    },
  );

  // Overall deadline: race the settled branches against a hard timer. allSettled
  // so a rejection in one branch never aborts the other; the timer resolves
  // first on timeout and we keep whatever partial state was written.
  const timer = new Promise<void>((resolve) =>
    setTimeout(resolve, ORCHESTRATION_BUDGET_MS),
  );
  await Promise.race([Promise.allSettled([researchTask, historyTask]), timer]);

  // 4) Liability. Spec §8b: "clean" = no wayback/certs/DNS, "prior_use" = any
  //    present, "unknown" = sources errored. We treat an entirely-failed history
  //    probe as "unknown" so a hung Wayback/crt.sh/DoH doesn't masquerade as a
  //    "clean" domain.
  const liability: "clean" | "prior_use" | "unknown" = historyOk
    ? deriveLiability(history)
    : "unknown";

  return {
    namespaces: namespaces as Record<NamespaceSource, Avail>,
    history,
    collision,
    liability,
  };
}

/**
 * Batch entry point used by suggest.ts: enrich the top-N (caller passes top 10).
 * Returns Enrichment[] aligned 1:1 with the input `domains` order. Never throws
 * — a domain-level failure yields a fully-"unknown" Enrichment so the request
 * still succeeds.
 *
 * `enrichTop(domains, env, kv)` — env is the Workers Env; we only read
 * GITHUB_TOKEN from it. CACHE is passed explicitly as `kv` for unit testing.
 */
export async function enrichTop(
  domains: string[],
  env: EnrichEnv,
  kv: KVNamespace,
  input: EnrichInput = {},
): Promise<Enrichment[]> {
  const results = await Promise.allSettled(
    domains.map((d) => enrichDomain(d, kv, env, input)),
  );
  return results.map((r) => {
    if (r.status === "fulfilled") return r.value;
    // Defensive: enrichDomain never throws, but degrade gracefully if it somehow does.
    const sources = sourcesFor(input);
    const ns = Object.fromEntries(sources.map((s) => [s, "unknown"])) as Record<
      NamespaceSource,
      Avail
    >;
    return {
      namespaces: ns,
      history: UNKNOWN_HISTORY,
      collision: "unknown" as const,
      liability: "unknown" as const,
    };
  });
}

// re-exports so callers can import everything from the orchestrator
export { resolveSources, ECOSYSTEM_SOURCES, DEFAULT_NAMESPACE_SOURCES } from "./ecosystem.ts";
export {
  probeNamespace,
  checkNamespaceCached,
  readNs,
  writeNs,
  nsKey,
  nsTtl,
} from "./namespace.ts";
export {
  probeHistory,
  deriveLiability,
  readHistory,
  writeHistory,
  histKey,
} from "./history.ts";
export {
  wikidataExactMatch,
  namespaceCollision,
  combineCollision,
  assessCollision,
  assessCollisionSplit,
  type CollisionSplit,
} from "./collision.ts";
