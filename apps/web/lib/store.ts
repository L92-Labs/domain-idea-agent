"use client";

import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import {
  parseAsString,
  parseAsInteger,
  parseAsStringEnum,
  parseAsArrayOf,
  useQueryState,
} from "nuqs";
import { CURATED_TLDS } from "@domain-idea-agent/schemas";
import type { SearchMode } from "@domain-idea-agent/schemas";

export { CURATED_TLDS };

export function normalizeTld(input: string): string {
  return input.trim().toLowerCase().replace(/^\.+/, "").replace(/[^a-z0-9-]/g, "");
}

// Transient UI-only state (M2.7) — NOT URL-synced. Persists across in-session
// URL changes but is intentionally neither shareable nor back-button driven.
// `instruction` is the ephemeral "shorter names / more brandable" hint that
// gets appended to `idea` on the next search.
interface UiState {
  instruction: string;
  setInstruction: (value: string) => void;
}

const useUiStore = create<UiState>((set) => ({
  instruction: "",
  setInstruction: (instruction) => set({ instruction }),
}));

// Canonical defaults. Each is also the nuqs `.withDefault(...)`, so a missing
// query param re-derives the default rather than reading as empty. Setters
// below null-out the param when the value equals its default, keeping shareable
// URLs short (e.g. `?idea=...&tlds=com,ai&count=15&mode=professional`) and only
// surfacing params a user actually changed.
const TLDS_DEFAULT = [...CURATED_TLDS];
const COUNT_DEFAULT = 10;
const LANGUAGE_DEFAULT = "en";
const MODE_DEFAULT: SearchMode = "explore";
const SEARCH_MODES: SearchMode[] = ["explore", "professional"];
// M2.11 — explore-mode "endings per name" depth control. `0` is the sentinel
// for "Auto" (the server's legacy pool-based formula, back-compat). The
// discrete non-zero options are surfaced in the UI; any other positive int in
// [1,12] is accepted by the API contract but the selector offers these four.
const ENDINGS_DEFAULT = 0;
export const ENDINGS_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: "Auto" },
  { value: 3, label: "3" },
  { value: 5, label: "5" },
  { value: 8, label: "8" },
  { value: 12, label: "12" },
];

/**
 * A shortlist entry (M2.9). We persist a small projection of each saved
 * NameResult rather than the full row — enough to render the shortlist view
 * and the compare panel without re-fetching, while staying tiny in localStorage.
 * Best-domain is the first TLD option (ranked best-first by the API).
 */
export interface ShortlistEntry {
  name: string;
  score: number;
  bestDomain: string;
  bestTld: string;
  bestAvailable: boolean | null;
  verdict?: string;
  crowding?: string;
  savedAt: number;
}

/** Languages offered for the "refine in another language" action (M2.9). */
export const REFINE_LANGUAGES: ReadonlyArray<{ code: string; label: string }> = [
  { code: "en", label: "English" },
  { code: "fr", label: "French" },
  { code: "es", label: "Spanish" },
  { code: "de", label: "German" },
  { code: "it", label: "Italian" },
  { code: "pt", label: "Portuguese" },
  { code: "ja", label: "Japanese" },
];

interface ShortlistState {
  /** Keyed by name; preserves insertion order via Object.keys. */
  entries: Record<string, ShortlistEntry>;
  /** Names currently selected for the compare panel (M2.9). Session-only. */
  compareIds: string[];
  add: (entry: ShortlistEntry) => void;
  remove: (name: string) => void;
  clear: () => void;
  toggleCompare: (name: string) => void;
  clearCompare: () => void;
  hydrateEntry: (entry: ShortlistEntry) => void;
}

/**
 * Persisted shortlist + compare selection (M2.9). Persisted to localStorage so
 * a user's saved names survive reloads / shared URLs. The compare set is also
 * persisted so a user comparing two names from one search still sees them after
 * a refresh; `clearCompare` resets it.
 *
 * `skipHydration` is NOT used: nuqs owns URL state, this store owns localStorage
 * state, and Next.js renders this whole tree client-side ("use client") so the
 * OpenNext Worker build does not need the persisted values during SSR.
 */
