import type { AvailabilityProvider } from "./provider.ts";
import { createRdapProvider } from "./rdap.ts";
import { createRegistrarProvider } from "./registrar.ts";
import { createHybridProvider } from "./hybrid.ts";
import { createWhoisProvider } from "./whois.ts";

/**
 * Select the availability provider from AVAILABILITY_PROVIDER (spec §3/§7, ADR-4).
 * Defaults to rdap (registrar beta unconfirmed). Fail closed on an unknown value.
 */
export function getProvider(env: {
  AVAILABILITY_PROVIDER?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_REGISTRAR_API_TOKEN?: string;
}): AvailabilityProvider {
  const registrar = () =>
    createRegistrarProvider({
      accountId: env.CLOUDFLARE_ACCOUNT_ID ?? "",
      apiToken: env.CLOUDFLARE_REGISTRAR_API_TOKEN ?? "",
    });

  switch (env.AVAILABILITY_PROVIDER) {
    case "registrar":
      return registrar();
    case "hybrid":
      return createHybridProvider(
        createRdapProvider(),
        registrar(),
        createWhoisProvider(),
      );
    case "rdap":
    case undefined:
      return createRdapProvider();
    default:
      throw new Error(
        `unknown AVAILABILITY_PROVIDER "${env.AVAILABILITY_PROVIDER}" (expected "rdap" | "registrar" | "hybrid")`,
      );
  }
}
