import type { AvailabilityResult } from "@domain-idea-agent/schemas";
import type { AvailabilityProvider } from "./provider.ts";
import { normalizeDomain, isPurchasableViaCf } from "./provider.ts";

/**
 * M2.11 — account-neutral Cloudflare Registrar handoff (HUMAN-APPROVAL ITEM,
 * IMPLEMENTATION_PLAN decision #5).
 *
 * The Registrar dashboard's "register domain" deep-link is
 *   https://dash.cloudflare.com/:account/registrar/register-domain?domain=...
 * but the `:account` segment is the operator's numeric account ID — embedding
 * it would leak the operator account in every public response/link (ROADMAP
 * M2.3 / §14). The `?to=` post-login redirect parameter is the canonical
 * account-NEUTRAL entry Cloudflare supports: an unauthenticated visit lands on
 * the login page, after which the user is routed into their OWN account's
 * Registrar area (the user picks the account, never us). No operator account
 * ID is present in the URL or any response field.
 *
 * What this means for the user: clicking the link opens their own Cloudflare
 * account at the Registrar surface; they paste the domain (the web client
 * pre-copies it to the clipboard immediately before navigation) and finish the
 * purchase there. We never see, store, or proxy their session.
 *
 * URL choice is FLAGGED for human approval in the STATUS report. The constant
 * is centralized here so a human-approved replacement (e.g. a future
 * domain-prefilled OAuth deep-link) is a single edit at the provider boundary
 * — every route and the catalog continue to gate it through `isPurchasableViaCf`.
 */
export const CF_REGISTRAR_HANDOFF_URL = "https://dash.cloudflare.com/?to=/registrar";

/**
 * Cloudflare Registrar's authoritative, read-only availability check.
 *
 * The API reports whether a domain is registrable through Cloudflare, which is
 * not always identical to registry availability. Unsupported extensions and
 * premium names therefore remain `available: null` instead of being mislabeled
 * as taken. A hybrid provider may retain/fallback to the RDAP answer for those.
 */

const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
const REGISTRAR_BATCH_SIZE = 20;
const REGISTRAR_TIMEOUT_MS = 5000;
const MAX_ATTEMPTS = 3;

type RegistrarReason =
  | "domain_unavailable"
  | "extension_not_supported_via_api"
  | "extension_not_supported"
  | "extension_disallows_registration"
  | "domain_premium"
  | string;

interface RegistrarDomain {
  name: string;
  registrable: boolean;
  tier?: string;
  pricing?: {
    currency?: string;
    registration_cost?: string;
    renewal_cost?: string;
  };
  reason?: RegistrarReason;
}

interface RegistrarEnvelope {
  success: boolean;
  errors?: Array<{ code?: number | string; message?: string }>;
  messages?: Array<{ code?: number | string; message?: string }>;
  result?: { domains?: RegistrarDomain[] };
}

export interface RegistrarOptions {
  accountId: string;
  apiToken: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  apiBase?: string;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelay(res: Response | null, attempt: number): number {
  const retryAfter = res?.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 2000);
    }
  }
  return 250 * 2 ** attempt;
}

function errorSummary(payload: RegistrarEnvelope | null): string {
  const messages = payload?.errors
    ?.map((error) => error.message)
    .filter((message): message is string => Boolean(message));
  return messages?.join(", ") || "unknown Registrar API error";
}

