import type { Metadata } from "next";
import { Suspense } from "react";
import { SiteShell } from "../site-shell";
import { BrandStudioClient } from "./brand-studio-client";
import styles from "../workspace.module.css";
import "../brand/brand.css";

/**
 * /brand-studio — standalone Brand Studio route (server component).
 *
 * Metadata and the editorial heading render on the server. URL-driven form
 * state and generation stay in the client body inside Suspense, with a small
 * loading message while that workspace initializes.
 */
export const metadata: Metadata = {
  // The root title template supplies the product name.
  title: "Brand Studio",
  description:
    "Build a launch-ready brand direction with naming rationale, positioning, three colorways, typography, homepage copy, logo concepts, and downloadable brand assets.",
  alternates: {
    canonical: "/brand-studio",
  },
  openGraph: {
    title: "Brand Studio — Naminx",
    description:
      "A complete brand direction with strategy, color, type, launch copy, logo concepts, and practical exports.",
    type: "website",
    url: "/brand-studio",
  },
  twitter: {
    title: "Brand Studio — Naminx",
    description:
      "A complete brand direction with strategy, color, type, launch copy, logo concepts, and practical exports.",
  },
};

export default function BrandPage() {
  return (
    <SiteShell activePage="brand-studio">
      <header className={styles.header}>
        <p className={styles.eyebrow}>NAME + DESCRIPTION → IDENTITY</p>
        <h1>Brand Studio<span>.</span></h1>
        <p>Give your name a character of its own. Start with a name and describe what it stands for.</p>
      </header>
      <Suspense fallback={<p className={styles.loading} role="status">Opening your brand workspace…</p>}>
        <BrandStudioClient />
      </Suspense>
    </SiteShell>
  );
}
