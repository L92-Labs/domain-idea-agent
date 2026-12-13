import type { Metadata } from "next";
import { SiteShell } from "../site-shell";
import styles from "./privacy.module.css";

export const metadata: Metadata = {
  title: "Privacy & limitations",
  description: "How Naminx uses your idea and candidate names, and what its availability and collision checks can tell you.",
};

// A product disclosure summarized from docs/privacy-limitations.md, not a
// newly authored legal policy. Keep this in sync when data handling changes.
export default function PrivacyPage() {
  return (
    <SiteShell>
      <article className={styles.disclosure}>
        <p className={styles.eyebrow}>BEFORE YOU EXPLORE</p>
        <h1>Privacy &amp; limitations</h1>
        <p className={styles.intro}>Clear expectations about your data and the signals behind a name. This is a product disclosure, not a legal privacy policy or trademark opinion.</p>
        <section><h2>Your idea and candidate names</h2><p>Your idea and naming constraints go to Cloudflare Workers AI through AI Gateway to generate suggestions. The product does not log your idea text; it logs a generated search identifier. Candidate domains and names go to registry, registrar, and namespace services for availability and collision checks.</p><p>Professional-ready searches and explicit web checks also send the candidate name to Brave Search and use Workers AI to review the search evidence. Explore does not use Brave Search.</p></section>
        <section><h2>Cached results and browser storage</h2><p>Availability, namespace, history, and suggestion results are cached on Cloudflare with expiration times. These caches are shared by callers and are not a private store for your project. Provider failures marked unknown are not cached.</p><p>Your theme choice and saved shortlist use browser storage. You can remove saved names in the shortlist or clear the site’s browser data. Avoid putting confidential information in a naming brief. Upstream services handle data under their own retention policies.</p></section>
        <section><h2>Availability is a point-in-time signal</h2><p>A domain can become unavailable after a check. Some extensions or providers may return inconclusive results, which appear as unknown. Confirm availability and pricing with your own registrar before registering. Naminx does not reserve or sell domains.</p></section>
        <section><h2>Collision checks are advisory</h2><p>Namespace, crowding, history, and wider-web signals help you spot signs of existing use. They cannot establish that a name is unique or safe to use. Trademark flags are heuristic and do not provide legal clearance. Cross-language checks are best-effort, and name generation is English-biased.</p></section>
        <section><h2>When you use an API key</h2><p>Operator-issued API keys are stored as hashes alongside the account email. Watchlist entries persist until deleted. To request deletion of account data, contact the operator who issued your key. Cached results expire separately, and upstream retention is controlled by the relevant service.</p></section>
        <a className={styles.back} href="/">← Back to Naminx</a>
      </article>
    </SiteShell>
  );
}