async function checkChunk(
  domains: string[],
  options: Required<Pick<RegistrarOptions, "accountId" | "apiToken">> & {
    fetcher: typeof fetch;
    sleeper: (ms: number) => Promise<void>;
    apiBase: string;
  },
): Promise<RegistrarDomain[] | null> {
  const url = `${options.apiBase}/accounts/${encodeURIComponent(options.accountId)}/registrar/domain-check`;
  // Do not invoke this as `options.fetcher(...)`: Workers' global fetch is
  // receiver-sensitive and rejects an arbitrary object as `this`.
  const fetcher = options.fetcher;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    let res: Response;
    try {
      res = await fetcher(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ domains }),
        signal: AbortSignal.timeout(REGISTRAR_TIMEOUT_MS),
      });
    } catch (error) {
      if (attempt === MAX_ATTEMPTS - 1) {
        console.warn("Registrar domain-check unavailable after retries", {
          name: error instanceof Error ? error.name : "unknown",
          message: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
      await options.sleeper(retryDelay(null, attempt));
      continue;
    }

    let payload: RegistrarEnvelope | null = null;
    try {
      payload = (await res.json()) as RegistrarEnvelope;
    } catch {
      // Retry transient responses even if Cloudflare did not return JSON.
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Registrar authentication failed (${res.status}): ${errorSummary(payload)}`,
      );
    }

    if (res.status === 429 || res.status >= 500) {
      if (attempt === MAX_ATTEMPTS - 1) return null;
      await options.sleeper(retryDelay(res, attempt));
      continue;
    }

    if (!res.ok || !payload?.success || !payload.result?.domains) {
      throw new Error(
        `Registrar check failed (${res.status}): ${errorSummary(payload)}`,
      );
    }

    if (payload.result.domains.length === 0) {
      console.warn("Registrar domain-check returned no domain results", {
        errors: payload.errors ?? [],
        messages: payload.messages ?? [],
      });
    }

    return payload.result.domains;
  }

  return null;
}

function priceUsd(domain: RegistrarDomain): number | null {
  if (domain.pricing?.currency !== "USD") return null;
  const price = Number(domain.pricing.registration_cost);
  return Number.isFinite(price) && price >= 0 ? price : null;
}

function mapResult(domain: string, result?: RegistrarDomain): AvailabilityResult {
  const reason = result?.reason ?? null;
  let available: boolean | null = null;

  if (result?.registrable === true) {
    available = true;
  } else if (
    reason === "domain_unavailable" ||
    reason === "extension_disallows_registration"
  ) {
    available = false;
  }

  return {
    domain,
    available,
    priceUsd: available === true && result ? priceUsd(result) : null,
    checkedAt: new Date().toISOString(),
    source: "registrar",
    reason: available === null ? (reason ?? "registrar_inconclusive") : reason,
  };
}

export function createRegistrarProvider(
  options: RegistrarOptions,
): AvailabilityProvider {
  const accountId = options.accountId.trim();
  const apiToken = options.apiToken.trim();
  if (!accountId) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID is required for Registrar checks");
  }
  if (!apiToken) {
    throw new Error("CLOUDFLARE_REGISTRAR_API_TOKEN is required for Registrar checks");
  }

  const requestOptions = {
    accountId,
    apiToken,
    fetcher: options.fetch ?? fetch,
    sleeper: options.sleep ?? wait,
    apiBase: (options.apiBase ?? CLOUDFLARE_API_BASE).replace(/\/$/, ""),
  };

  return {
    name: "registrar",

    async check(domains: string[]): Promise<AvailabilityResult[]> {
      const cleaned = domains.map(normalizeDomain);
      const out = new Map<string, AvailabilityResult>();

      for (let i = 0; i < cleaned.length; i += REGISTRAR_BATCH_SIZE) {
        const batch = cleaned.slice(i, i + REGISTRAR_BATCH_SIZE);
        const checked = await checkChunk(batch, requestOptions);
        const byDomain = new Map(
          checked?.map((entry) => [normalizeDomain(entry.name), entry]) ?? [],
        );
        for (const domain of batch) {
          out.set(domain, mapResult(domain, byDomain.get(domain)));
        }
      }

      return cleaned.map((domain) => out.get(domain)!).filter(Boolean);
    },

    registerUrl(domain: string): string | null {
      // M2.11 — account-neutral Cloudflare Registrar handoff, gated by the
      // M1.8 catalog. Non-purchasable endings (.ai/.io/.gg/.sh/.so/.to/.fr/.eu
      // today) return null so the UI surfaces the honest "availability
      // confirmed; purchase via external registrar" note instead of a dead
      // link. The URL itself carries NO account ID — see
      // CF_REGISTRAR_HANDOFF_URL above.
      const tld = normalizeDomain(domain).split(".").pop() ?? "";
      if (!tld || !isPurchasableViaCf(tld)) return null;
      return CF_REGISTRAR_HANDOFF_URL;
    },
  };
}
