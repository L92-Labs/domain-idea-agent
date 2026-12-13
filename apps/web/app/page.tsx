import type { Metadata } from "next";
import { SiteShell } from "./site-shell";
import { LandingHero, LandingStory } from "./landing";

export const metadata: Metadata = { alternates: { canonical: "/" } };

export default function Home() {
  return (
    <SiteShell>
      <LandingHero />
      <LandingStory />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: "Naminx",
        applicationCategory: "BusinessApplication",
        operatingSystem: "Web",
        description: "Find brandable domain names with availability and namespace signals, or turn a name and product description into a brand identity.",
        featureList: ["Domain Search", "Brand Studio"],
      }) }} />
    </SiteShell>
  );
}
