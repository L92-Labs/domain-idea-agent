import type { EmailProvider } from "./types.ts";
import { logEmailProvider } from "./log.ts";
import { createResendProvider } from "./resend.ts";
import { createCfEmailProvider } from "./cf.ts";

export { logEmailProvider, createResendProvider, createCfEmailProvider };
export type { EmailMessage, EmailProvider, EmailResult } from "./types.ts";

/**
 * M3.7 email dispatcher (spec §11, §14; reference pattern ../clerk).
 *
 *   EMAIL_ADAPTER = "log"    (default) — console-only, dev/staging
 *                  = "resend"          — POST api.resend.com/emails Bearer EMAIL_API_KEY
 *
 * Selects the implementation at REQUEST TIME (not module load) so tests can
 * flip the env per-case. The cron and any future route call `getEmailProvider`
 * once per run; routes must NOT inline a fetch() to Resend (§14: external APIs
 * only behind adapter interfaces).
 *
 * FAIL CLOSED (§14): `EMAIL_ADAPTER=resend` without `EMAIL_API_KEY` throws —
 * callers MUST let that propagate. The cron catches it at the run boundary and
 * skips the sweep (leaving watchlists in `watching`) rather than silently using
 * the log adapter, which would lose real notifications. An unknown adapter name
 * also throws (no silent default-on-typo).
 */
export function getEmailProvider(env: {
  EMAIL_ADAPTER?: string;
  EMAIL_API_KEY?: string;
  SEND_EMAIL?: {
    send(msg: {
      to: string;
      from: string;
      subject: string;
      text: string;
      html?: string;
    }): Promise<{ messageId: string }>;
  } | undefined;
}): EmailProvider {
  const adapter = (env.EMAIL_ADAPTER ?? "log").toLowerCase();
  switch (adapter) {
    case "log":
    case "":
      return logEmailProvider;
    case "resend":
      // Throws on a missing key — fail closed, by design. The cron's try/catch
      // surfaces this as a skipped run, not a silent degrade.
      return createResendProvider({ apiKey: env.EMAIL_API_KEY ?? "" });
    case "cf":
      // Cloudflare Email Service (native Workers binding). Fail closed if the
      // SEND_EMAIL binding is missing from wrangler.jsonc. Requires the domain
      // to be onboarded (SPF/DKIM/DMARC) for send() to succeed at runtime.
      return createCfEmailProvider({ SEND_EMAIL: env.SEND_EMAIL });
    default:
      throw new Error(
        `unknown EMAIL_ADAPTER "${adapter}" (expected "log" | "resend" | "cf")`,
      );
  }
}
