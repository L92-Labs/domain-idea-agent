import { connect } from "cloudflare:sockets";
import type { AvailabilityResult } from "@domain-idea-agent/schemas";
import type { AvailabilityProvider } from "./provider.ts";
import { normalizeDomain } from "./provider.ts";

/**
 * Narrow registry-WHOIS fallback for ccTLDs whose HTTP availability sources
 * are unavailable from Workers. This is deliberately not a generic WHOIS
 * parser: availability is asserted only for explicit registry response forms
 * verified for .ai and .io. Every other response remains unknown.
 */

const WHOIS_SERVERS: Readonly<Record<string, string>> = {
  ai: "whois.nic.ai",
  io: "whois.nic.io",
};
const WHOIS_TIMEOUT_MS = 5000;
const MAX_CONCURRENCY = 4;
const MAX_RESPONSE_BYTES = 64 * 1024;

export type WhoisQuery = (server: string, domain: string) => Promise<string>;

function tldOf(domain: string): string | null {
  return domain.split(".").at(-1)?.toLowerCase() ?? null;
}

async function readWhois(socket: Socket, domain: string): Promise<string> {
  await socket.opened;

  const writer = socket.writable.getWriter();
  try {
    await writer.write(new TextEncoder().encode(`${domain}\r\n`));
  } finally {
    writer.releaseLock();
  }

  const reader = socket.readable.getReader();
  const decoder = new TextDecoder();
  let response = "";
  let bytesRead = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value as Uint8Array;
      bytesRead += chunk.byteLength;
      if (bytesRead > MAX_RESPONSE_BYTES) {
        throw new Error("WHOIS response exceeded safety limit");
      }
      response += decoder.decode(chunk, { stream: true });
    }
    response += decoder.decode();
    return response;
  } finally {
    reader.releaseLock();
  }
}

async function queryWhois(server: string, domain: string): Promise<string> {
  const socket = connect(
    { hostname: server, port: 43 },
    { allowHalfOpen: false },
  );
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error("WHOIS request timed out")), WHOIS_TIMEOUT_MS);
  });

  try {
    return await Promise.race([readWhois(socket, domain), deadline]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    await socket.close().catch(() => undefined);
  }
}

function result(
  domain: string,
  available: boolean | null,
  reason: string | null,
): AvailabilityResult {
  return {
    domain,
    available,
    priceUsd: null,
    checkedAt: new Date().toISOString(),
    source: "whois",
    reason,
  };
}

function interpretResponse(domain: string, response: string): AvailabilityResult {
  const escapedDomain = domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const registered = new RegExp(
    `^\\s*Domain(?: Name)?:\\s*${escapedDomain}\\s*$`,
    "im",
  );
  const isRegistered = registered.test(response);
  const isNotFound = /^\s*domain not found\.\s*$/im.test(response);

  // Contradictory markers are not authoritative. This keeps an unexpected
  // disclaimer or proxy response from turning a registered name into a false
  // availability result.
  if (isRegistered === isNotFound) {
    return result(domain, null, "whois_inconclusive");
  }
  if (isRegistered) {
    return result(domain, false, null);
  }
  return result(domain, true, null);
}

export interface WhoisOptions {
  /** Inject the port-43 query transport in tests. */
  query?: WhoisQuery;
}

export function createWhoisProvider(options: WhoisOptions = {}): AvailabilityProvider {
  const query = options.query ?? queryWhois;

  return {
    name: "whois",

    async check(domains: string[]): Promise<AvailabilityResult[]> {
      const cleaned = domains.map(normalizeDomain);
      const out = new Map<string, AvailabilityResult>();
      const queue: Array<{ domain: string; server: string }> = [];

      for (const domain of cleaned) {
        const tld = tldOf(domain);
        const server = tld ? WHOIS_SERVERS[tld] : undefined;
        if (!server) {
          out.set(domain, result(domain, null, "whois_unsupported_tld"));
          continue;
        }
        queue.push({ domain, server });
      }

      for (let i = 0; i < queue.length; i += MAX_CONCURRENCY) {
        const batch = queue.slice(i, i + MAX_CONCURRENCY);
        const settled = await Promise.allSettled(
          batch.map(async ({ domain, server }) =>
            interpretResponse(domain, await query(server, domain)),
          ),
        );
        settled.forEach((settlement, index) => {
          const domain = batch[index]!.domain;
          if (settlement.status === "fulfilled") {
            out.set(domain, settlement.value);
          } else {
            console.warn("WHOIS request was inconclusive", {
              tld: tldOf(domain) ?? "unknown",
              name:
                settlement.reason instanceof Error
                  ? settlement.reason.name
                  : "unknown",
              message:
                settlement.reason instanceof Error
                  ? settlement.reason.message
                  : String(settlement.reason),
            });
            out.set(domain, result(domain, null, "whois_inconclusive"));
          }
        });
      }

      return cleaned.map((domain) => out.get(domain)!).filter(Boolean);
    },

    registerUrl(_domain: string): string | null {
      return null;
    },
  };
}
