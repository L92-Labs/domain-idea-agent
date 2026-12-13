/**
 * Stage 1 — candidate pool (formerly inline in routes/suggest.ts).
 * Cache-first name generation + dedupe + hard toxic-substring filter.
 */
import type { NameCandidate } from "../namegen.ts";
import { generateNames } from "../namegen.ts";
import { suggKey, readSugg, writeSugg } from "../cache.ts";
import { containsToxicSubstring, bumpFilteredCounter } from "../filters.ts";
import { emitMetric, startTimer } from "../../lib/metrics.ts";
import type { PipelineEnv } from "./types.ts";

/** M1.3 fixed pool size — independent of the requested display count. */
export const CANDIDATE_POOL_SIZE = 45;

export interface CandidatePool {
  candidates: NameCandidate[];
  cacheHit: boolean;
  namegenMs: number | null;
}

/**
 * Load (or generate + cache) the candidate pool. The cache key is independent
 * of `count`, `searchMode`, and `endingsPerName`: the pool is a fixed-size,
 * mode-independent constant and those fields only affect downstream filtering.
 */
export async function loadCandidatePool(
  env: PipelineEnv,
  input: {
    idea: string;
    tlds: string[];
    maxLength?: number | undefined;
    allowHyphens?: boolean | undefined;
    language?: string | undefined;
    direction?: string | undefined;
  },
): Promise<CandidatePool> {
  // Mirrors the pre-refactor cache key, extended with `direction` (issue #7):
  // {tlds, maxLength, allowHyphens, language, direction} with mode/count/
  // endings stripped (mode-independent pool). A different direction is a
  // different pool by design — the steering changes the prompt.
  const constraintsForCache = {
    tlds: input.tlds,
    maxLength: input.maxLength,
    allowHyphens: input.allowHyphens,
    language: input.language,
    direction: input.direction,
  };
  const key = await suggKey(input.idea, constraintsForCache);
  let candidates = await readSugg<NameCandidate[]>(env.CACHE, key);
  const cacheHit = candidates !== null;
  emitMetric("cache", { surface: "sugg", hit: cacheHit });

  let namegenMs: number | null = null;
  if (!candidates) {
    const model = env.NAMEGEN_MODEL || "@cf/moonshotai/kimi-k2.6";
    const timer = startTimer();
    candidates = await generateNames(
      env.AI,
      model,
      {
        idea: input.idea,
        count: CANDIDATE_POOL_SIZE,
        maxLength: input.maxLength ?? 15,
        allowHyphens: input.allowHyphens ?? false,
        language: typeof input.language === "string" ? input.language : "en",
        direction: input.direction,
      },
      env.AI_GATEWAY_ID,
    );
    namegenMs = timer.elapsedMs();
    if (candidates.length > 0) {
      await writeSugg(env.CACHE, key, candidates);
    }
  }
  return { candidates, cacheHit, namegenMs };
}

/**
 * Round-2 regeneration pool (professional loop recovery). Never cached — the
 * avoid-list prompt differs per request. Failure returns an empty pool; the
 * caller falls through with round 1 only.
 */
export async function regeneratePool(
  env: PipelineEnv,
  input: {
    idea: string;
    maxLength?: number | undefined;
    allowHyphens?: boolean | undefined;
    language?: string | undefined;
    direction?: string | undefined;
    avoid: { name: string; reason: string }[];
  },
): Promise<NameCandidate[]> {
  const model = env.NAMEGEN_MODEL || "@cf/moonshotai/kimi-k2.6";
  try {
    return await generateNames(
      env.AI,
      model,
      {
        idea: input.idea,
        count: CANDIDATE_POOL_SIZE,
        maxLength: input.maxLength ?? 15,
        allowHyphens: input.allowHyphens ?? false,
        language: input.language ?? "en",
        direction: input.direction,
        avoid: input.avoid,
      },
      env.AI_GATEWAY_ID,
    );
  } catch {
    return [];
  }
}

/**
 * Dedupe candidates by name (defensive — the LLM occasionally repeats) and
 * drop any whose name contains a curated toxic substring. Each dropped name
 * increments the date-sharded `metrics:filtered:{YYYY-MM-DD}` KV counter
 * (best-effort; never blocks the request).
 */
export function dedupeAndFilter(
  candidates: NameCandidate[],
  kv: KVNamespace,
): NameCandidate[] {
  const seen = new Set<string>();
  const uniques = candidates.filter((cand) => {
    if (seen.has(cand.name)) return false;
    seen.add(cand.name);
    return true;
  });
  let droppedByFilter = 0;
  const safe = uniques.filter((cand) => {
    if (containsToxicSubstring(cand.name)) {
      droppedByFilter += 1;
      return false;
    }
    return true;
  });
  if (droppedByFilter > 0) {
    void bumpFilteredCounter(kv, droppedByFilter);
    emitMetric("suggest.filtered", { dropped: droppedByFilter });
  }
  return safe;
}
