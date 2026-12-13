import type { EmailMessage, EmailProvider, EmailResult } from "./types.ts";

/**
 * Default `EMAIL_ADAPTER` for local dev / staging without a Resend key. Writes
 * the full message to console.log so an operator can see what WOULD have been
 * sent, but does NOT deliver anything — `delivered: false, reason: "log"` is
 * the cron's signal to leave the watchlist in `watching` status so a real
 * adapter (when configured) gets a chance to actually send it.
 *
 * This is the "no secrets / no paid calls" path: no EMAIL_API_KEY is required,
 * no network is touched, and the watchlist transition is never persisted. That
 * makes it safe to run the cron against staging without spamming real inboxes.
 */
export const logEmailProvider: EmailProvider = {
  name: "log",
  async send(msg: EmailMessage): Promise<EmailResult> {
    // Single JSON line so it parses cleanly in `wrangler tail`. The recipient is
    // user PII (a customer's watched-domain owner address in staging/prod), so
    // never log it verbatim — log only a masked form so an operator can confirm
    // delivery routing without leaking the address into tail/log streams.
    console.log(
      JSON.stringify({
        prefix: "email-log-adapter",
        from: msg.from,
        to: maskRecipient(msg.to),
        subject: msg.subject,
        text: msg.text,
        messageId: msg.messageId,
      }),
    );
    return { delivered: false, reason: "log" };
  },
};

/** Mask an email recipient for logging: `r***@example.com`. */
function maskRecipient(to: string): string {
  const at = to.lastIndexOf("@");
  if (at <= 0) return "***";
  const local = to.slice(0, at);
  const domain = to.slice(at);
  const head = local.slice(0, 1);
  return `${head || "x"}***${domain}`;
}
