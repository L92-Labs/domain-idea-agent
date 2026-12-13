import type {
  WebFootprintAnalysis,
  WebResult,
  WebSearch,
} from "@domain-idea-agent/schemas";
import { emitMetric } from "../../lib/metrics.ts";

function normalizeName(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function compactName(value: string): string {
  return normalizeName(value).replace(/\s+/g, "");
}

function phraseMatches(value: string, name: string): boolean {
  const normalizedValue = ` ${normalizeName(value)} `;
  const normalizedName = normalizeName(name);
  return normalizedName.length > 0 && normalizedValue.includes(` ${normalizedName} `);
}

function urlParts(url: string): { host: string; firstPathSegment: string } {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    const firstPathSegment = parsed.pathname.split("/").filter(Boolean)[0] ?? "";
    return { host, firstPathSegment };
  } catch {
    return { host: "", firstPathSegment: "" };
  }
}

/**
 * A conservative, explainable name-match heuristic. It only considers the
 * result title, the site's leading hostname label, and its first path segment;
 * descriptions are intentionally excluded because incidental mentions are noisy.
 */
export function webResultMatchesName(name: string, result: WebResult): boolean {
  return phraseMatches(result.title, name) || webResultIdentityMatchesName(name, result);
}

/**
 * Strong identity evidence: the candidate owns the leading hostname label or
 * the first URL path segment. Unlike a title mention, this normally represents
 * a site, profile, organization, or handle using the name itself.
 */
export function webResultIdentityMatchesName(name: string, result: WebResult): boolean {
  const needle = compactName(name);
  if (!needle) return false;

  const { host, firstPathSegment } = urlParts(result.url);
  const leadingHostLabel = host.split(".")[0] ?? "";

  return (
    compactName(leadingHostLabel) === needle ||
    compactName(firstPathSegment) === needle
  );
}

/**
 * Turns raw search evidence into a separate decision signal. This never feeds
 * the base name score or ranking (§8b); it only explains potential web overlap.
 */
export function analyzeWebFootprint(
  name: string,
  results: WebResult[],
): WebFootprintAnalysis {
  const exactMatchCount = results.filter((result) =>
    result.nameMatch ?? webResultMatchesName(name, result),
  ).length;
  const distinctHostCount = new Set(
    results.map((result) => result.host ?? urlParts(result.url).host).filter(Boolean),
  ).size;

  const level: WebFootprintAnalysis["level"] =
    results.length === 0
      ? "clear"
      : exactMatchCount === 0
        ? "light"
        : exactMatchCount === 1
          ? "moderate"
          : "strong";

  return { level, exactMatchCount, distinctHostCount };
}

/**
 * Brave Search adapter (§8b v2; §14 — external API behind an interface).
 * Used for single-name deep checks and the explicitly enabled professional-ready
 * shortlist. The suggest route caps that paid screening to 30 candidates.
 * Fail-closed: returns null when no token or upstream errors (the UI shows "unknown").
 */
export async function braveSearch(
  query: string,
  token: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<WebSearch | null> {
  if (!token) return null;
  // Brand candidates are often coined words. Brave enables spellcheck by
  // default and searches the corrected query, which can silently turn a name
  // such as "freightsave" into evidence for "FreightWaves". Force an exact
  // phrase and disable correction so every result is evidence for the name the
  // user actually asked us to assess.
  const literalQuery = query.trim().replace(/["\\]/g, " ").replace(/\s+/g, " ");
  const params = new URLSearchParams({
    q: `"${literalQuery}"`,
    count: "10",
    spellcheck: "false",
  });
  const url = `https://api.search.brave.com/res/v1/web/search?${params}`;
  let res: Response;
  try {
    res = await fetcher(url, {
      headers: {
        "X-Subscription-Token": token,
        Accept: "application/json",
        "Accept-Encoding": "gzip",
      },
      signal: AbortSignal.timeout(4000),
    });
  } catch (err) {
    // M3.8 — distinguish timeout from network errors so the operator can spot
    // a chronically slow Brave response. AbortSignal.timeout throws TimeoutError
    // (DOMException with name 'TimeoutError' in Workers; some runtimes surface
    // 'AbortError' too). Anything else is treated as a network failure.
    const name = (err as Error | undefined)?.name ?? "Error";
    emitMetric("timeout", {
      source: "brave.search",
      reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : name,
    });
    return null;
  }
  if (!res.ok) return null;
  const data = (await res.json()) as {
    query?: { altered?: string };
    web?: { results?: { title?: string; url?: string; description?: string }[] };
  };
  // Defensive fail-closed guard in case upstream ever rewrites a query despite
  // spellcheck=false. Irrelevant evidence must never clear a professional name.
  if (data.query?.altered) return null;
  const raw = data.web?.results ?? [];
  const results: WebResult[] = raw
    .filter(
      (r) =>
        r &&
        typeof r.title === "string" &&
        typeof r.url === "string" &&
        // XSS guard: only emit http(s) URLs (these render as <a href> in the UI).
        /^https?:\/\//i.test(r.url),
    )
    .slice(0, 5)
    .map((result) => {
      const base: WebResult = {
        title: result.title!,
        url: result.url!,
        description: result.description ?? "",
        host: urlParts(result.url!).host,
      };
      return { ...base, nameMatch: webResultMatchesName(query, base) };
    });
  return {
    resultCount: results.length,
    results,
    analysis: analyzeWebFootprint(query, results),
  };
}
