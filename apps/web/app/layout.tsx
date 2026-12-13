import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono, Fraunces } from "next/font/google";
import type { ReactNode } from "react";
import { Providers } from "./providers";
import "./globals.css";

const geistSans = Geist({
  subsets: ["latin"],
  variable: "--font-geist-sans",
  display: "swap",
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-geist-mono",
  display: "swap",
});

// Phase 1 — editorial display font for the heading set (see globals.css
// `.hero h1, … .brand-section-title { font-family: var(--font-display) }`).
// Three static cuts keep the self-hosted payload lean; body/UI stay on Geist
// Sans and data stays on Geist Mono, so only headings pick up the serif feel.
const fraunces = Fraunces({
  subsets: ["latin"],
  variable: "--font-fraunces",
  weight: ["400", "500", "600"],
  display: "swap",
});

// Phase 1 — no-FOUC theme bootstrap. Runs synchronously in <head> before the
// first paint. It ONLY applies an EXPLICIT user choice (localStorage) so a
// returning dark-mode user never sees a light flash; the OS-following path is
// handled purely by the `@media (prefers-color-scheme: dark)` block in
// globals.css and needs no JS. The key "dia-theme" is shared with the toggle.
const themeBootstrap = `(function(){try{var t=localStorage.getItem('dia-theme');if(t==='light'||t==='dark'){document.documentElement.setAttribute('data-theme',t);}}catch(e){}})();`;

export const metadata: Metadata = {
  metadataBase: new URL("https://domain-agent.l92-labs.com"),
  title: {
    default: "Naminx — Domain Search & Brand Studio",
    // Per-route <title> overrides the default; the template suffix brands
    // every non-default page without re-stating the product name in each
    // page module. The /brand route overrides both default AND template via
    // its own absolute title.
    template: "%s — Naminx",
  },
  description:
    "Find a memorable domain name with Domain Search, or turn a name and product description into a visual identity with Brand Studio. Two tools for your next big idea.",
  applicationName: "Naminx",
  // POC brand assets (docs/branding.md). Provisional mark — not the final,
  // human-approved production asset (Notion Identity Spec scope guardrail).
  icons: {
    icon: [{ url: "/brand/favicon.svg", type: "image/svg+xml" }],
    apple: [{ url: "/brand/favicon.svg" }],
  },
  // Phase 3 — OG / Twitter card. The static SVG OG image (public/brand/og.svg)
  // is the POC fallback; see the file's docstring for the PNG limitation.
  openGraph: {
    title: "Naminx — a name worth building on",
    description:
      "Brandable names, live domain availability, and collision checks in one pass — then a logo and brand kit for the winner.",
    type: "website",
    siteName: "Naminx",
    images: [
      {
        url: "/brand/og.svg",
        width: 1200,
        height: 630,
        alt: "Naminx — find a name you can own, and a brand to match.",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Naminx — a name worth building on",
    description:
      "Brandable names, live domain availability, and collision checks — then a logo and brand kit for the winner.",
    images: ["/brand/og.svg"],
  },
  robots: {
    index: true,
    follow: true,
  },
};

/**
 * Phase 3 — viewport export (Next 15 moved themeColor + viewport meta out of
 * the metadata export and into this dedicated export). Two theme-color values
 * are emitted with their prefers-color-scheme media queries so browser UI
 * (address bar, task switcher) matches the user's chosen theme. The values
 * track --bg in each mode (§2.1 / §2.2) so the chrome never clashes.
 */
export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f6f1e8" },
    { media: "(prefers-color-scheme: dark)", color: "#14110d" },
  ],
  colorScheme: "light dark",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeBootstrap }} />
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable} ${fraunces.variable}`}
      >
        {/* The skip-to-main link lives inside <SiteShell /> so every surface
            (/ and /brand) gets the same a11y affordance alongside the shared
            header + footer. */}
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
