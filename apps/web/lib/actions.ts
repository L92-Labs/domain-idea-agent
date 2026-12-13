"use client";

import type { NameResult, TldOption } from "@domain-idea-agent/schemas";
import type { ShortlistEntry } from "./store";

/**
 * Best (ranked-first) TLD option for a row. The API ranks `tlds[]` best-first,
 * so the first entry is the recommended ending for that name.
 */
export function bestTldOption(result: NameResult): TldOption | undefined {
  return result.tlds[0];
}

/**
 * Project a NameResult into the small persisted shortlist shape. Used both when
 * saving a fresh row and when hydrating an existing entry after a re-search.
 */
export function toShortlistEntry(result: NameResult): ShortlistEntry {
  const best = bestTldOption(result);
  return {
    name: result.name,
    score: result.score,
    bestDomain: best?.domain ?? result.name,
    bestTld: best?.tld ?? "",
    bestAvailable: best?.available ?? null,
    verdict: result.verdict,
    crowding: result.crowding,
    savedAt: Date.now(),
  };
}

/**
 * Copy text to the clipboard without throwing on unsupported environments.
 * Returns true on success. The M2.11 handoff uses this immediately before
 * window.open so the user can paste the domain into Cloudflare Registrar.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy executor below.
  }
  // Legacy fallback for browsers / preview contexts that block the async
  // clipboard API. Best-effort; the caller surfaces a message either way.
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "absolute";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Copy a "name + best domain" line for the per-result copy action (M2.9).
 * Format is intentionally plain-text so it pastes cleanly anywhere.
 */
export function formatNameForCopy(result: NameResult): string {
  const best = bestTldOption(result);
  const domain = best?.domain ?? `${result.name}.com`;
  const parts = [result.name, domain];
  if (best?.priceUsd) parts.push(`(~$${best.priceUsd}/yr)`);
  return parts.join(" · ");
}
