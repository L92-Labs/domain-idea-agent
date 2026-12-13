import type { AvailabilityResult } from "@domain-idea-agent/schemas";

/**
 * Anti-corruption layer (ADR-4, spec §7). Every external availability source —
 * Cloudflare Registrar API, RDAP, registry WHOIS — is reached ONLY through
 * this interface.
 * Routes never call a registrar/RDAP directly.
 *
 * Both implementations must satisfy the same contract (see test/availability.contract.ts).
 */
export interface AvailabilityProvider {
  /** Check a batch of FQDNs. Implementations batch/stagger/retry as the source allows. */
  check(domains: string[]): Promise<AvailabilityResult[]>;

  /**
   * Where to send the user to register `domain`, or null when purchase isn't
   * possible through this provider (e.g. RDAP can only deep-link).
   */
  registerUrl(domain: string): string | null;

  /** Identifier for logging / healthz. */
  readonly name: "registrar" | "rdap" | "whois" | "hybrid";
}

/** Normalize an FQDN: trim, lowercase, strip leading/trailing dots. */
export function normalizeDomain(input: string): string {
  return input.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
}

const LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/**
 * Normalize + strictly validate an FQDN before it's used to build an RDAP/Registrar
 * URL (SSRF guard on the sink). Returns null for anything that isn't a well-formed
 * multi-label domain. Callers drop nulls.
 */
export function validateDomain(input: string): string | null {
  const d = normalizeDomain(input);
  if (!d || d.length > 253) return null;
  const labels = d.split(".");
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!label || label.length > 63 || !LABEL_RE.test(label)) return null;
  }
  return d;
}

// TLD purchasability now lives in registrar-tlds.ts (M1.8) — a validated catalog
// behind an adapter interface with a "last verified" note. These re-exports keep
// `provider` the import boundary for existing call sites while guaranteeing a
// single source of truth. See registrar-tlds.ts for the reconciliation protocol.
export {
  CF_REGISTRAR_NOT_PURCHASABLE,
  CF_REGISTRAR_PURCHASABLE as PURCHASABLE_VIA_CF,
  CF_REGISTRAR_PURCHASABLE,
  CF_REGISTRAR_LAST_VERIFIED,
  staticRegistrarTldCatalog,
  isPurchasableViaCf,
  type RegistrarTldCatalog,
} from "./registrar-tlds.ts";
