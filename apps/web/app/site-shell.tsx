import type { ReactNode } from "react";
import Link from "next/link";
import { ThemeToggle } from "./theme-toggle";

/**
 * SiteShell — the shared application chrome used by every page surface
 * (`/` landing, `/domain-search`, `/brand-studio`, and `/privacy`).
 *
 * It owns the things that must be identical across surfaces so nav, branding,
 * footer, the skip-to-main link, and the `<main>` landmark never drift:
 *
 *   skip-link → header (brand mark + name + primary nav) → <main> → footer
 *
 * Page content is passed in as `children` and rendered inside `<main>`. Each
 * page keeps its own `<h1>` and workspace markup; the shell never renders
 * page-specific content. The skip-link targets `#main-content`, which the
 * shell renders on `<main tabIndex={-1}>` (focus moves there without a
 * visible outline, per the `#main-content:focus` rule in globals.css).
 *
 * This is a non-"use client" component. It renders identically on the server
 * and the client; pages that need client state (`useSearchParams`, mutations)
 * stay client components and simply wrap their UI in `<SiteShell>`.
 */
export function SiteShell({ children, activePage }: { children: ReactNode; activePage?: "domain-search" | "brand-studio" }) {
  return (
    <div className="site-shell site-shell--editorial">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <header className="site-header">
        <a className="brand" href="/" aria-label="Naminx home">
          <span className="brand-mark" aria-hidden="true">
            {/* Naminx N monogram (Recraft final-0, palette-normalized);
                same source as public/brand/logo-mark.svg + favicon.svg */}
            <img src="/brand/logo-mark.svg" alt="" width={22} height={22} />
          </span>
          <span className="brand-name">Naminx</span>
        </a>
        <div className="header-right">
          <nav className="header-nav" aria-label="Primary">
            <Link className="header-link" href="/domain-search" prefetch={false} aria-current={activePage === "domain-search" ? "page" : undefined}>
              Domain Search
            </Link>
            <Link className="header-link" href="/brand-studio" prefetch={false} aria-current={activePage === "brand-studio" ? "page" : undefined}>
              Brand Studio
            </Link>
          </nav>
          <ThemeToggle />
        </div>
      </header>

      <main id="main-content" tabIndex={-1}>
        {children}
      </main>

      <footer className="site-footer">
        <div className="footer-brand"><a href="/">Naminx<span className="footer-dot">.</span></a><p>A name worth building on.</p></div>
        <nav className="footer-links" aria-label="Footer">
          <Link href="/domain-search" prefetch={false}>Domain Search</Link>
          <Link href="/brand-studio" prefetch={false}>Brand Studio</Link>
          <a href="/privacy">Privacy &amp; limitations</a>
          <a href="/#faq">Questions &amp; answers</a>
        </nav>
        <p className="footer-note">Explore here. Register with your own registrar.<br />Availability checks are advisory, not trademark clearance.</p>
      </footer>
    </div>
  );
}
