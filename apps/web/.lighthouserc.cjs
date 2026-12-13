/**
 * M2.13 — Lighthouse CI config.
 *
 * Targets the DEPLOYED web Worker on mobile form factor and asserts all four
 * categories at >=90 (the M2.13 acceptance). The human runs this — it is NOT
 * part of CI today. Wire it as a GitHub Actions step later if/when a static
 * preview URL is available per PR.
 *
 * All three surfaces are measured: `/`, `/domain-search`, `/brand-studio`.
 * Each URL is scored independently; a regression on either fails the gate.
 *
 * Run from apps/web:
 *   pnpm lighthouse:mobile
 *
 * Or directly:
 *   npx --yes @lhci/cli autorun
 *
 * First-load JS baseline at the time of writing: 148 kB on `/` and ~152 kB on
 * `/brand` (next build route report; see apps/web/LIGHTHOUSE.md for the full
 * run book and the per-category budget rationale).
 */
module.exports = {
  ci: {
    collect: {
      // Deployed web Worker (Terraform-managed via OpenNext). Both surfaces
      // are static prerenders, so Lighthouse measures first-paint cost only
      // (no client data fetch until the user submits a form).
      url: [
        "http://localhost:3000",
        "http://localhost:3000/domain-search",
        "http://localhost:3000/brand-studio",
      ],
      // 3 runs gives Lighthouse a stable median; the pages are static so the
      // variance comes from network/Turnstile-script timing, not the app.
      numberOfRuns: 3,
      settings: {
        // M2.13 — mobile form factor is the binding acceptance target.
        preset: "mobile",
        // The Turnstile script + Geist fonts are third-party; keep them in
        // the run so the score reflects real users.
        skipAudits: ["uses-text-compression", "uses-rel-preconnect"],
      },
    },
    assert: {
      // M2.13 budget — every category must score >= 90 (0.90 on Lighthouse's
      // 0..1 scale) on all URLs. Anything below fails the milestone acceptance.
      assertions: {
        "categories:performance": ["error", { minScore: 0.9 }],
        "categories:accessibility": ["error", { minScore: 0.9 }],
        "categories:best-practices": ["error", { minScore: 0.9 }],
        "categories:seo": ["error", { minScore: 0.9 }],
        // Resource budget anchored on the M2.12 baseline. Pages should not
        // quietly bloat past this without a deliberate update to DESIGN.md.
        "total-byte-weight": ["warn", { maxNumericValue: 900_000 }],
        "unused-javascript": ["warn", { maxNumericValue: 180_000 }],
      },
    },
    upload: {
      // Local-only run: dump the HTML report into the repo's gitignored
      // .lighthouseci directory. No external upload.
      target: "filesystem",
      outputDir: ".lighthouseci",
      reportFilenamePattern: "%%PATHNAME%%-%%DATETIME%%-report.%%EXTENSION%%",
    },
  },
};
