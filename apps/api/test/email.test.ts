import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  getEmailProvider,
  logEmailProvider,
  createResendProvider,
  type EmailMessage,
} from "../src/core/email/index.ts";

/**
 * M3.7 email adapter (apps/api/src/core/email/).
 *
 * Three surfaces:
 *   1. logEmailProvider — default adapter; writes to console, reports
 *      `delivered: false, reason: "log"` (so the cron never persists a
 *      transition under a log adapter — no false "we notified them").
 *   2. createResendProvider — POSTs to api.resend.com/emails Bearer EMAIL_API_KEY.
 *      Happy path returns delivered:true with the upstream id; non-2xx and
 *      network failures degrade to delivered:false (never thrown). FAILS CLOSED
 *      in the constructor on a missing/empty key (§14).
 *   3. getEmailProvider dispatcher — selects by EMAIL_ADAPTER env; throws on
 *      an unknown adapter name (no silent default-on-typo).
 */

const sampleMsg: EmailMessage = {
  from: "Domain Idea Agent <notify@example.com>",
  to: "owner@example.com",
  subject: "example.com is available to register",
  text: "Body text here.",
  messageId: "watch:wl_test:available",
};

describe("logEmailProvider", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("writes the message as JSON to console.log and reports delivered:false, reason:log", async () => {
    const result = await logEmailProvider.send(sampleMsg);

    expect(result).toEqual({ delivered: false, reason: "log" });
    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = String(logSpy.mock.calls[0]?.[0]);
    const parsed = JSON.parse(line);
    expect(parsed.prefix).toBe("email-log-adapter");
    // Recipient is user PII — the log adapter masks it (r***@host), never raw.
    expect(parsed.to).toBe("o***@example.com");
    expect(parsed.to).not.toBe(sampleMsg.to);
    expect(parsed.subject).toBe(sampleMsg.subject);
    expect(parsed.messageId).toBe(sampleMsg.messageId);
    // Never log an email "raw" without the prefix.
    expect(parsed.from).toBe(sampleMsg.from);
  });
});

describe("createResendProvider — fail-closed (§14)", () => {
  it("throws on a missing EMAIL_API_KEY", () => {
    expect(() => createResendProvider({ apiKey: "" })).toThrow(/EMAIL_API_KEY/);
  });

  it("throws on a whitespace-only EMAIL_API_KEY", () => {
    expect(() => createResendProvider({ apiKey: "   " })).toThrow(/EMAIL_API_KEY/);
  });
});

describe("createResendProvider — send()", () => {
  it("happy path: POSTs Bearer + JSON body, returns delivered:true with upstream id", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ id: "re_abc123" }), { status: 200 }),
    ) as unknown as typeof fetch;
    const provider = createResendProvider({
      apiKey: "test-key",
      fetchImpl,
    });

    const result = await provider.send(sampleMsg);

    expect(result).toEqual({
      delivered: true,
      reason: "delivered",
      upstreamId: "re_abc123",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const calls = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const [url, init] = calls[0]! as [string, RequestInit];
    expect(String(url)).toBe("https://api.resend.com/emails");
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer test-key");
    expect(headers["content-type"]).toBe("application/json");
    const body = JSON.parse(String(init?.body));
    expect(body.from).toBe(sampleMsg.from);
    expect(body.to).toBe(sampleMsg.to);
    expect(body.subject).toBe(sampleMsg.subject);
    expect(body.text).toBe(sampleMsg.text);
    // Idempotency key is forwarded as a Message-Id header.
    expect(body.headers["Message-Id"]).toBe(sampleMsg.messageId);
  });

  it("happy path without messageId: body has no headers field", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ id: "re_xyz" }), { status: 200 }),
    ) as unknown as typeof fetch;
    const provider = createResendProvider({
      apiKey: "k",
      fetchImpl,
    });
    // exactOptionalPropertyTypes: omit the field rather than set it to undefined.
    const { messageId: _omit, ...noId } = sampleMsg;
    void _omit;
    const result = await provider.send(noId);
    expect(result.delivered).toBe(true);
    const calls = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const init = calls[0]?.[1] as RequestInit | undefined;
    const body = JSON.parse(String(init?.body));
    expect(body.headers).toBeUndefined();
  });

  it("4xx response: returns delivered:false, reason:error (never throws)", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: "bad recipient" }), { status: 422 }),
    ) as unknown as typeof fetch;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = createResendProvider({ apiKey: "k", fetchImpl });
    const result = await provider.send(sampleMsg);
    expect(result).toEqual({ delivered: false, reason: "error" });
    expect(errSpy).toHaveBeenCalled();
  });

  it("5xx response: returns delivered:false, reason:error", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response("upstream down", { status: 503 }),
    ) as unknown as typeof fetch;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = createResendProvider({ apiKey: "k", fetchImpl });
    const result = await provider.send(sampleMsg);
    expect(result).toEqual({ delivered: false, reason: "error" });
  });

  it("network failure (fetch rejects): returns delivered:false, reason:error", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = createResendProvider({ apiKey: "k", fetchImpl });
    const result = await provider.send(sampleMsg);
    expect(result).toEqual({ delivered: false, reason: "error" });
  });

  it("non-JSON 200 body: still reports delivered:true (id optional)", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response("not json", { status: 200 }),
    ) as unknown as typeof fetch;
    const provider = createResendProvider({ apiKey: "k", fetchImpl });
    const result = await provider.send(sampleMsg);
    expect(result.delivered).toBe(true);
    expect(result.reason).toBe("delivered");
    expect(result.upstreamId).toBeUndefined();
  });
});

describe("getEmailProvider dispatcher", () => {
  it("defaults to log when EMAIL_ADAPTER is absent", () => {
    const p = getEmailProvider({});
    expect(p.name).toBe("log");
  });

  it("returns the log adapter for EMAIL_ADAPTER='log' (any case)", () => {
    expect(getEmailProvider({ EMAIL_ADAPTER: "log" }).name).toBe("log");
    expect(getEmailProvider({ EMAIL_ADAPTER: "LOG" }).name).toBe("log");
  });

  it("returns the resend adapter when EMAIL_ADAPTER='resend' AND key present", () => {
    expect(getEmailProvider({ EMAIL_ADAPTER: "resend", EMAIL_API_KEY: "k" }).name).toBe(
      "resend",
    );
  });

  it("FAILS CLOSED: EMAIL_ADAPTER='resend' without EMAIL_API_KEY throws (§14)", () => {
    expect(() => getEmailProvider({ EMAIL_ADAPTER: "resend" })).toThrow(/EMAIL_API_KEY/);
    expect(() => getEmailProvider({ EMAIL_ADAPTER: "resend", EMAIL_API_KEY: "" })).toThrow(
      /EMAIL_API_KEY/,
    );
  });

  it("throws on an unknown EMAIL_ADAPTER (no silent default-on-typo)", () => {
    expect(() => getEmailProvider({ EMAIL_ADAPTER: "ses" })).toThrow(/unknown EMAIL_ADAPTER/);
    expect(() => getEmailProvider({ EMAIL_ADAPTER: "sendgrid" })).toThrow(
      /unknown EMAIL_ADAPTER/,
    );
  });
});
