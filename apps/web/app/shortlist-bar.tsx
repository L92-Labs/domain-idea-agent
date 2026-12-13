"use client";

import { useMemo, useState } from "react";
import { GitCompare, Link2, Download } from "lucide-react";
import type { ShortlistEntry } from "@/lib/store";

/**
 * M2.9 — shortlist (persisted locally) + compare panel.
 *
 * `entries` is keyed by name and persisted to localStorage by the store. The
 * bar is sticky at the bottom of the viewport so a saved name follows the user
 * through subsequent searches. The compare panel renders when 2+ names are
 * selected (via `compareIds`) and shows a side-by-side diff of the small
 * persisted projection.
 *
 * M2.9 actions were all local; P4 adds a Share action (server snapshot via
 * `onShare`, resolves a capability URL) plus client-side JSON/CSV export.
 */
function VerdictBadge({ verdict }: { verdict?: string }) {
  if (!verdict) return null;
  // Mirror the API verdict vocabulary; legacy/unknown verdicts render as a
  // neutral badge rather than guessing.
  const label =
    verdict === "strong-candidate"
      ? "strong candidate"
      : verdict === "needs-caution"
        ? "needs caution"
        : verdict === "usable"
          ? "usable"
          : verdict;
  const cls =
    verdict === "strong-candidate"
      ? "badge ok"
      : verdict === "needs-caution"
        ? "badge warn"
        : "badge";
  return <span className={cls}>{label}</span>;
}

