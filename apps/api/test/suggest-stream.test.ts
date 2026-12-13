import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { suggestRoute } from "../src/routes/suggest.ts";
import { foldSuggestEvents, type SuggestEvent } from "../src/core/pipeline/events.ts";

/**
 * P2 — /api/suggest/stream contract tests. The stream route must run the
 * IDENTICAL pipeline as the JSON route (same guards, same budgets, same
 * results) and emit a well-ordered NDJSON event stream.
 */

function makeKv(): KVNamespace {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async (key: string, type?: string) => {
      const value = values.get(key) ?? null;
      return type === "json" && value !== null ? JSON.parse(value) : value;
    }),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
  } as unknown as KVNamespace;
}

function mockUpstream() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("turnstile/v0/siteverify")) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url === "https://data.iana.org/rdap/dns.json") {
      return new Response(
        JSON.stringify({ services: [[["com"], ["https://rdap.example/v1"]]] }),
        { status: 200 },
      );
    }
    if (url.startsWith("https://rdap.example/v1/domain/")) {
      return new Response(null, { status: 404 }); // available
    }
    // Enrichment / research probes fail fast — fail-soft by design.
    return new Response(null, { status: 503 });
  });
}

function makeEnv(): Env {
  return {
    AVAILABILITY_PROVIDER: "rdap",
    TURNSTILE_SECRET: "secret",
    CACHE: makeKv(),
    AI: {
      run: vi.fn(async () => ({
        response: JSON.stringify({ names: [{ name: "namera", brandability: 8 }] }),
      })),
    },
  } as unknown as Env;
}

const REQUEST_BODY = {
  idea: "a naming assistant for independent software builders",
  constraints: { tlds: ["com"], count: 1 },
  turnstileToken: "token",
};

async function postStream(env: Env) {
  return suggestRoute.request("http://example.com/api/suggest/stream", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(REQUEST_BODY),
  }, env);
}

async function postJson(env: Env) {
  return suggestRoute.request("http://example.com/api/suggest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(REQUEST_BODY),
  }, env);
}

describe("POST /api/suggest/stream (P2)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("emits an ordered NDJSON event stream ending in results + done", async () => {
    mockUpstream();
    const res = await postStream(makeEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");

    const text = await res.text();
    const events = text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as SuggestEvent);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("status");
    expect(events).toContainEqual(expect.objectContaining({ type: "meta" }));
    expect(types).toContain("rows");
    expect(types).toContain("results");
    expect(types[types.length - 1]).toBe("done");

    // Progress events precede the authoritative results event.
    expect(types.indexOf("rows")).toBeLessThan(types.indexOf("results"));

    const resultsEvent = events.find((e) => e.type === "results") as {
      results: { name: string; tlds: { available: boolean | null }[] }[];
    };
    expect(resultsEvent.results).toHaveLength(1);
    expect(resultsEvent.results[0]!.name).toBe("namera");
    expect(resultsEvent.results[0]!.tlds[0]!.available).toBe(true);
  });

  it("folds to the byte-equivalent SuggestResponse of the JSON route", async () => {
    mockUpstream();
    const env = makeEnv();
    const streamRes = await postStream(env);
    const jsonRes = await postJson(makeEnv());

    const text = await streamRes.text();
    const events = text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as SuggestEvent);
    const folded = foldSuggestEvents(events);
    const json = (await jsonRes.json()) as Record<string, unknown>;

    // searchId is per-request random; compare everything else.
    const { searchId: _streamId, ...streamRest } = folded as Record<string, unknown>;
    const { searchId: _jsonId, ...jsonRest } = json;
    expect(streamRest).toEqual(jsonRest);
  });

  it("keeps pre-pipeline guards as plain JSON errors (TURNSTILE_REQUIRED)", async () => {
    const env = makeEnv();
    const res = await suggestRoute.request("http://example.com/api/suggest/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idea: "an idea that is long enough", constraints: {} }),
    }, env);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("TURNSTILE_REQUIRED");
  });

  it.each(["/api/suggest", "/api/suggest/stream"])("permits tokenless local dev on %s only with an explicit binding override", async (path) => {
    mockUpstream();
    const env = makeEnv();
    env.TURNSTILE_ENABLED = "false";
    const { turnstileToken: _token, ...body } = REQUEST_BODY;
    const res = await suggestRoute.request(`http://localhost:8787${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }, env);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("namera");
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([url]) => String(url).includes("siteverify"))).toBe(false);
  });

  it("does not trust a localhost Origin as permission to skip Turnstile", async () => {
    const res = await suggestRoute.request("https://example.workers.dev/api/suggest/stream", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:3000" },
      body: JSON.stringify({ idea: REQUEST_BODY.idea }),
    }, makeEnv());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "TURNSTILE_REQUIRED" } });
  });

  it("surfaces pipeline failures as a terminal error event", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("turnstile/v0/siteverify")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(null, { status: 503 });
    });
    const env = makeEnv();
    const res = await postStream(env);
    expect(res.status).toBe(200); // stream already started
    const text = await res.text();
    const events = text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as SuggestEvent);
    const last = events[events.length - 1]!;
    expect(last.type).toBe("error");
    if (last.type === "error") {
      expect(last.code).toBe("NAMEGEN_FAILED");
      expect(last.status).toBe(502);
    }
  });
});
