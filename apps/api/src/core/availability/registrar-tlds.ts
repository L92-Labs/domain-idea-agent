import { CURATED_TLDS } from "@domain-idea-agent/schemas";

/**
 * §14 anti-corruption layer for "which TLDs can Cloudflare Registrar actually
 * sell". Routes never reach for the Registrar directly; this catalog is the
 * single static source of truth they go through.
 *
 * Purchasable ≠ available: a TLD we cannot sell through Registrar may still be
 * CHECKED for availability (e.g. `.ai`/`.io` via the registry-WHOIS fallback in
 * the hybrid provider). This catalog only governs the transactional surface —
 * a non-purchasable TLD must surface as "unsupported" with NO purchase CTA.
 *
 * Two implementation strategies are permitted by the interface below:
 *   - `staticRegistrarTldCatalog` → hand-verified constant set (current).
 *   - future live catalog → fetch the published TLD-policies page or the
 *     domain-check capabilities at boot/build, behind this same shape.
 *
 * Last verified vs Cloudflare Registrar docs + runtime API on 2026-07-18:
 *   - Public TLD policies list: https://www.cloudflare.com/tld-policies/
 *   - Registrar domain-check runtime: §15 Open Questions
 *
 * Runtime findings (§15): `.ai` and `.io` return `extension_not_supported_via_api`
 * even though the public TLD-policies page lists `.io`. The runtime API is the
 * binding answer, so both are treated as not purchasable here. Availability for
 * these endings is still resolved by the hybrid provider's WHOIS fallback.
 *
 * Re-verification protocol: run the Registrar `domain-check` endpoint against a
 * representative name in each curated TLD; any TLD whose response carries
 * `extension_not_supported_via_api` or `extension_disallows_registration`
 * belongs in CF_REGISTRAR_NOT_PURCHASABLE. Update CF_REGISTRAR_LAST_VERIFIED
 * whenever the set is recomputed.
 */

/** ISO date this catalog was last reconciled against Cloudflare Registrar. */
export const CF_REGISTRAR_LAST_VERIFIED = "2026-07-18";

/**
 * Curated endings Cloudflare Registrar cannot sell. Combines:
 *   - `.ai` / `.io` — runtime `extension_not_supported_via_api` (§15).
 *   - `.gg` / `.sh` / `.so` / `.to` / `.fr` / `.eu` — local-presence or simply
 *     not offered by Cloudflare Registrar today.
 */
export const CF_REGISTRAR_NOT_PURCHASABLE: ReadonlySet<string> = new Set([
  "ai",
  "io",
  "gg",
  "sh",
  "so",
  "to",
  "fr",
  "eu",
]);

/**
 * The validated purchasable set: curated TLDs minus the runtime-confirmed
 * exclusions. Exposed as a ReadonlySet for direct membership tests; use the
 * catalog adapter at the boundary so a live-fetch implementation can replace
 * the static one without touching call sites.
 */
export const CF_REGISTRAR_PURCHASABLE: ReadonlySet<string> = new Set(
  CURATED_TLDS.filter((tld) => !CF_REGISTRAR_NOT_PURCHASABLE.has(tld)),
);

/**
 * Adapter interface (spec §14): every route/module that needs to know whether
 * Cloudflare Registrar can sell a TLD goes through a `RegistrarTldCatalog`.
 * The static implementation is wired by default; a future live-fetch impl can
 * drop in without changing call sites.
 */
export interface RegistrarTldCatalog {
  /** True when Cloudflare Registrar can sell domains in this TLD today. */
  isPurchasable(tld: string): boolean;
  /** ISO date (YYYY-MM-DD) this catalog was last verified. */
  readonly lastVerified: string;
  /** Source of the data — `static` (hand-verified) or `live` (fetched). */
  readonly source: "static" | "live";
}

/**
 * Default catalog: hand-verified, sourced from CF_REGISTRAR_PURCHASABLE.
 *
 * M1 noted this catalog was the validated source of truth but not yet consulted
 * at any runtime call site (every provider's `registerUrl()` returned null). As
 * of M2.11 it IS the gate for the account-neutral Registrar handoff wired into
 * `createRegistrarProvider().registerUrl(domain)`: purchasable endings get the
 * account-neutral URL; non-purchasable endings (`.ai`/`.io`/…) return null so
 * the UI surfaces the honest "availability confirmed; purchase via external
 * registrar" note instead of a dead purchase link.
 */
export const staticRegistrarTldCatalog: RegistrarTldCatalog = {
  source: "static",
  lastVerified: CF_REGISTRAR_LAST_VERIFIED,
  isPurchasable: (tld: string): boolean =>
    CF_REGISTRAR_PURCHASABLE.has(tld.toLowerCase()),
};

/**
 * Convenience: membership test against the default (static) catalog. Use this
 * in routes that don't need to inspect `lastVerified` or `source`.
 */
export function isPurchasableViaCf(tld: string): boolean {
  return staticRegistrarTldCatalog.isPurchasable(tld);
}
