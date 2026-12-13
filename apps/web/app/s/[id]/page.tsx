"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Bookmark } from "lucide-react";
import type { NameResult } from "@domain-idea-agent/schemas";
import { fetchShortlist } from "@/lib/api";
import { useShortlistStore, type ShortlistEntry } from "@/lib/store";
import { toShortlistEntry } from "@/lib/actions";
import { Results } from "../../results";
import { SiteShell } from "../../site-shell";

/**
 * P4 — shared shortlist view (/s/<id>). Capability URL: anyone with the id
 * can read the snapshot. Renders the stored results read-only via the same
 * Results component used by the search page, and offers a one-tap "save all"
 * that hydrates the visitor's local shortlist so the names follow them into
 * their own searches.
 */
export default function SharedShortlistPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const [id, setId] = useState<string | null>(null);
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "error"; message: string }
    | { kind: "ready"; idea?: string; results: NameResult[]; createdAt: string }
  >({ kind: "loading" });
  const [savedAll, setSavedAll] = useState(false);

  useEffect(() => {
    let cancelled = false;
    params.then(async ({ id: shortlistId }) => {
      if (cancelled) return;
      setId(shortlistId);
      try {
        const data = await fetchShortlist(shortlistId);
        if (cancelled) return;
        setState({
          kind: "ready",
          idea: data.shortlist.idea,
          results: data.shortlist.results,
          createdAt: data.createdAt,
        });
      } catch {
        if (!cancelled) {
          setState({
            kind: "error",
            message: "This shared shortlist doesn't exist or is no longer available.",
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [params]);

  function saveAll(results: NameResult[]) {
    const { add } = useShortlistStore.getState();
    const existing = useShortlistStore.getState().entries;
    for (const result of results) {
      if (!existing[result.name]) {
        const entry: ShortlistEntry = toShortlistEntry(result);
        add(entry);
      }
    }
    setSavedAll(true);
  }

  return (
    <SiteShell>
      <section className="shared-shortlist" aria-labelledby="shared-title">
        {state.kind === "loading" && (
          <p className="detail-loading" role="status">
            Loading the shared shortlist…
          </p>
        )}
        {state.kind === "error" && (
          <div className="empty-state" role="alert">
            <div>
              <p className="panel-kicker">Link unavailable</p>
              <h2 id="shared-title">{state.message}</h2>
              <p>
                Ask the sender for a fresh link, or{" "}
                <Link href="/">build your own shortlist</Link>.
              </p>
            </div>
          </div>
        )}
        {state.kind === "ready" && (
          <>
            <header className="results-heading">
              <div>
                <p className="panel-kicker">Shared shortlist</p>
                <h2 id="shared-title">
                  {state.results.length} shared {state.results.length === 1 ? "name" : "names"}
                </h2>
                {state.idea && <p>Idea: {state.idea}</p>}
                <p>
                  Saved {new Date(state.createdAt).toLocaleDateString()} · availability was
                  live-checked at share time and may have changed since.
                </p>
              </div>
              <button
                className="ra-button"
                type="button"
                onClick={() => saveAll(state.results)}
                disabled={savedAll}
              >
                <Bookmark size={14} aria-hidden="true" />
                {savedAll ? "Saved to your device" : "Save all to my shortlist"}
              </button>
            </header>
            <Results results={state.results} idea={state.idea} />
          </>
        )}
        {id && state.kind === "ready" && (
          <p className="sr-only">Shortlist id {id}</p>
        )}
      </section>
    </SiteShell>
  );
}
