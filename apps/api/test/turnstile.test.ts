import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { verifyTurnstileToken } from "../src/lib/turnstile.ts";

/** We mock the global `fetch` (Workers runtime) — no network in tests. */
function mockFetch(impl: (input: URL | RequestInfo, init?: RequestInit) => Promise<Response> | Response) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(impl as never);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("verifyTurnstileToken", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns true when Cloudflare reports success", async () => {
    const fetchMock = mockFetch(async () => jsonResponse({ success: true }));
    const result = await verifyTurnstileToken("tok", "secret");
    expect(result).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    const body = (init?.body as URLSearchParams).toString();
    expect(body).toContain("secret=secret");
    expect(body).toContain("response=tok");
  });

  it("forwards remoteip when provided", async () => {
    const fetchMock = mockFetch(async () => jsonResponse({ success: true }));
    await verifyTurnstileToken("tok", "secret", "203.0.113.7");
    const body = (fetchMock.mock.calls[0]![1]!.body as URLSearchParams).toString();
    expect(body).toContain("remoteip=203.0.113.7");
  });

  it("omits remoteip when not provided", async () => {
    const fetchMock = mockFetch(async () => jsonResponse({ success: true }));
    await verifyTurnstileToken("tok", "secret");
    const body = (fetchMock.mock.calls[0]![1]!.body as URLSearchParams).toString();
    expect(body).not.toContain("remoteip");
  });

  it("returns false when success is false", async () => {
    mockFetch(async () =>
      jsonResponse({ success: false, "error-codes": ["invalid-input-response"] }),
    );
    expect(await verifyTurnstileToken("tok", "secret")).toBe(false);
  });

  it("fails closed on non-OK HTTP status", async () => {
    mockFetch(async () => jsonResponse({}, 500));
    expect(await verifyTurnstileToken("tok", "secret")).toBe(false);
  });

  it("fails closed when fetch throws", async () => {
    mockFetch(async () => {
      throw new Error("network down");
    });
    expect(await verifyTurnstileToken("tok", "secret")).toBe(false);
  });

  it("fails closed on malformed JSON", async () => {
    mockFetch(async () =>
      new Response("not json", { status: 200 }),
    );
    expect(await verifyTurnstileToken("tok", "secret")).toBe(false);
  });

  it("returns false without calling fetch when token or secret is empty", async () => {
    const fetchMock = mockFetch(async () => jsonResponse({ success: true }));
    expect(await verifyTurnstileToken("", "secret")).toBe(false);
    expect(await verifyTurnstileToken("tok", "")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts to the Cloudflare siteverify URL", async () => {
    const fetchMock = mockFetch(async () => jsonResponse({ success: true }));
    await verifyTurnstileToken("tok", "secret");
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
  });
});