const useShortlistStore = create<ShortlistState>()(
  persist(
    (set) => ({
      entries: {},
      compareIds: [],
      add: (entry) =>
        set((state) => ({
          entries: { ...state.entries, [entry.name]: entry },
        })),
      remove: (name) =>
        set((state) => {
          const next = { ...state.entries };
          delete next[name];
          return {
            entries: next,
            compareIds: state.compareIds.filter((n) => n !== name),
          };
        }),
      clear: () => set({ entries: {}, compareIds: [] }),
      toggleCompare: (name) =>
        set((state) => {
          const has = state.compareIds.includes(name);
          // Compare is capped at 4 — beyond that the diff panel is unreadable.
          if (!has && state.compareIds.length >= 4) return state;
          return {
            compareIds: has
              ? state.compareIds.filter((n) => n !== name)
              : [...state.compareIds, name],
          };
        }),
      clearCompare: () => set({ compareIds: [] }),
      // Replace an existing entry in-place (used when a re-search updates the
      // best-domain for an already-saved name). No-op if the name isn't saved.
      hydrateEntry: (entry) =>
        set((state) =>
          state.entries[entry.name]
            ? { entries: { ...state.entries, [entry.name]: entry } }
            : state,
        ),
    }),
    {
      name: "domainagent-shortlist-v1",
      // localStorage is the only sensible target for a 100%-Cloudflare static
      // deployment (no D1 from the web worker; that's the API worker's store).
      storage: createJSONStorage(() => localStorage),
      // Only persist the data, not the actions.
      partialize: (state) => ({ entries: state.entries, compareIds: state.compareIds }),
    },
  ),
);

/**
 * Hook for the persisted shortlist + compare selection. Re-exported here so the
 * page and results can import everything from one module (`@/lib/store`).
 */
export function useShortlist() {
  return useShortlistStore();
}

// Exposed for non-react call sites that need the live store snapshot (e.g. an
// effect that subscribes to a single field and re-runs only when THAT field
// changes, avoiding a render-loop on unrelated mutations).
export { useShortlistStore };

/**
 * Domain search state (M2.7).
 *
 * URL-synced via nuqs (shareable, back-button works):
 *   idea, tlds (array), count, language, searchMode
 *
 * Transient via zustand:
 *   instruction (iteration hint appended to `idea` on the next search)
 *
 * Persisted via zustand+persist (localStorage, M2.9):
 *   shortlist entries + compare selection
 *
 * `searchMode` replaces the legacy `ownableOnly` boolean in the store; the
 * wire-level mapping (searchMode === "professional" <=> ownableOnly) happens
 * in `suggestDomains` for rolling backend compatibility (M2.1).
 */
export function useDomainStore() {
  const [idea, setIdeaUrl] = useQueryState("idea", parseAsString.withDefault(""));
  const [tlds, setTldsUrl] = useQueryState(
    "tlds",
    parseAsArrayOf(parseAsString).withDefault(TLDS_DEFAULT),
  );
  const [count, setCountUrl] = useQueryState(
    "count",
    parseAsInteger.withDefault(COUNT_DEFAULT),
  );
  const [language, setLanguageUrl] = useQueryState(
    "language",
    parseAsString.withDefault(LANGUAGE_DEFAULT),
  );
  const [searchMode, setSearchModeUrl] = useQueryState(
    "mode",
    parseAsStringEnum<SearchMode>(SEARCH_MODES).withDefault(MODE_DEFAULT),
  );
  // M2.11 — endings-per-name depth selector. `0` is "Auto" (server's pool-based
  // formula); values in [1,12] are sent as the explicit `endingsPerName`
  // constraint. Professional mode ignores this (perName=1 by spec).
  const [endingsPerName, setEndingsPerNameUrl] = useQueryState(
    "endings",
    parseAsInteger.withDefault(ENDINGS_DEFAULT),
  );

  const { instruction, setInstruction } = useUiStore();

  // Wrap URL setters so empty/default values clear the param. The canonical
  // default stays a single source of truth (a missing param reads back as the
  // default via `.withDefault`), and the URL only carries non-default state.
  const setIdea = (value: string) => setIdeaUrl(value || null);
  const setCount = (n: number) => setCountUrl(Number.isFinite(n) ? n : null);
  const setLanguage = (lang: string) =>
    setLanguageUrl(!lang || lang === LANGUAGE_DEFAULT ? null : lang);
  const setSearchMode = (mode: SearchMode) =>
    setSearchModeUrl(mode === MODE_DEFAULT ? null : mode);
  const setEndingsPerName = (n: number) =>
    setEndingsPerNameUrl(!Number.isFinite(n) || n === ENDINGS_DEFAULT ? null : n);

  const setTlds = (next: string[]) => setTldsUrl(next.length ? next : null);
  const toggleTld = (tld: string) => {
    const t = normalizeTld(tld);
    if (!t) return;
    setTlds(tlds.includes(t) ? tlds.filter((x) => x !== t) : [...tlds, t]);
  };
  const addTld = (tld: string) => {
    const t = normalizeTld(tld);
    if (!t || tlds.includes(t)) return;
    setTlds([...tlds, t]);
  };
  const removeTld = (tld: string) => setTlds(tlds.filter((x) => x !== tld));

  return {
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
  };
}
