"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bookmark, Copy, ExternalLink, GitCompare, Sparkles } from "lucide-react";
import type {
  Avail,
  Crowding,
  EnrichmentHistory,
  NameResult,
  NamespaceSource,
  TldOption,
  Verdict,
  WebFootprintAnalysis,
  WebSearch,
} from "@domain-idea-agent/schemas";
import { ALL_NAMESPACE_SOURCES, checkNamespace, deepcheckName } from "@/lib/api";
import {
  bestTldOption,
  copyText,
  formatNameForCopy,
  toShortlistEntry,
} from "@/lib/actions";
import { useShortlist } from "@/lib/store";

const NS_TITLE: Record<string, string> = {
  github: "GitHub username or organization",
  npm: "npm JavaScript package",
  pypi: "PyPI Python package",
  docker: "Docker Hub image",
  crates: "crates.io Rust package",
  huggingface: "Hugging Face organization",
  homebrew: "Homebrew formula",
  gitlab: "GitLab user",
  rubygems: "RubyGems package",
  nuget: "NuGet package",
  jsr: "JSR Deno scope",
  bluesky: "Bluesky handle",
};

const AVAIL_WORD: Record<Avail, string> = {
  available: "free—you can take it",
  taken: "already taken",
  unknown: "couldn’t check",
};

const AVAIL_MARK: Record<Avail, string> = {
  available: "✓",
  taken: "×",
  unknown: "?",
};

const CROWDING_BADGE: Record<
  Crowding,
  { label: string; className: string; title: string } | null
> = {
  low: {
    label: "uncrowded",
    className: "badge ok",
    title: "The bare name is free across the registries we checked.",
  },
  medium: {
    label: "some collisions",
    className: "badge warn",
    title: "One or two registries already use this name.",
  },
  high: {
    label: "crowded name",
    className: "badge warn",
    title: "Several registries or a known entity already use this name.",
  },
  unknown: null, // absence of signal — show nothing rather than false confidence
};

// M2.3 — advisory verdict badge vocabulary. Verdict is ADVISORY ONLY (binding):
// never changes the published base score. The badge surfaces the loop's
// deterministic classification so the user knows what the screening concluded
// without having to expand the research panel.
const VERDICT_BADGE: Record<
  Verdict,
  { label: string; className: string; title: string }
> = {
  "strong-candidate": {
    label: "strong candidate",
    className: "badge ok",
    title:
      "Every signal is green: a free best-fit domain, low crowding, no prior use, and a clear wider-web footprint.",
  },
  usable: {
    label: "usable",
    className: "badge",
    title:
      "Minor concerns (medium crowding, light overlap, or low advisory signals) that a human should review.",
  },
  "needs-caution": {
    label: "needs caution",
    className: "badge warn",
    title:
      "At least one material concern (high crowding, moderate+ web overlap, prior use, high advisory signals, or likely cross-language collision).",
  },
};

function hasFreeDomain(result: NameResult): boolean {
  return result.tlds.some((t) => t.available === true);
}

/**
 * Phase 2 — count-up score readout. Animates 0 → value over ~600ms with an
 * easeOutCubic curve via requestAnimationFrame; reduced-motion users (and any
 * non-positive value) get the final number immediately. Purely decorative —
 * the announced value comes from the parent `.score` element's aria-label/
 * title, so the count never changes what assistive tech reads. Initial state
 * is the final value so SSR + first paint are correct (no 0 flash), then the
 * client effect resets to 0 and counts up; the card's fade-in masks the reset.
 */
function ScoreValue({ value }: { value: number }) {
  const [display, setDisplay] = useState(value);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || value <= 0) {
      setDisplay(value);
      return;
    }
    setDisplay(0);
    let raf = 0;
    const start = performance.now();
    const duration = 600;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplay(Math.round(eased * value));
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);

  return <strong className="tabular">{display}</strong>;
}

