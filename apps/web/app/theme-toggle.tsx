"use client";

import { useEffect, useState } from "react";
import { Sun, Moon } from "lucide-react";

/**
 * ThemeToggle — the light/dark affordance in the site-shell header.
 *
 * Phase 1 dark mode (see globals.css + DESIGN.md §2.2). The theme is driven
 * by a `data-theme` attribute on `<html>`:
 *
 *   - explicit choice:  `<html data-theme="light|dark">`  (this button sets it)
 *   - OS following:     no attribute → the `@media (prefers-color-scheme: dark)`
 *                        block in globals.css resolves the palette
 *
 * A blocking bootstrap script in `layout.tsx` applies an explicit saved choice
 * before first paint, so there is no light-mode flash for returning dark users.
 * This component only:
 *   1. reads the resolved theme after mount (SSR renders a stable Moon icon to
 *      avoid a hydration mismatch),
 *   2. writes the next choice to `data-theme` + `localStorage["dia-theme"]`.
 *
 * The icon shows the CURRENT theme (Moon on light, Sun on dark); the label
 * names the action ("Switch to dark theme") so it reads correctly to AT.
 *
 * A11y: native <button>, 44×44 px min (`.theme-toggle`), `aria-label` carries
 * the action, `aria-hidden` on the decorative icon, and the global
 * `:focus-visible` + reduced-motion rules in globals.css apply automatically.
 */
type Theme = "light" | "dark";

const STORAGE_KEY = "dia-theme";

function resolvedTheme(): Theme {
  if (typeof document === "undefined") return "light";
  const explicit = document.documentElement.dataset.theme;
  if (explicit === "light" || explicit === "dark") return explicit;
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function ThemeToggle() {
  // SSR + first client render default to "light" so the rendered icon (Moon)
  // matches the server; the real value is read in the effect below.
  const [theme, setTheme] = useState<Theme>("light");
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setTheme(resolvedTheme());
    setReady(true);
  }, []);

  function apply(next: Theme) {
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* private mode / disabled storage — the attribute still applies for this
         session; we just can't persist it. */
    }
    setTheme(next);
  }

  const next: Theme = theme === "dark" ? "light" : "dark";
  const label = `Switch to ${next} theme`;
  const Icon = ready && theme === "dark" ? Sun : Moon;

  return (
    <button
      type="button"
      className="theme-toggle"
      onClick={() => apply(next)}
      aria-label={label}
      title={label}
    >
      <Icon size={18} aria-hidden="true" />
    </button>
  );
}
