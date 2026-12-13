import type { Avail, NamespaceSource } from "@domain-idea-agent/schemas";

/**
 * §8b — trademark / brand collision signals.
 *
 * Combines two independent signals into a single badge:
 *   "likely"   — Wikidata has an exact-label match, OR ≥3 namespaces are taken.
 *   "unlikely" — 0 namespaces taken AND Wikidata has no exact match.
 *   "unknown"  — Wikidata probe errored and namespace state is mixed.
 *
 * Per-source hard timeout 1500ms (spec §8b). Never throws.
 */

const COLLISION_TIMEOUT_MS = 1500;

function timeoutSignal(): AbortSignal {
  return AbortSignal.timeout(COLLISION_TIMEOUT_MS);
}

/**
 * Wikidata entity search. Returns true when an entity whose label EXACTLY equals
 * `name` (case-insensitive) is returned. The wbsearchentities API is the only
 * public read endpoint we need; no auth.
 */
export async function wikidataExactMatch(name: string): Promise<boolean | null> {
  const url =
    "https://www.wikidata.org/w/api.php" +
    `?action=wbsearchentities&search=${encodeURIComponent(name)}` +
    "&language=en&format=json&origin=*";
  try {
    const res = await fetch(url, {
      signal: timeoutSignal(),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      search?: { label?: string; description?: string }[];
    };
    const list = data.search ?? [];
    if (list.length === 0) return false;
    const lower = name.toLowerCase();
    return list.some((e) => (e.label ?? "").toLowerCase() === lower);
  } catch {
    return null;
  }
}

/**
 * Namespace-proxy signal: count the "taken" verdicts across the supplied
 * namespace results. Returns "likely" / "unlikely" / "unknown".
 *
 *   ≥3 taken                  -> "likely"
 *   ≥1 known & 0 taken        -> "unlikely"
 *   no known results / mixed  -> "unknown"
 *
 * "unknown" Avail values do NOT count as known — they neither help nor hurt.
 * When every source returned "unknown" we have no signal at all, so we surface
 * "unknown" rather than falsely reassuring with "unlikely".
 */
export function namespaceCollision(
  namespaces: Partial<Record<NamespaceSource, Avail>>,
): "likely" | "unlikely" | "unknown" {
  const values = Object.values(namespaces) as Avail[];
  const known = values.filter((v) => v === "taken" || v === "available");
  if (known.length === 0) return "unknown";
  const taken = known.filter((v) => v === "taken").length;
  if (taken >= 3) return "likely";
  if (taken === 0) return "unlikely";
  return "unknown";
}

/**
 * Combine Wikidata + namespace signals. Wikidata's exact-match is the strongest
 * single signal — if it returns true, we mark "likely" regardless of namespace
 * state. A null Wikidata result (probe failed) leaves the namespace signal in
 * charge.
 */
export function combineCollision(
  wikidata: boolean | null,
  ns: "likely" | "unlikely" | "unknown",
): "likely" | "unlikely" | "unknown" {
  if (wikidata === true) return "likely";
  if (wikidata === false) {
    // No wikidata entity AND namespace state says unlikely → unlikely.
    if (ns === "unlikely") return "unlikely";
    if (ns === "likely") return "likely";
    return "unknown";
  }
  // Wikidata probe failed → defer to namespace signal entirely.
  return ns;
}

/**
 * Convenience: probe Wikidata and combine with the already-resolved namespace
 * map. Never throws.
 */
export async function assessCollision(
  name: string,
  namespaces: Partial<Record<NamespaceSource, Avail>>,
): Promise<"likely" | "unlikely" | "unknown"> {
  try {
    const [wd] = await Promise.all([wikidataExactMatch(name)]);
    return combineCollision(wd, namespaceCollision(namespaces));
  } catch {
    return "unknown";
  }
}

/**
 * M2.4 — collision split. Same probes as `assessCollision`, but returns BOTH
 * independent signals instead of the combined rollup:
 *   exact  — same name on a builder-namespace registry (github/npm/...).
 *            This is `namespaceCollision(namespaces)`.
 *   entity — Wikidata entity (organization / public figure / brand) exact match.
 *            'likely' when an entity exists, 'unlikely' when Wikidata was probed
 *            AND found no match, 'unknown' when the probe failed.
 *
 * The combined `collision` field (rollup) is still derived via `combineCollision`
 * so legacy clients and the crowding badge keep working unchanged.
 */
export interface CollisionSplit {
  /** Rollup — same value `assessCollision` returned in M1. */
  collision: "likely" | "unlikely" | "unknown";
  /** M2.4 namespace-registry collision. */
  exact: "likely" | "unlikely" | "unknown";
  /** M2.4 Wikidata entity collision (wider-web footprint folded in upstream). */
  entity: "likely" | "unlikely" | "unknown";
}

/**
 * Probe Wikidata and return the collision split. The `entity` signal is the
 * Wikidata exact-match mapped onto the {likely, unlikely, unknown} tri-state:
 *   true  -> likely
 *   false -> unlikely
 *   null  -> unknown (probe failed)
 *
 * The wider-web footprint (Brave + AI) is folded in by the suggest route when
 * it ran: if the route observed a strong/moderate wider-web overlap, it will
 * overwrite `entity` with 'likely' on the row's Enrichment. That override
 * lives in the route because Brave/AI evidence is not available at this layer.
 */
export async function assessCollisionSplit(
  name: string,
  namespaces: Partial<Record<NamespaceSource, Avail>>,
): Promise<CollisionSplit> {
  const exact = namespaceCollision(namespaces);
  let wd: boolean | null;
  try {
    wd = await wikidataExactMatch(name);
  } catch {
    wd = null;
  }
  const entity: "likely" | "unlikely" | "unknown" =
    wd === true ? "likely" : wd === false ? "unlikely" : "unknown";
  return {
    collision: combineCollision(wd, exact),
    exact,
    entity,
  };
}
