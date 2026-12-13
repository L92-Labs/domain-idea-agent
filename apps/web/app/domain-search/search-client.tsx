"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { ArrowRight, Sparkles } from "lucide-react";
import { TIER_1, TIER_2, TIER_3 } from "@domain-idea-agent/schemas";
import type { NameResult } from "@domain-idea-agent/schemas";
import { rewriteIdea, streamSuggestDomains, createShortlistShare, type SuggestStage } from "@/lib/api";
import {
  CURATED_TLDS,
  ENDINGS_OPTIONS,
  normalizeTld,
  useDomainStore,
  useShortlist,
  useShortlistStore,
} from "@/lib/store";
import { toShortlistEntry } from "@/lib/actions";
import { TurnstileWidget } from "../turnstile";
import { ModeControl } from "../mode-control";
import { CapTruthPreview } from "../cap-truth";
import { ShortlistBar } from "../shortlist-bar";
import { ResultsState } from "../results-state";
import { AccessDialog } from "../access-dialog";
import { LOCAL_API_DEVELOPMENT, TURNSTILE_SITE_KEY } from "@/lib/api-config";

const MAX_IDEA_LENGTH = 420;
// Matches the dev-only CLI override; deployed API enforcement stays unchanged.
const TURNSTILE_ENABLED = TURNSTILE_SITE_KEY.length > 0;

