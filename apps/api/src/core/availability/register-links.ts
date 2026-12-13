/**
 * R1 — account-neutral "register at" deep links for AVAILABLE domains.
 *
 * Decision-shape from `tasks/r1-acquisition-handoff-proposal.md` (option A):
 * the Jul 19 amendment suppresses any OWNER-ACCOUNT link; these are PUBLIC
 * registrar search/checkout pages keyed only by the domain itself — no
 * account id, no affiliate code, no operator identity. The user picks their
 * registrar; we just remove the copy-paste step.
 *
 * Non-goals (§14 unchanged): no transactional purchase, no affiliate tagging
 * (needs a human-approved account + disclosure), no scraping.
 */

export interface RegisterLink {
  /** Registrar display name (user-facing). */
  registrar: string;
  /** Public search/checkout URL with the domain filled in. */
  url: string;
}

/**
 * Registrars with a public, verified, account-free domain search page.
 * Order = display order (Porkbun first: no-account checkout, transparent
 * at-cost pricing culture; Namecheap second).
 */
const SEARCH_TEMPLATES: ReadonlyArray<{ registrar: string; url: (domain: string) => string }> = [
  {
    registrar: "Porkbun",
    url: (d) => `https://porkbun.com/checkout/search?q=${encodeURIComponent(d)}`,
  },
  {
    registrar: "Namecheap",
    url: (d) => `https://www.namecheap.com/domains/registration/results/?domain=${encodeURIComponent(d)}`,
  },
];

/**
 * Build the link set for one available domain. Deterministic; returns a NEW
 * array each call (the result ships in the HTTP response — never share a
 * mutable reference into module state).
 */
export function buildRegisterLinks(domain: string): RegisterLink[] {
  return SEARCH_TEMPLATES.map(({ registrar, url }) => ({ registrar, url: url(domain) }));
}