export function ShortlistBar({
  entries,
  compareIds,
  onRemove,
  onClear,
  onToggleCompare,
  onClearCompare,
  onShare,
}: {
  entries: Record<string, ShortlistEntry>;
  compareIds: string[];
  onRemove: (name: string) => void;
  onClear: () => void;
  onToggleCompare: (name: string) => void;
  onClearCompare: () => void;
  /** P4 — create a share link; resolves with the absolute URL or null. */
  onShare?: () => Promise<string | null>;
}) {
  const [showCompare, setShowCompare] = useState(false);
  const [shareState, setShareState] = useState<"idle" | "working" | "done" | "error">("idle");
  const list = useMemo(
    () =>
      Object.values(entries).sort((a, b) => b.savedAt - a.savedAt),
    [entries],
  );
  const compareEntries = useMemo(
    () =>
      compareIds
        .map((name) => entries[name])
        .filter((e): e is ShortlistEntry => Boolean(e)),
    [compareIds, entries],
  );

  if (list.length === 0) return null;
  const compareCount = compareEntries.length;
  const canCompare = compareCount >= 2;

  return (
    <section
      className="shortlist-bar"
      aria-labelledby="shortlist-title"
      role="region"
    >
      <div className="shortlist-head">
        <div>
          <p className="panel-kicker">Saved on this device</p>
          <h2 id="shortlist-title">
            Shortlist <span className="tabular">({list.length})</span>
          </h2>
        </div>
        <div className="shortlist-actions">
          {onShare && (
            <button
              className="text-button"
              type="button"
              disabled={shareState === "working"}
              onClick={async () => {
                setShareState("working");
                try {
                  const url = await onShare();
                  if (!url) {
                    setShareState("error");
                    return;
                  }
                  const ok = await copyShareLink(url);
                  setShareState(ok ? "done" : "error");
                  if (ok) {
                    window.setTimeout(() => setShareState("idle"), 2500);
                  }
                } catch {
                  setShareState("error");
                }
              }}
              title="Create a shareable link to this shortlist"
            >
              <Link2 size={14} aria-hidden="true" />
              {shareState === "working"
                ? "Creating link…"
                : shareState === "done"
                  ? "Link copied"
                  : shareState === "error"
                    ? "Share failed"
                    : "Share"}
            </button>
          )}
          <ExportMenu entries={list} />
          <button
            className="text-button"
            type="button"
            onClick={() => setShowCompare((value) => !value)}
            aria-expanded={showCompare}
            aria-controls="compare-panel"
            disabled={!canCompare}
            title={canCompare ? "Compare selected names" : "Select 2 or more to compare"}
          >
            <GitCompare size={14} aria-hidden="true" />
            {showCompare ? "Hide compare" : `Compare (${compareCount})`}
          </button>
          <button
            className="text-button danger"
            type="button"
            onClick={() => {
              if (
                window.confirm(
                  `Remove all ${list.length} saved ${list.length === 1 ? "name" : "names"} from this device?`,
                )
              ) {
                onClear();
              }
            }}
          >
            Clear all
          </button>
        </div>
      </div>

      <ul className="shortlist-list">
        {list.map((entry) => {
          const selected = compareIds.includes(entry.name);
          return (
            <li
              key={entry.name}
              className="shortlist-item"
              data-selected={selected}
            >
              <label className="shortlist-compare-toggle">
                <input
                  type="checkbox"
                  checked={selected}
                  onChange={() => onToggleCompare(entry.name)}
                  aria-label={`Compare ${entry.name}`}
                />
                <span className="sr-only">Compare</span>
              </label>
              <div className="shortlist-item-main">
                <span className="shortlist-name">{entry.name}</span>
                <span className="shortlist-domain">
                  {entry.bestDomain}
                  {entry.bestAvailable === true
                    ? ""
                    : entry.bestAvailable === false
                      ? " · taken"
                      : " · unknown"}
                </span>
                <VerdictBadge verdict={entry.verdict} />
              </div>
              <span
                className="shortlist-score tabular"
                aria-label={`Score ${entry.score} out of 100`}
              >
                {entry.score}
              </span>
              <button
                className="text-button danger"
                type="button"
                onClick={() => onRemove(entry.name)}
                aria-label={`Remove ${entry.name} from shortlist`}
              >
                Remove
              </button>
            </li>
          );
        })}
      </ul>

      {!canCompare && compareCount > 0 && (
        <p className="shortlist-compare-hint" role="status">
          Select {2 - compareCount} more to compare side by side.
        </p>
      )}

      {showCompare && canCompare && (
        <div
          id="compare-panel"
          className="compare-panel"
          aria-label="Compare selected names"
          role="region"
        >
          <div className="compare-panel-head">
            <h3>Comparing {compareEntries.length} names</h3>
            <button
              className="text-button"
              type="button"
              onClick={onClearCompare}
            >
              Clear selection
            </button>
          </div>
          <div
            className="compare-grid"
            role="table"
            aria-rowcount={COMPARE_ROWS.length}
            aria-colcount={compareEntries.length + 1}
          >
            {COMPARE_ROWS.map((row) => (
              <div key={row.key} className="compare-row" role="row">
                <div className="compare-row-label" role="rowheader">
                  {row.label}
                </div>
                {compareEntries.map((entry) => (
                  <div
                    key={entry.name}
                    className="compare-cell"
                    role="cell"
                    data-name={entry.name}
                  >
                    {row.render(entry)}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

const COMPARE_ROWS: ReadonlyArray<{
  key: string;
  label: string;
  render: (entry: ShortlistEntry) => React.ReactNode;
}> = [
  {
    key: "name",
    label: "Name",
    render: (e) => <strong>{e.name}</strong>,
  },
  {
    key: "score",
    label: "Score",
    render: (e) => <span className="tabular">{e.score}</span>,
  },
  {
    key: "domain",
    label: "Best domain",
    render: (e) => e.bestDomain,
  },
  {
    key: "available",
    label: "Availability",
    render: (e) =>
      e.bestAvailable === true
        ? "free"
        : e.bestAvailable === false
          ? "taken"
          : "unknown",
  },
  {
    key: "verdict",
    label: "Verdict",
    render: (e) => <VerdictBadge verdict={e.verdict} />,
  },
];

/** Clipboard write with the execCommand fallback (insecure contexts). */
async function copyShareLink(url: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(url);
    return true;
  } catch {
    try {
      const input = document.createElement("textarea");
      input.value = url;
      document.body.appendChild(input);
      input.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(input);
      return ok;
    } catch {
      // Last resort: show the link so the user can copy manually.
      window.prompt("Copy this link:", url);
      return true;
    }
  }
}

function download(filename: string, content: string, type: string) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function csvEscape(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/** P4 — client-side export of the persisted shortlist (JSON + CSV). */
function ExportMenu({ entries }: { entries: ShortlistEntry[] }) {
  const stamp = new Date().toISOString().slice(0, 10);
  return (
    <span className="export-group">
      <button
        className="text-button"
        type="button"
        title="Download the shortlist as JSON"
        onClick={() =>
          download(
            `domainagent-shortlist-${stamp}.json`,
            JSON.stringify(entries, null, 2),
            "application/json",
          )
        }
      >
        <Download size={14} aria-hidden="true" />
        JSON
      </button>
      <button
        className="text-button"
        type="button"
        title="Download the shortlist as CSV"
        onClick={() => {
          const header = ["name", "bestDomain", "bestTld", "bestAvailable", "score", "verdict", "crowding", "savedAt"];
          const rows = entries.map((e) =>
            [
              e.name,
              e.bestDomain,
              e.bestTld,
              e.bestAvailable === true ? "free" : e.bestAvailable === false ? "taken" : "unknown",
              String(e.score),
              e.verdict ?? "",
              e.crowding ?? "",
              new Date(e.savedAt).toISOString(),
            ]
              .map(csvEscape)
              .join(","),
          );
          download(
            `domainagent-shortlist-${stamp}.csv`,
            [header.map(csvEscape).join(","), ...rows].join("\n"),
            "text/csv",
          );
        }}
      >
        CSV
      </button>
    </span>
  );
}
