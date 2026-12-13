import type { EmailMessage, EmailProvider, EmailResult } from "./types.ts";

/**
 * Resend adapter (spec §11, §14; reference pattern ../clerk).
 *
 *   POST https://api.resend.com/emails  Authorization: Bearer <EMAIL_API_KEY>
 *   body: { from, to, subject, text }   (JSON)
 *   200: { id: "..." }                   (Resend's message id)
 *
 * FAIL CLOSED (§14 non-negotiable): if `EMAIL_ADAPTER=resend` is configured but
 * `EMAIL_API_KEY` is missing or empty, the constructor throws — the dispatcher
 * catches that and surfaces a fail-closed error. The cron handler treats a
 * fail-closed provider as "skip this run, leave watchlists in `watching`" so
 * notifications are never silently dropped.
 *
 * Non-2xx responses return `delivered: false, reason: "error"` with the status
 * surfaced — never thrown. Network/fetch errors are caught and reported the same
 * way so a transient Resend outage degrades the cron to "retry next run" rather
 * than crashing it.
 */

const RESEND_ENDPOINT = "https://api.resend.com/emails";

export interface ResendProviderOptions {
  /** EMAIL_API_KEY (required, fail closed if missing/empty). */
  readonly apiKey: string;
  /** Injectable for tests (defaults to globalThis.fetch — the Worker binding). */
  readonly fetchImpl?: typeof fetch;
}

export function createResendProvider(opts: ResendProviderOptions): EmailProvider {
  if (!opts.apiKey || opts.apiKey.trim().length === 0) {
    // §14 fail-closed: refuse to construct a provider that cannot authenticate.
    // Throwing here lets the dispatcher decide between "log" (silent degrade)
    // and "resend with no key" (operator misconfiguration — must surface).
    throw new Error(
      "resend email adapter selected but EMAIL_API_KEY is missing or empty (fail-closed)",
    );
  }
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as typeof fetch);

  return {
    name: "resend",
    async send(msg: EmailMessage): Promise<EmailResult> {
      const body = {
        from: msg.from,
        to: msg.to,
        subject: msg.subject,
        text: msg.text,
        ...(msg.messageId ? { headers: { "Message-Id": msg.messageId } } : {}),
      };
      try {
        const res = await fetchImpl(RESEND_ENDPOINT, {
          method: "POST",
          headers: {
            authorization: `Bearer ${opts.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          // 4xx/5xx — never throw; let the cron retry next run.
          let snippet = "";
          try {
            snippet = await res.text();
          } catch {
            /* ignore body read failure */
          }
          console.error(
            "email resend: non-2xx",
            res.status,
            msg.messageId ?? "",
            snippet.slice(0, 200),
          );
          return { delivered: false, reason: "error" };
        }
        const json = (await res.json().catch(() => ({}))) as { id?: string };
        const upstreamId = typeof json.id === "string" ? json.id : undefined;
        // exactOptionalPropertyTypes: build conditionally so `upstreamId` is
        // omitted entirely when Resend returned no id, instead of being
        // explicitly set to undefined.
        return upstreamId !== undefined
          ? { delivered: true, reason: "delivered", upstreamId }
          : { delivered: true, reason: "delivered" };
      } catch (err) {
        console.error(
          "email resend: fetch failed",
          msg.messageId ?? "",
          (err as Error | undefined)?.message,
        );
        return { delivered: false, reason: "error" };
      }
    },
  };
}
