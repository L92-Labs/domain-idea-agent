import type { EmailMessage, EmailProvider, EmailResult } from "./types.ts";

/**
 * Cloudflare Email Service adapter (binding: `SEND_EMAIL`).
 *
 * Uses the native Workers `send_email` binding — no API key, no external HTTP
 * call, 100% Cloudflare runtime (§14). The domain must be onboarded in the
 * Cloudflare dashboard (Compute > Email Service > Email Sending) with SPF/DKIM/
 * DMARC DNS records before `send()` succeeds.
 *
 * The binding is declared in wrangler.jsonc:
 *   "send_email": [{ "name": "SEND_EMAIL", "remote": true }]
 *
 * The `send()` method returns `{ messageId }` on success. On any error (domain
 * not onboarded, invalid address, rate limit), it rejects — we catch + return
 * `delivered: false, reason: "error"` (never throws; the cron relies on this).
 */
export function createCfEmailProvider(env: {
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
  if (!env.SEND_EMAIL) {
    throw new Error(
      "EMAIL_ADAPTER=cf but the SEND_EMAIL binding is missing from wrangler.jsonc (fail-closed, §14)",
    );
  }
  return {
    name: "cf",
    async send(msg: EmailMessage): Promise<EmailResult> {
      try {
        const res = await env.SEND_EMAIL!.send({
          to: msg.to,
          from: msg.from,
          subject: msg.subject,
          text: msg.text,
        });
        return {
          delivered: true,
          reason: "delivered",
          upstreamId: res.messageId,
        };
      } catch (e) {
        console.error(
          "cf email send failed (code=CF_EMAIL_SEND_ERROR)",
          (e as Error | undefined)?.message,
        );
        return { delivered: false, reason: "error" };
      }
    },
  };
}
