import type { Metadata } from "next";
import { Suspense } from "react";
import { SiteShell } from "../site-shell";
import { DomainSearchClient } from "./search-client";
import styles from "../workspace.module.css";

export const metadata: Metadata = {
  title: "Domain Search — Name Ideas & Availability",
  description: "Describe your product to generate a ranked shortlist of domain name ideas with availability checks, namespace signals, and saved favorites.",
  alternates: { canonical: "/domain-search" },
  openGraph: {
    title: "Domain Search — Naminx",
    description: "A product idea becomes a ranked shortlist of names, with domain availability and namespace signals.",
    url: "/domain-search",
  },
};

export default function DomainSearchPage() {
  return (
    <SiteShell activePage="domain-search">
      <header className={styles.header}>
        <p className={styles.eyebrow}>IDEA → SHORTLIST</p>
        <h1>Domain Search<span>.</span></h1>
        <p>Describe what you&apos;re building. Find a memorable name with room to grow.</p>
      </header>
      <Suspense fallback={<p className={styles.loading} role="status">Opening your naming workspace…</p>}>
        <DomainSearchClient />
      </Suspense>
    </SiteShell>
  );
}