export function Results({
  results,
  webRejected = [],
  idea,
  onMoreLikeThis,
}: {
  results: NameResult[];
  webRejected?: NameResult[];
  /** Bare search idea — threaded into the /brand deep link as ?idea=. */
  idea?: string;
  /** M2.9 — per-result "more like this" affordance (rewrite/instruction path). */
  onMoreLikeThis?: (result: NameResult) => void;
}) {
  const ready = results.filter(hasFreeDomain);
  const blocked = results.filter((result) => !hasFreeDomain(result));
  const endingsChecked = results[0]?.tlds.length ?? webRejected[0]?.tlds.length ?? 0;

  if (results.length === 0 && webRejected.length === 0) {
    return (
      <section className="empty-state" aria-labelledby="empty-title">
        <span className="empty-index tabular" aria-hidden="true">00</span>
        <div>
          <p className="panel-kicker">No shortlist yet</p>
          <h2 id="empty-title">This brief needs another angle.</h2>
          <p>Try a more specific audience, a different tone, or a broader set of endings.</p>
          <a href="#search-workspace">Revise the brief</a>
        </div>
      </section>
    );
  }

  return (
    <section className="results" aria-labelledby="results-title">
      <header className="results-heading">
        <div>
          <p className="panel-kicker">Ranked shortlist</p>
          <h2 id="results-title">
            {ready.length > 0
              ? `${ready.length} ${ready.length === 1 ? "name" : "names"} with a free domain`
              : webRejected.length > 0
                ? "No names passed the full review"
                : "Availability report"}
          </h2>
          <p>
            One row per name, best endings first. Scores show how strong each name
            is; crowded names—already used across registries—rank lower so you see
            ownable names first.
          </p>
        </div>
        <dl className="result-stats" aria-label="Result totals">
          <div>
            <dt>Names</dt>
            <dd className="tabular">{results.length}</dd>
          </div>
          <div>
            <dt>With free domain</dt>
            <dd className="tabular">{ready.length}</dd>
          </div>
          <div>
            <dt>Endings checked</dt>
            <dd className="tabular">{endingsChecked}</dd>
          </div>
        </dl>
      </header>

      <Legend />

      {ready.length > 0 && (
        <div className="result-group">
          <h3 className="section-h">
            Ready to register <span className="n tabular">{ready.length}</span>
          </h3>
          <ol className="list">
            {ready.map((result, index) => (
              <Item
                key={result.name}
                result={result}
                rank={index + 1}
                idea={idea}
                onMoreLikeThis={onMoreLikeThis}
              />
            ))}
          </ol>
        </div>
      )}

      {blocked.length > 0 && (
        <div className="result-group secondary-results">
          <h3 className="section-h">
            No free ending found <span className="n tabular">{blocked.length}</span>
          </h3>
          <ol className="list">
            {blocked.map((result, index) => (
              <Item
                key={result.name}
                result={result}
                rank={index + 1}
                blocked
                idea={idea}
                onMoreLikeThis={onMoreLikeThis}
              />
            ))}
          </ol>
        </div>
      )}

      {webRejected.length > 0 && <WebRejectedGroup results={webRejected} />}
    </section>
  );
}

function WebRejectedGroup({ results }: { results: NameResult[] }) {
  return (
    <details className="rejected-review">
      <summary>
        <span>
          Excluded after web review
          <b className="rejected-count tabular">{results.length}</b>
        </span>
        <small>
          Explore names with direct or established web overlap. They are not recommended.
        </small>
      </summary>
      <ol className="list rejected-list">
        {results.map((result, index) => (
          <WebRejectedItem key={result.name} result={result} rank={index + 1} />
        ))}
      </ol>
    </details>
  );
}

function WebRejectedItem({ result, rank }: { result: NameResult; rank: number }) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = `rejected-details-${result.name.replace(/[^a-z0-9]/gi, "-")}`;
  const analysis = result.web?.analysis;

  return (
    <li className="item rejected-item">
      <span className="result-rank tabular" aria-hidden="true">
        {String(rank).padStart(2, "0")}
      </span>
      <div className="item-main">
        <h4 className="dom">{result.name}</h4>
        <TldRow name={result.name} tlds={result.tlds} />
        <div className="badges">
          <span className="badge warn">web overlap</span>
          {analysis && (
            <span className="reject-matches tabular">
              {analysis.exactMatchCount} direct {analysis.exactMatchCount === 1 ? "match" : "matches"}
            </span>
          )}
        </div>
        {analysis?.summary && <p className="reject-reason">{analysis.summary}</p>}
        {expanded && result.web && (
          <div id={detailsId} className="rejected-evidence">
            <WebFootprint name={result.name} web={result.web} />
          </div>
        )}
      </div>
      <div className="item-side">
        <div className="score" aria-label={`Original name score ${result.score} out of 100`}>
          <ScoreValue value={result.score} />
          <span>score</span>
        </div>
        <div className="side-actions">
          <button
            className="expand"
            type="button"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
            aria-controls={detailsId}
          >
            {expanded ? "Hide evidence" : "View evidence"}
          </button>
        </div>
      </div>
    </li>
  );
}