export function DomainSearchClient() {
  const {
    idea,
    setIdea,
    tlds,
    toggleTld,
    addTld,
    removeTld,
    count,
    setCount,
    language,
    setLanguage,
    searchMode,
    setSearchMode,
    endingsPerName,
    setEndingsPerName,
    instruction,
    setInstruction,
  } = useDomainStore();
  const shortlist = useShortlist();
  const [custom, setCustom] = useState("");
  const [customError, setCustomError] = useState("");
  const [showTlds, setShowTlds] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileResetSignal, setTurnstileResetSignal] = useState(0);
  // P2 — progressive pipeline state. `stage` mirrors the server pipeline so
  // the loading checklist is REAL (not timer-faked); `provisional` holds
  // checked/enriched rows as they stream in and is always replaced by the
  // schema-validated final results when the request settles.
  const [stage, setStage] = useState<SuggestStage | null>(null);
  const [provisional, setProvisional] = useState<NameResult[]>([]);
  // P5 — email-verification dialog (rate-limit upsell).
  const [accessOpen, setAccessOpen] = useState(false);
  const [accessTick, setAccessTick] = useState(0);
  // T5/Lighthouse — arm the Turnstile widget on USER INTENT, not on page
  // load. The challenge iframe pulls ~1MB from challenges.cloudflare.com,
  // which dominated mobile Lighthouse (TBT 530ms, LCP 2.7s). Arming on the
  // first idea-box focus (typing requires focus; submission requires 10+
  // chars) defers ALL of it off the critical path while the token is still
  // minted well before the user can submit.
  const [turnstileArmed, setTurnstileArmed] = useState(false);
  const resultsRef = useRef<HTMLDivElement>(null);
  // P4 — every full NameResult seen this session, keyed by name. Backs the
  // shortlist Share action: the share snapshot publishes the FULL rows of
  // saved names that are still known to this session (a persisted entry from
  // a previous visit whose full row was never re-fetched is skipped).
  const resultsCache = useRef(new Map<string, NameResult>());

  function effectiveIdeaFor(nextInstruction: string) {
    const base = idea.trim();
    return nextInstruction ? `${base} — ${nextInstruction}` : base;
  }

  const rewriteMutation = useMutation({
    mutationFn: (ideaText: string) => rewriteIdea(ideaText),
    onSuccess: (data) => {
      setIdea(data.idea);
      if (instruction) setInstruction("");
    },
  });

  const upsertProvisional = useCallback((rows: NameResult[]) => {
    for (const row of rows) resultsCache.current.set(row.name, row);
    setProvisional((current) => {
      const next = new Map(current.map((row) => [row.name, row]));
      for (const row of rows) next.set(row.name, row);
      return [...next.values()];
    });
  }, []);

  const mutation = useMutation({
    mutationFn: ({ ideaText, token }: { ideaText: string; token: string }) => {
      setStage("generating");
      setProvisional([]);
      return streamSuggestDomains(
        {
          idea: ideaText,
          tlds,
          count,
          searchMode,
          language,
          // M2.11 — thread the explicit depth (0 stays "Auto" and is dropped
          // inside streamSuggestDomains, preserving the legacy pool formula).
          endingsPerName,
          turnstileToken: token,
        },
        (event) => {
          if (event.type === "status") setStage(event.stage as SuggestStage);
          if (event.type === "rows") upsertProvisional(event.rows);
        },
      );
    },
    onSettled: () => {
      setTurnstileToken("");
      setTurnstileResetSignal((value) => value + 1);
      setStage(null);
    },
  });

  // When a fresh search returns, hydrate any shortlisted names that appear in
  // the new results so the shortlist reflects the latest score/best-domain.
  // We read live store state via getState() (not the hook) and depend on
  // `mutation.data` only, so this effect runs exactly once per new search and
  // does NOT loop when hydrateEntry updates the entries object.
  useEffect(() => {
    if (!mutation.data) return;
    for (const result of mutation.data.results) {
      resultsCache.current.set(result.name, result);
    }
    const { entries, hydrateEntry } = useShortlistStore.getState();
    for (const result of mutation.data.results) {
      if (entries[result.name]) {
        hydrateEntry(toShortlistEntry(result));
      }
    }
  }, [mutation.data]);

  // P4 — share the shortlist: publish the full rows of saved names as a
  // server snapshot and resolve the capability URL.
  const shareShortlist = useCallback(async (): Promise<string | null> => {
    const { entries } = useShortlistStore.getState();
    const names = Object.keys(entries);
    if (names.length === 0) return null;
    const results = names
      .map((name) => resultsCache.current.get(name))
      .filter((r): r is NameResult => Boolean(r));
    if (results.length === 0) return null;
    const bareIdea = idea.trim();
    const { id } = await createShortlistShare({
      idea: bareIdea || undefined,
      results,
    });
    return `${window.location.origin}/s/${id}`;
  }, [idea]);

  // The search takes a few seconds and the results land below the fold — bring
  // the loading area into view as soon as a search starts so the page visibly
  // reacts to the submit.
  useEffect(() => {
    if (!mutation.isPending) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    resultsRef.current?.scrollIntoView({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "start",
    });
  }, [mutation.isPending]);

  const trimmedIdea = idea.trim();
  const ideaIsTooShort = trimmedIdea.length > 0 && trimmedIdea.length < 10;
  const canSubmit =
    trimmedIdea.length >= 10 &&
    effectiveIdeaFor(instruction).length <= 500 &&
    tlds.length > 0 &&
    (!TURNSTILE_ENABLED || turnstileToken.length > 0) &&
    !mutation.isPending &&
    !rewriteMutation.isPending;

  const runSearch = useCallback(
    (ideaText: string) => {
      if (mutation.isPending) return;
      if (TURNSTILE_ENABLED && !turnstileToken) return;
      mutation.mutate({ ideaText, token: turnstileToken });
    },
    [mutation, TURNSTILE_ENABLED, turnstileToken],
  );

  function professionalizeIdea() {
    if (trimmedIdea.length < 10 || rewriteMutation.isPending || mutation.isPending) return;
    rewriteMutation.mutate(trimmedIdea);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (canSubmit) runSearch(effectiveIdeaFor(instruction));
  }

  function addCustom() {
    const raw = custom.trim().replace(/^\.+/, "").toLowerCase();
    const normalized = normalizeTld(custom);
    const isValid =
      normalized.length > 0 &&
      normalized === raw &&
      normalized.length <= 63 &&
      !normalized.startsWith("-") &&
      !normalized.endsWith("-");

    if (!isValid) {
      setCustomError("Use letters, numbers, or a hyphen between characters.");
      return;
    }

    addTld(normalized);
    setCustom("");
    setCustomError("");
  }

  const customTlds = tlds.filter(
    (t) => !CURATED_TLDS.includes(t as (typeof CURATED_TLDS)[number]),
  );

  function setGroup(group: readonly string[], on: boolean) {
    group.forEach((t) => {
      if (on && !tlds.includes(t)) addTld(t);
      if (!on && tlds.includes(t)) removeTld(t);
    });
  }

  function iterate(next: string) {
    if (TURNSTILE_ENABLED && !turnstileToken) return;
    setInstruction(next);
    runSearch(effectiveIdeaFor(next));
  }

  function retry() {
    if (TURNSTILE_ENABLED && !turnstileToken) return;
    setInstruction("");
    runSearch(effectiveIdeaFor(""));
  }

  // M2.5 — "find more clean names" follow-up: append the loop-provided
  // instruction to the idea and search again, in the same mode.
  function findMore() {
    const hint = mutation.data?.findMore?.instruction;
    if (!hint) return;
    if (TURNSTILE_ENABLED && !turnstileToken) return;
    // Replace the active instruction so the new hint wins.
    setInstruction(hint);
    runSearch(effectiveIdeaFor(hint));
  }

  // M2.10 — auto-retry uses the exact idea text we last submitted (preserves
  // any active instruction). The mutation's `variables` field captures the
  // last call's args; if missing for any reason, fall back to the current
  // effective idea.
  function autoRetry() {
    if (TURNSTILE_ENABLED && !turnstileToken) return;
    const lastIdea = mutation.variables?.ideaText ?? effectiveIdeaFor(instruction);
    if (!lastIdea) return;
    mutation.mutate({ ideaText: lastIdea, token: turnstileToken });
  }
  // Threads the chosen name into the next search as an instruction appended
  // to the current idea (e.g. "more like X, keep it short and ownable").
  function moreLikeThis(name: string) {
    if (TURNSTILE_ENABLED && !turnstileToken) return;
    const hint = `more like ${name}, short and ownable`;
    setInstruction(hint);
    runSearch(effectiveIdeaFor(hint));
  }

  return (
    <>
      <section className="search-workspace" id="search-workspace" aria-labelledby="workspace-title">
        <h2 id="workspace-title" className="sr-only">
          Domain search workspace
        </h2>
        <form className="search-panel" onSubmit={submit} noValidate>
          <div className="search-brief">
            <div className="panel-heading">
              <div>
                <p className="panel-kicker">Your naming brief</p>
                <h2>What are you building?</h2>
              </div>
              <span className="character-count tabular" aria-label={`${idea.length} of ${MAX_IDEA_LENGTH} characters`}>
                {idea.length}/{MAX_IDEA_LENGTH}
              </span>
            </div>

            <div className="field-block">
              <label className="field-label" htmlFor="idea">
                Describe the product and who it is for
              </label>
              <div className="idea-wrap">
                <textarea
                  id="idea"
                  className="idea"
                  value={idea}
                  onFocus={() => setTurnstileArmed(true)}
                  onChange={(event) => {
                    setIdea(event.target.value);
                    if (instruction) setInstruction("");
                  }}
                  placeholder="An AI note-taking app for doctors that turns voice into structured charts"
                  rows={5}
                  maxLength={MAX_IDEA_LENGTH}
                  aria-describedby="idea-help idea-error"
                  aria-invalid={ideaIsTooShort}
                />
                <button
                  className="spark-button"
                  type="button"
                  onClick={professionalizeIdea}
                  disabled={
                    trimmedIdea.length < 10 || rewriteMutation.isPending || mutation.isPending
                  }
                  aria-label="Rewrite as a professional naming brief"
                  title="Rewrite as a professional naming brief"
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>{rewriteMutation.isPending ? "Rewriting" : "Polish"}</span>
                </button>
              </div>
              <div className="field-meta">
                <p id="idea-help">Mention the audience, use case, and tone you want.</p>
                {rewriteMutation.isError && (
                  <p className="field-error" id="idea-error" role="alert">
                    {(rewriteMutation.error as Error)?.message ??
                      "Could not rewrite this brief."}
                  </p>
                )}
                {!rewriteMutation.isError && ideaIsTooShort && (
                  <p className="field-error" id="idea-error" role="alert">
                    Add a little more detail—at least 10 characters.
                  </p>
                )}
              </div>
            </div>
          </div>

          <div className="search-options">
            <div className="search-options-heading">
              <div>
                <p className="panel-kicker">Search settings</p>
                <h3>Shape the shortlist</h3>
              </div>
              <span className="tabular">{count} names · {tlds.length} endings</span>
            </div>

            <fieldset className="tld">
              <legend className="sr-only">Domain endings</legend>
              <div className="tld-head">
                <div>
                  <span className="field-label">Domain endings</span>
                  <span className="tld-count tabular">{tlds.length} selected</span>
                </div>
                <button
                  className="text-button"
                  type="button"
                  onClick={() => setShowTlds((value) => !value)}
                  aria-expanded={showTlds}
                  aria-controls="tld-options"
                >
                  {showTlds ? "Close editor" : "Edit selection"}
                </button>
              </div>

              <div id="tld-options">
                {showTlds ? (
                  <div className="tld-groups">
                    <TldGroup
                      title="Premium"
                      group={TIER_1}
                      tlds={tlds}
                      toggleTld={toggleTld}
                      setGroup={setGroup}
                    />
                    <TldGroup
                      title="Tech and startup"
                      group={TIER_2}
                      tlds={tlds}
                      toggleTld={toggleTld}
                      setGroup={setGroup}
                    />
                    <TldGroup
                      title="Niche"
                      group={TIER_3}
                      tlds={tlds}
                      toggleTld={toggleTld}
                      setGroup={setGroup}
                    />

                    <div className="tld-group">
                      <div className="tld-group-head">
                        <span className="tld-group-title">Custom ending</span>
                      </div>
                      <div className="chips">
                        {customTlds.map((tld) => (
                          <button
                            key={tld}
                            className="chip"
                            data-custom
                            data-on
                            type="button"
                            onClick={() => removeTld(tld)}
                            aria-label={`Remove .${tld}`}
                          >
                            .{tld}<span className="chip-remove" aria-hidden="true">×</span>
                          </button>
                        ))}
                        <div className="custom-tld-field">
                          <input
                            className="tld-input"
                            value={custom}
                            onChange={(event) => {
                              setCustom(event.target.value);
                              setCustomError("");
                            }}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                addCustom();
                              }
                            }}
                            placeholder="Add an ending"
                            aria-label="Custom domain ending"
                            aria-describedby="custom-tld-error"
                            aria-invalid={Boolean(customError)}
                          />
                          <button className="tld-add" type="button" onClick={addCustom}>
                            Add
                          </button>
                        </div>
                      </div>
                      {customError && (
                        <p className="field-error compact" id="custom-tld-error" role="alert">
                          {customError}
                        </p>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="tld-summary" aria-label="Selected domain endings">
                    {tlds.slice(0, 9).map((tld) => (
                      <span key={tld} className="chip-static">
                        .{tld}
                      </span>
                    ))}
                    {tlds.length > 9 && (
                      <span className="tld-more tabular">+{tlds.length - 9} more</span>
                    )}
                  </div>
                )}
              </div>
              {tlds.length === 0 && (
                <p className="field-error compact" role="alert">
                  Choose at least one domain ending.
                </p>
              )}
              {/* M2.8 — cap-truth preview, shown whenever a selection exists. */}
              <CapTruthPreview
                tlds={tlds}
                count={count}
                mode={searchMode}
                endingsPerName={endingsPerName}
              />
            </fieldset>

            {/* M2.11 — endings-per-name depth control (explore mode only).
                Professional mode mandates perName=1, so the control is
                disabled with an explanatory note when the user is in that
                mode. Auto keeps the legacy pool-based formula. */}
            <fieldset className="endings-field" aria-labelledby="endings-legend">
              <legend id="endings-legend" className="sr-only">
                Endings per name
              </legend>
              <div className="endings-head">
                <span className="field-label">Endings per name</span>
                <span className="tld-count tabular">
                  {endingsPerName === 0 ? "Auto" : endingsPerName}
                </span>
              </div>
              <div
                className="endings-options"
                role="radiogroup"
                aria-labelledby="endings-legend"
              >
                {ENDINGS_OPTIONS.map((opt) => {
                  const selected = endingsPerName === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className="endings-option"
                      data-selected={selected}
                      disabled={mutation.isPending}
                      onClick={() => setEndingsPerName(opt.value)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              <p className="endings-help" aria-live="polite">
                {endingsPerName === 0
                    ? "Auto spreads the 100-check budget across your selected endings."
                    : `${endingsPerName} endings × up to ${Math.floor(
                        100 / Math.min(endingsPerName, Math.max(tlds.length, 1)),
                      )} names — picked over your ${tlds.length} selected ending${
                        tlds.length === 1 ? "" : "s"
                      }.`}
              </p>
            </fieldset>

            {/* M2.1 — explicit Explore | Professional-ready mode control. */}
            <ModeControl
              value={searchMode}
              onChange={setSearchMode}
              disabled={mutation.isPending}
            />

            <div className="count-field">
              <div>
                <label className="field-label" htmlFor="name-count">
                  Shortlist size
                </label>
                <p id="count-help">A focused first pass works best.</p>
              </div>
              <div className="count-control">
                <input
                  id="name-count"
                  type="range"
                  min={6}
                  max={25}
                  value={count}
                  onChange={(event) => setCount(Number(event.target.value))}
                  aria-describedby="count-help"
                />
                <output className="count-output tabular" htmlFor="name-count">
                  {count}
                </output>
              </div>
            </div>

            {/* M2.9 — language refinement (nuqs-synced). The picker stays
                compact; the choice threads into the next search via the
                suggestDomains constraints (M2.7). */}
            <div className="language-field">
              <label className="field-label" htmlFor="language-select">
                Generation language
              </label>
              <select
                id="language-select"
                value={language}
                onChange={(event) => setLanguage(event.target.value)}
              >
                <option value="en">English</option>
                <option value="fr">French</option>
                <option value="es">Spanish</option>
                <option value="de">German</option>
                <option value="it">Italian</option>
                <option value="pt">Portuguese</option>
                <option value="ja">Japanese</option>
              </select>
            </div>
          </div>

          <div className="search-actions">
            {TURNSTILE_ENABLED && turnstileArmed && (
              <TurnstileWidget
                siteKey={TURNSTILE_SITE_KEY}
                resetSignal={turnstileResetSignal}
                onToken={setTurnstileToken}
              />
            )}

            <button className="submit" type="submit" disabled={!canSubmit}>
              <span>{mutation.isPending ? "Building your shortlist" : "Build my shortlist"}</span>
              <ArrowRight size={18} aria-hidden="true" />
            </button>
            <p className="submit-note">
              No account required. Availability is checked live. {LOCAL_API_DEVELOPMENT ? "Local development · security check skipped." : "Protected by Turnstile."}
            </p>
          </div>
          </form>
        </section>

        <div className="results-shell" id="results" aria-live="polite" ref={resultsRef}>
          <ResultsState
            isPending={mutation.isPending}
            data={mutation.data}
            error={mutation.error}
            count={count}
            turnstileReady={!TURNSTILE_ENABLED || turnstileToken.length > 0}
            idea={idea}
            stage={stage}
            provisional={provisional}
            onRetry={retry}
            onAutoRetry={autoRetry}
            iterationProps={{
              instruction,
              onShorter: () => iterate("make names shorter"),
              onBrandable: () =>
                iterate("make names more brandable, coined and memorable"),
              onRetry: retry,
              canSearch: (!TURNSTILE_ENABLED || Boolean(turnstileToken)) && !mutation.isPending,
            }}
            onFindMore={findMore}
            onMoreLikeThis={moreLikeThis}
            onOpenAccess={() => setAccessOpen(true)}
          />
        </div>

        {/* M2.9 — persistent shortlist + compare panel. Lives outside the
            results-shell aria-live region so saved names don't re-announce. */}
        <ShortlistBar
          entries={shortlist.entries}
          compareIds={shortlist.compareIds}
          onRemove={shortlist.remove}
          onClear={shortlist.clear}
          onToggleCompare={shortlist.toggleCompare}
          onClearCompare={shortlist.clearCompare}
          onShare={shareShortlist}
        />

        {/* P5 — email verification dialog (rate-limit upsell + header CTA). */}
        <AccessDialog
          open={accessOpen}
          onClose={() => setAccessOpen(false)}
          onVerified={() => setAccessTick((value) => value + 1)}
        />
        <span className="sr-only" data-access-tick={accessTick} aria-hidden="true" />
    </>
  );
}

function TldGroup({
  title,
  group,
  tlds,
  toggleTld,
  setGroup,
}: {
  title: string;
  group: readonly string[];
  tlds: string[];
  toggleTld: (t: string) => void;
  setGroup: (group: readonly string[], on: boolean) => void;
}) {
  const onCount = group.filter((t) => tlds.includes(t)).length;
  const allOn = onCount === group.length;

  return (
    <div className="tld-group">
      <div className="tld-group-head">
        <span className="tld-group-title">{title}</span>
        <span className="tld-group-count tabular">{onCount}/{group.length}</span>
        <button
          className="tld-mini"
          type="button"
          onClick={() => setGroup(group, !allOn)}
        >
          {allOn ? "Clear group" : "Select all"}
        </button>
      </div>
      <div className="chips">
        {group.map((tld) => {
          const isOn = tlds.includes(tld);
          return (
            <button
              key={tld}
              className="chip"
              data-on={isOn}
              type="button"
              onClick={() => toggleTld(tld)}
              aria-pressed={isOn}
            >
              .{tld}
            </button>
          );
        })}
      </div>
    </div>
  );
}
