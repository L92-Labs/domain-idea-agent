import { afterEach, describe, expect, it, vi } from "vitest";
import { env as cfEnv } from "cloudflare:test";
import type { Env } from "../src/index.ts";
import { METRIC_PREFIX } from "../src/lib/metrics.ts";
import {
  checkAvailability,
  checkNamespace,
  suggestDomains,
  watchDomain,
} from "../src/mcp/handlers.ts";
import { createUser } from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";

/**
 * M3.8 — the MCP handler metric (apps/api/src/mcp/handlers.ts).
 *
 * Every tool wrapper emits ONE `mcp.tool` line carrying { tool, status, ok,
 * durationMs }. The previous `mcp.suggest` event was REMOVED because it
 * duplicated `mcp.tool` for one tool only — a single canonical event keeps the
 * weekly tail rollup ("how many successful MCP calls landed this week?") a
 * one-grep query. This test pins that contract:
 *
 *   - exactly one mcp.tool per handler call,
 *   - the `tool` field is the canonical name,
 *   - `ok` matches isError (false on a 2xx, true on a 4xx/5xx),
 *   - durationMs is a non-negative integer,
 *   - NO `mcp.suggest` event is emitted (the duplicate was removed).
 *
 * The M3 exit gate is "weekly successful MCP calls can be measured" — the
 * weekly tail query doc lives in apps/api/METRICS.md.
 */

const miniflareEnv = cfEnv as unknown as Env;
const NOW = 1_700_000_000_000;

interface MetricLine {
  prefix: string;
  v: number;
  event: string;
  ts: string;
  [k: string]: unknown;
}

function captureMetrics(): { lines: MetricLine[]; restore: () => void } {
  const lines: MetricLine[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
    const raw = typeof args[0] === "string" ? args[0] : JSON.stringify(args[0]);
    try {
      const parsed = JSON.parse(raw) as MetricLine;
      if (parsed?.prefix === METRIC_PREFIX) lines.push(parsed);
    } catch {
      /* ignore non-metric lines */
    }
  });
  return { lines, restore: () => spy.mockRestore() };
}

function mockFetch() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url === "https://data.iana.org/rdap/dns.json") {
      return new Response(
        JSON.stringify({ services: [[["com"], ["https://rdap.example/v1"]]] }),
        { status: 200 },
      );
    }
    if (url.startsWith("https://rdap.example/v1/domain/")) {
      return new Response(null, { status: 404 });
    }
    return new Response(null, { status: 503 });
  });
}

async function seedUser(opts: { id: string; email: string; tier: string }) {
  const mat = await generateApiKey();
  await createUser(miniflareEnv.DB, {
    id: opts.id,
    email: opts.email,
    api_key_hash: mat.keyHash,
    api_key_prefix: mat.keyPrefix,
    tier: opts.tier,
    created_at: NOW,
  });
  return mat.rawKey;
}

function buildTestEnv(): Env {
  return {
    CACHE: miniflareEnv.CACHE,
    DB: miniflareEnv.DB,
    RATE_LIMITER: miniflareEnv.RATE_LIMITER,
    MCP_OBJECT: miniflareEnv.MCP_OBJECT,
    AI: {
      run: vi.fn(async () => ({
        response: JSON.stringify({
          names: [{ name: "namera", brandability: 8 }],
          crossLanguageCollision: "none",
        }),
      })),
    } as unknown as Ai,
    AVAILABILITY_PROVIDER: "rdap",
  } as Env;
}

describe("MCP handlers — mcp.tool metric", () => {
  afterEach(() => vi.restoreAllMocks());

  it("suggest_domains emits exactly one mcp.tool with tool/status/ok/durationMs on success", async () => {
    mockFetch();
    const rawKey = await seedUser({ id: "u_m1", email: "m1@example.com", tier: "free" });
    const env = buildTestEnv();
    const cap = captureMetrics();
    const out = await suggestDomains(env, `Bearer ${rawKey}`, {
      idea: "a naming assistant",
      tlds: ["com"],
      count: 1,
    });
    cap.restore();

    expect(out.isError).toBeFalsy();
    const lines = cap.lines.filter((l) => l.event === "mcp.tool");
    expect(lines.length, "exactly one mcp.tool per call").toBe(1);
    expect(lines[0]!.tool).toBe("suggest_domains");
    expect(lines[0]!.ok).toBe(true);
    expect(lines[0]!.status).toBe(200);
    expect(typeof lines[0]!.durationMs).toBe("number");
    expect(Number.isInteger(lines[0]!.durationMs)).toBe(true);
    expect((lines[0]!.durationMs as number) >= 0).toBe(true);
  });

  it("check_availability emits mcp.tool with tool='check_availability'", async () => {
    mockFetch();
    const rawKey = await seedUser({ id: "u_m2", email: "m2@example.com", tier: "free" });
    const env = buildTestEnv();
    const cap = captureMetrics();
    await checkAvailability(env, `Bearer ${rawKey}`, { names: ["namera.com"] });
    cap.restore();

    const lines = cap.lines.filter((l) => l.event === "mcp.tool");
    expect(lines.length).toBe(1);
    expect(lines[0]!.tool).toBe("check_availability");
    expect(lines[0]!.ok).toBe(true);
  });

  it("check_namespace emits mcp.tool with tool='check_namespace'", async () => {
    mockFetch();
    const rawKey = await seedUser({ id: "u_m3", email: "m3@example.com", tier: "free" });
    const env = buildTestEnv();
    const cap = captureMetrics();
    await checkNamespace(env, `Bearer ${rawKey}`, { name: "namera" });
    cap.restore();
    const line = cap.lines.find((l) => l.event === "mcp.tool");
    expect(line!.tool).toBe("check_namespace");
  });

  it("watch_domain emits mcp.tool with tool='watch_domain'", async () => {
    mockFetch();
    const rawKey = await seedUser({ id: "u_m4", email: "m4@example.com", tier: "free" });
    const env = buildTestEnv();
    const cap = captureMetrics();
    await watchDomain(env, `Bearer ${rawKey}`, { domain: "namera-m4.com" });
    cap.restore();
    const line = cap.lines.find((l) => l.event === "mcp.tool");
    expect(line!.tool).toBe("watch_domain");
  });

  it("marks ok=false on a Pro-gate 403 (suggest professional with a free key)", async () => {
    mockFetch();
    const rawKey = await seedUser({ id: "u_m5", email: "m5@example.com", tier: "free" });
    const env = buildTestEnv();
    const cap = captureMetrics();
    const out = await suggestDomains(env, `Bearer ${rawKey}`, {
      idea: "a naming assistant",
      searchMode: "professional",
    });
    cap.restore();
    expect(out.isError).toBe(true);
    const line = cap.lines.find((l) => l.event === "mcp.tool");
    expect(line!.ok).toBe(false);
    expect(line!.status).toBe(403);
  });

  it("does NOT emit the legacy mcp.suggest event (duplicate was removed)", async () => {
    mockFetch();
    const rawKey = await seedUser({ id: "u_m6", email: "m6@example.com", tier: "free" });
    const env = buildTestEnv();
    const cap = captureMetrics();
    await suggestDomains(env, `Bearer ${rawKey}`, {
      idea: "a naming assistant",
      tlds: ["com"],
      count: 1,
    });
    cap.restore();
    const legacy = cap.lines.filter((l) => l.event === "mcp.suggest");
    expect(legacy.length, "mcp.suggest no longer emitted").toBe(0);
  });
});