function Legend() {
  return (
    <details className="legend">
      <summary>How to read the signals</summary>
      <div className="legend-content">
        <div className="legend-row">
          <span className="tld-pill demo tld-free">.com</span>
          <span>Domain is free</span>
          <span className="tld-pill demo tld-taken">.com</span>
          <span>Already registered</span>
          <span className="tld-pill demo tld-unknown">.com</span>
          <span>Couldn’t check</span>
          <span className="tld-pill demo tld-free" data-fit>.ai</span>
          <span>Dot = ending fits your idea</span>
        </div>
        <div className="legend-row">
          <b className="badge ok">uncrowded</b>
          <span>Name is free across code registries</span>
          <b className="badge warn">crowded name</b>
          <span>Registries or a known entity already use it—ranked lower</span>
        </div>
        <div className="legend-row">
          <b className="badge ok">clean slate</b>
          <span>No prior site or history on the best domain</span>
          <b className="badge warn">prior use</b>
          <span>The domain had a site before</span>
        </div>
      </div>
    </details>
  );
}

function Item({
  result,
  rank,
  blocked = false,
  idea,
  onMoreLikeThis,
}: {
  result: NameResult;
  rank: number;
  blocked?: boolean;
  idea?: string;
  onMoreLikeThis?: (result: NameResult) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const breakdown = result.scoreBreakdown;
  const detailsId = `details-${result.name.replace(/[^a-z0-9]/gi, "-")}`;
  const scoreTitle = `Score ${result.score} out of 100: brandability ${breakdown.brandability}, length ${breakdown.length}, pronounceability ${breakdown.pronounceability}, cleanliness ${breakdown.clean}, trademark ${breakdown.tm}`;
  const bestDomain = result.tlds[0]?.domain ?? result.name;

  return (
    <li
      className={`item result-item${blocked ? " taken" : ""}`}
      style={{ ["--result-index" as string]: rank - 1 }}
    >
      <span className="result-rank tabular" aria-hidden="true">
        {String(rank).padStart(2, "0")}
      </span>
      <div className="item-main">
        <div className="name-heading">
          <h4 className="dom">{result.name}</h4>
          {!blocked && (
            <span className="best-domain" title={`Recommended domain: ${bestDomain}`}>
              {bestDomain}
            </span>
          )}
        </div>
        {result.rationale && (
          <p className="name-rationale">
            <span className="name-rationale-label">Why it fits</span>
            {result.rationale}
          </p>
        )}
        <TldRow name={result.name} tlds={result.tlds} />
        <Badges result={result} bestDomain={bestDomain} />
        <SurvivalEvidence result={result} />
        <ResultActions
          result={result}
          idea={idea}
          onMoreLikeThis={onMoreLikeThis}
        />
        {expanded && (
          <div id={detailsId}>
            <Detail
              name={result.name}
              history={result.enrichment?.history ?? null}
              precomputedWeb={result.web}
            />
          </div>
        )}
      </div>
      <div className="item-side">
        <div className="score" title={scoreTitle} aria-label={scoreTitle}>
          <ScoreValue value={result.score} />
          <span>score</span>
        </div>
        <div className="side-actions">
          <button
            className="expand"
            type="button"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
            aria-controls={detailsId}
          >
            {expanded ? "Hide research" : "Research name"}
          </button>
        </div>
      </div>
    </li>
  );
}

/**
 * M2.9 — per-result actions. Copy (name+domain to clipboard), Save
 * (shortlist via persisted store), Compare (toggle compare set), More like
 * this (request similar via the rewrite/instruction path).
 *
 * The actions are pure UI orchestration; nothing here talks to the API
 * directly except through the callbacks the parent wires. The handoff for a
 * free best-fit domain is also surfaced here as the explicit "Open in
 * Cloudflare" action so the clipboard-then-navigate sequence is one tap.
 */
function ResultActions({
  result,
  idea,
  onMoreLikeThis,
}: {
  result: NameResult;
  idea?: string;
  onMoreLikeThis?: (result: NameResult) => void;
}) {
  const shortlist = useShortlist();
  const [copied, setCopied] = useState(false);
  const saved = Boolean(shortlist.entries[result.name]);
  const compareOn = shortlist.compareIds.includes(result.name);

  async function onCopy() {
    const ok = await copyText(formatNameForCopy(result));
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  }

  // Brand deep link: always include the name; append the bare search idea when
  // available so the brand panel can tailor the kit to the same brief. Thread
  // the best FREE ending too so the studio knows which TLD the user actually
  // picked (it surfaces "Branding <name>.<tld>" and biases the live
  // availability strip to include that ending). We only carry a TLD when the
  // best option is verifiably free — blocked rows (no free ending) send no
  // `tld` so the studio doesn't pin itself to an unavailable domain.
  const trimmedIdea = idea?.trim();
  const best = bestTldOption(result);
  const carriedTld = best?.available === true ? best.tld : undefined;
  const brandParams = new URLSearchParams();
  brandParams.set("name", result.name);
  if (trimmedIdea) brandParams.set("idea", trimmedIdea);
  if (carriedTld) brandParams.set("tld", carriedTld);
  const brandHref = `/brand-studio?${brandParams.toString()}`;

  return (
    <div className="result-actions" role="group" aria-label={`Actions for ${result.name}`}>
      <button className="ra-button" type="button" onClick={onCopy}>
        <Copy size={14} aria-hidden="true" />
        {copied ? "Copied" : "Copy"}
      </button>
      <button
        className="ra-button"
        type="button"
        aria-pressed={saved}
        data-on={saved}
        onClick={() =>
          saved
            ? shortlist.remove(result.name)
            : shortlist.add(toShortlistEntry(result))
        }
      >
        <Bookmark size={14} aria-hidden="true" />
        {saved ? "Saved" : "Save"}
      </button>
      <button
        className="ra-button"
        type="button"
        aria-pressed={compareOn}
        data-on={compareOn}
        onClick={() => shortlist.toggleCompare(result.name)}
        title={
          !compareOn && shortlist.compareIds.length >= 4
            ? "Compare is full (4 max)"
            : undefined
        }
      >
        <GitCompare size={14} aria-hidden="true" />
        Compare
      </button>
      {onMoreLikeThis && (
        <button
          className="ra-button"
          type="button"
          onClick={() => onMoreLikeThis(result)}
        >
          More like this
        </button>
      )}
      <a
        className="ra-button"
        href={brandHref}
        title={`Generate a logo and a tailored brand kit for ${result.name}`}
      >
        <Sparkles size={14} aria-hidden="true" />
        Brand
      </a>
    </div>
  );
}

/**
 * M2.5 — "why this name survived" rendering. The API surfaces a short,
 * free-signal-only evidence list (free best-fit TLD, low crowding, clean
 * history, clear wider-web footprint, etc.) plus the deterministic verdict
 * and its reasons. Both are advisory — never part of the base score.
 */
function SurvivalEvidence({ result }: { result: NameResult }) {
  const evidence = result.survivalEvidence ?? [];
  const verdict = result.verdict ? VERDICT_BADGE[result.verdict] : null;
  const reasons = result.verdictReasons ?? [];
  if (evidence.length === 0 && !verdict && reasons.length === 0) return null;

  return (
    <details className="survival-evidence">
      <summary>
        {verdict ? (
          <span className={verdict.className} title={verdict.title}>
            {verdict.label}
          </span>
        ) : (
          <span className="badge">advisory</span>
        )}
        <span className="survival-evidence-summary">
          {evidence.length > 0
            ? `Why this name survived · ${evidence.length} signal${evidence.length === 1 ? "" : "s"}`
            : "Advisory review"}
        </span>
      </summary>
      <div className="survival-evidence-body">
        {evidence.length > 0 && (
          <>
            <p className="survival-evidence-heading">Why this name survived the screen</p>
            <ul className="survival-evidence-list">
              {evidence.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          </>
        )}
        {reasons.length > 0 && (
          <>
            <p className="survival-evidence-heading">Reasons behind the verdict</p>
            <ul className="survival-evidence-list">
              {reasons.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          </>
        )}
        <p className="survival-evidence-note">
          Advisory only — never changes the base score. Not a trademark or legal check.
        </p>
      </div>
    </details>
  );
}

/** Friendly explanation for an unverifiable TLD, from the hybrid provider's reason. */
function unknownMessage(option: TldOption): string {
  switch (option.availabilityReason) {
    case "no_rdap_server":
      return `we can’t automatically check .${option.tld} yet`;
    case "extension_not_supported_via_api":
      return `Cloudflare Registrar cannot check .${option.tld} through its API yet`;
    case "extension_not_supported":
      return `Cloudflare Registrar does not support .${option.tld}`;
    case "domain_premium":
      return "premium domain; automated verification is unavailable";
    case "rdap_inconclusive":
    case "registrar_inconclusive":
    case "whois_inconclusive":
      return "the live check didn’t return a clear answer";
    default:
      return "availability couldn’t be verified";
  }
}

function TldRow({ name, tlds }: { name: string; tlds: TldOption[] }) {
  return (
    <ul className="tld-row" aria-label={`Domain endings for ${name}`}>
      {tlds.map((option) => {
        const state =
          option.available === true
            ? "free"
            : option.available === false
              ? "taken"
              : "unknown";
        const checkedVia = option.availabilitySource
          ? ` (checked via ${option.availabilitySource.toUpperCase()})`
          : "";
        // M2.11 — when the domain is FREE but the provider returned no
        // registerUrl, the M1.8 catalog has classified this TLD as not
        // purchasable through Cloudflare Registrar (.ai/.io/.gg/…). We render
        // the free pill with an honest external-registrar note instead of a
        // dead purchase link. The pill stays interactive-looking (it links to
        // an info popover via title) but is NOT an <a> to a Cloudflare URL.
        const externalRegistrar =
          option.available === true && !option.registerUrl;
        const status = externalRegistrar
          ? `${option.domain} is free, but .${option.tld} can't be purchased through Cloudflare Registrar — availability is confirmed; purchase via an external registrar${checkedVia}`
          : option.available === true
            ? `${option.domain} is free${option.priceUsd ? ` — about $${option.priceUsd}/yr` : ""}${checkedVia}`
            : option.available === false
              ? `${option.domain} is already registered${checkedVia}`
              : `${option.domain}: ${unknownMessage(option)}`;
        const meaning = option.meaning
          ? ` · .${option.tld}: ${option.meaning}${option.ideaFit ? " — a natural fit for your idea" : ""}`
          : "";
        // P3 — drop-date intel: a taken ending with an RDAP-reported expiry
        // tells the user whether a drop is plausible ("expires 2026-11-02")
        // or the name is locked in for years.
        const expiry = option.available === false && option.expiresAt
          ? ` — registry expiry ${option.expiresAt.slice(0, 10)}`
          : "";
        const title = `${status}${expiry}${meaning}`;
        const fit = option.ideaFit ? { "data-fit": true } : {};
        return (
          <li key={option.tld}>
            <span
              className={`tld-pill tld-${state}${externalRegistrar ? " tld-external" : ""}`}
              title={title}
              {...fit}
            >
              .{option.tld}
              {externalRegistrar && (
                <span className="tld-external-mark" aria-hidden="true">⊛</span>
              )}
              {state === "taken" && option.expiresAt && (
                <span className="tld-expiry" aria-hidden="true">
                  {option.expiresAt.slice(0, 4) === String(new Date().getFullYear())
                    ? " · exp. this year"
                    : ` · exp. ${option.expiresAt.slice(0, 4)}`}
                </span>
              )}
            </span>
            {/* R1 — the decision moment: free ending → one-tap "register at"
                links (public registrar search pages, no account/affiliate).
                Lives OUTSIDE the pill so the pill keeps its status semantics. */}
            {state === "free" && (option.registerLinks?.length ?? 0) > 0 && (
              <span className="tld-register">
                {option.registerLinks!.map((link) => (
                  <a
                    key={link.registrar}
                    href={link.url}
                    target="_blank"
                    rel="noreferrer"
                    className="tld-register-link"
                    title={`Search ${option.domain} at ${link.registrar} (opens in a new tab)`}
                  >
                    {link.registrar}
                    <ExternalLink size={9} aria-hidden="true" style={{ verticalAlign: "-1px" }} />
                    <span className="sr-only">to register {option.domain}</span>
                  </a>
                ))}
              </span>
            )}
            {externalRegistrar && (
              <span className="sr-only">
                .{option.tld} availability confirmed; purchase via external registrar.
              </span>
            )}
            {option.ideaFit && !externalRegistrar && (
              <span className="sr-only">.{option.tld} fits this idea</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Badges({ result, bestDomain }: { result: NameResult; bestDomain: string }) {
  const crowding = CROWDING_BADGE[result.crowding];
  const enrichment = result.enrichment ?? null;
  const waybackUrl = `https://web.archive.org/web/*/${bestDomain}`;
  const liability = enrichment?.liability;

  if (!crowding && !enrichment) return null;

  return (
    <div className="badges">
      {crowding && (
        <span className={crowding.className} title={crowding.title}>
          {crowding.label}
        </span>
      )}
      {liability === "clean" && (
        <span
          className="badge ok"
          title={`No Wayback snapshots, TLS certificates, or DNS records found for ${bestDomain}.`}
        >
          clean slate
        </span>
      )}
      {liability === "prior_use" && (
        <a
          className="badge warn"
          href={waybackUrl}
          target="_blank"
          rel="noreferrer"
          title={`${bestDomain} had a website or TLS certificate before.`}
        >
          prior use{" "}
          <ExternalLink size={10} aria-hidden="true" style={{ verticalAlign: "-1px" }} />
        </a>
      )}
      {enrichment && <NsSummary namespaces={enrichment.namespaces} />}
    </div>
  );
}

function NsSummary({
  namespaces,
}: {
  namespaces: Partial<Record<NamespaceSource, Avail>>;
}) {
  const sources = (Object.keys(namespaces) as NamespaceSource[]).filter(
    (source) => namespaces[source] && namespaces[source] !== "unknown",
  );
  if (sources.length === 0) return null;

  return (
    <span className="ns" aria-label="Registry name availability">
      <span className="ns-label">Name on</span>
      {sources.map((source) => {
        const availability = namespaces[source]!;
        return (
          <span
            key={source}
            className={`nsdot ns-${availability}`}
            title={`${NS_TITLE[source] ?? source}: ${AVAIL_WORD[availability]}`}
            aria-label={`${source} ${availability}`}
          >
            {source}
          </span>
        );
      })}
    </span>
  );
}

function Detail({
  name,
  history,
  precomputedWeb,
}: {
  name: string;
  history: EnrichmentHistory | null;
  precomputedWeb?: WebSearch;
}) {
  const namespace = useQuery({
    queryKey: ["namespace", name],
    queryFn: () => checkNamespace(name, ALL_NAMESPACE_SOURCES),
    staleTime: 60 * 60 * 1000,
  });
  const web = useQuery({
    queryKey: ["deepcheck", name],
    queryFn: () => deepcheckName(name),
    initialData: precomputedWeb ? { name, web: precomputedWeb } : undefined,
    staleTime: 60 * 60 * 1000,
  });

  return (
    <div className="detail">
      <section>
        <div className="detail-title-row">
          <h5 className="detail-title">Web footprint</h5>
          <span>Decision signal · score unchanged</span>
        </div>
        {web.isPending && (
          <>
            <p className="sr-only" role="status">Searching and reviewing web results…</p>
            <WebFootprintSkeleton />
          </>
        )}
        {web.isError && <p className="detail-loading error-copy">Web search is unavailable.</p>}
        {web.data?.web === null && (
          <p className="detail-loading">We couldn’t check the wider web right now.</p>
        )}
        {web.data?.web && <WebFootprint name={name} web={web.data.web} />}
      </section>

      <section className="detail-section">
        <h5 className="detail-title">Is “{name}” free on other services?</h5>
        <div className="ns-status-key" aria-label="Service-name status legend">
          <span className="ns-key-available"><b aria-hidden="true">✓</b> free</span>
          <span className="ns-key-taken"><b aria-hidden="true">×</b> taken</span>
          <span className="ns-key-unknown"><b aria-hidden="true">?</b> couldn’t check</span>
        </div>
        {namespace.isPending && <p className="detail-loading">Checking popular services…</p>}
        {namespace.isError && (
          <p className="detail-loading error-copy">These name checks are unavailable right now.</p>
        )}
        {namespace.data && (
          <div className="ns-grid">
            {(Object.keys(namespace.data.namespaces) as NamespaceSource[]).map((source) => {
              const availability = namespace.data.namespaces[source];
              return availability ? (
                <span
                  key={source}
                  className={`nsdot ns-${availability}`}
                  title={`${NS_TITLE[source] ?? source}: ${AVAIL_WORD[availability]}`}
                  aria-label={`${NS_TITLE[source] ?? source}: ${AVAIL_WORD[availability]}`}
                >
                  <span className="ns-status-mark" aria-hidden="true">
                    {AVAIL_MARK[availability]}
                  </span>
                  {source}
                </span>
              ) : null;
            })}
          </div>
        )}
      </section>

      {history && (
        <p className="detail-history" title="Domain history from Wayback, certificate transparency, and DNS">
          History: {history.hadWaybackSnapshots || history.hadTlsCert
            ? `prior use${history.firstSeenYear ? `, first seen ${history.firstSeenYear}` : ""}`
            : history.resolvesNow || history.hasMx
              ? "resolves or has mail—unusual for an available domain"
              : "no prior site found"}
        </p>
      )}
    </div>
  );
}

const FOOTPRINT_COPY: Record<
  WebFootprintAnalysis["level"],
  { label: string; summary: (count: number) => string }
> = {
  clear: {
    label: "Clear at a glance",
    summary: () => "No established web results appeared for this name.",
  },
  light: {
    label: "Light footprint",
    summary: (count) =>
      `We found ${count} ${count === 1 ? "result" : "results"}, but none looks like a direct use of this name.`,
  },
  moderate: {
    label: "Some overlap",
    summary: () => "One result appears to use this name directly. Review it before deciding.",
  },
  strong: {
    label: "Crowded name",
    summary: () => "Several results appear to use this name directly. Standing out may be harder.",
  },
};

function resultHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "Website";
  }
}

function fallbackFootprintAnalysis(web: WebSearch): WebFootprintAnalysis {
  const exactMatchCount = web.results.filter((result) => result.nameMatch === true).length;
  const distinctHostCount = new Set(
    web.results.map((result) => result.host ?? resultHost(result.url)),
  ).size;
  const level: WebFootprintAnalysis["level"] =
    web.results.length === 0
      ? "clear"
      : exactMatchCount === 0
        ? "light"
        : exactMatchCount === 1
          ? "moderate"
          : "strong";

  return { level, exactMatchCount, distinctHostCount };
}

function WebFootprint({ name, web }: { name: string; web: WebSearch }) {
  const analysis = web.analysis ?? fallbackFootprintAnalysis(web);
  const copy = FOOTPRINT_COPY[analysis.level];

  return (
    <div className="web-footprint" data-level={analysis.level}>
      <div className="footprint-summary">
        <div className="footprint-verdict">
          <span className="footprint-mark" aria-hidden="true" />
          <div>
            <span>
              Web overlap for “{name}” · {analysis.source === "ai" ? "AI reviewed" : "automated check"}
            </span>
            <strong>{copy.label}</strong>
          </div>
        </div>
        <p>{analysis.summary ?? copy.summary(web.resultCount)}</p>
        {analysis.findings && analysis.findings.length > 0 && (
          <ul className="footprint-findings">
            {analysis.findings.map((finding) => (
              <li key={finding}>{finding}</li>
            ))}
          </ul>
        )}
      </div>

      <dl className="footprint-metrics">
        <div>
          <dt>Results reviewed</dt>
          <dd className="tabular">{web.resultCount}</dd>
        </div>
        <div>
          <dt>Direct name matches</dt>
          <dd className="tabular">{analysis.exactMatchCount}</dd>
        </div>
        <div>
          <dt>Different sites</dt>
          <dd className="tabular">{analysis.distinctHostCount}</dd>
        </div>
      </dl>

      {web.results.length > 0 && (
        <ol className="web-results">
          {web.results.slice(0, 4).map((result, index) => (
            <li key={result.url}>
              <span className="web-result-index tabular" aria-hidden="true">
                {String(index + 1).padStart(2, "0")}
              </span>
              <div className="web-result-copy">
                <div className="web-result-meta">
                  <span>{result.host ?? resultHost(result.url)}</span>
                  {(result.relevance === "direct" || (!result.relevance && result.nameMatch)) && (
                    <b>Direct name match</b>
                  )}
                  {result.relevance === "related" && <b data-related>Related result</b>}
                </div>
                <a href={result.url} target="_blank" rel="noreferrer">
                  {result.title}
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
                {result.description && (
                  <p className="web-desc">{result.description.slice(0, 180)}</p>
                )}
                {result.relevanceReason && (
                  <p className="web-result-reason">
                    <strong>Why it matters:</strong> {result.relevanceReason}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}

      <p className="footprint-caveat">
        A web footprint is a clue, not a trademark check. New or local businesses may not appear.
      </p>
    </div>
  );
}

function WebFootprintSkeleton() {
  return (
    <div className="web-footprint-skeleton" aria-hidden="true">
      <span />
      <span />
      <span />
    </div>
  );
}
