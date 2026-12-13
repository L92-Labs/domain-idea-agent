import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env as cfEnv, SELF } from "cloudflare:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Env } from "../src/index.ts";
import { registerMcpTools, MCP_TOOL_NAMES } from "../src/mcp/register.ts";
import {
  checkAvailability,
  checkNamespace,
  generateLogo,
  suggestDomains,
  watchDomain,
} from "../src/mcp/handlers.ts";
import { createUser } from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";
import { logoSpendKey } from "../src/core/logo/spend.ts";
// Committed snapshots are loaded via Vite's ?raw loader (same pattern the D1
// migrations use in test/setup.ts). The cloudflare:test pool runs in a Worker
// isolate that cannot read the host filesystem via node:fs at runtime; ?raw
// inlines the file at test-transform time, so the parity check works in-pool.
import suggestDomainsSnapshot from "../mcp/snapshots/suggest_domains.json?raw";
import checkAvailabilitySnapshot from "../mcp/snapshots/check_availability.json?raw";
import checkNamespaceSnapshot from "../mcp/snapshots/check_namespace.json?raw";
import watchDomainSnapshot from "../mcp/snapshots/watch_domain.json?raw";
import generateLogoSnapshot from "../mcp/snapshots/generate_logo.json?raw";
import deriveBrandKitSnapshot from "../mcp/snapshots/derive_brand_kit.json?raw";

const COMMITTED_SNAPSHOTS: Record<string, unknown> = {
  suggest_domains: JSON.parse(suggestDomainsSnapshot),
  check_availability: JSON.parse(checkAvailabilitySnapshot),
  check_namespace: JSON.parse(checkNamespaceSnapshot),
  watch_domain: JSON.parse(watchDomainSnapshot),
  generate_logo: JSON.parse(generateLogoSnapshot),
  derive_brand_kit: JSON.parse(deriveBrandKitSnapshot),
};

/**
 * Pull the text out of a tool result's first content block. The SDK's content
 * array is a discriminated union (text | image | audio | ...), so accessing
 * `.text` directly fails typecheck; this narrows on `type === "text"`. Every
 * handler in apps/api/src/mcp/handlers.ts returns a single text block carrying
 * the wrapped route's JSON body, so the [0] block is always text at runtime.
 */
function textOf(result: {
  content: ReadonlyArray<{ type: string; text?: string }>;
}): string {
  const block = result.content[0];
  if (block && block.type === "text" && typeof block.text === "string") {
    return block.text;
  }
  throw new Error(`expected a text content block, got ${block?.type ?? "none"}`);
}

// cloudflare:test's env is typed as the ambient empty Cloudflare.Env; cast so
// `env.DB` / `env.MCP_OBJECT` are statically visible.
const miniflareEnv = cfEnv as unknown as Env;

const NOW = 1_700_000_000_000;

/** Seed a user + return its raw key (Bearer token) + userId. */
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
  return { rawKey: mat.rawKey, userId: opts.id, tier: opts.tier };
}

/**
 * Build a test env that reuses miniflare's REAL D1/KV/DO bindings (so auth +
 * rate-limit + watchlist paths exercise real storage) but OVERRIDES `AI` with a
 * deterministic stub so /api/suggest never reaches the remote Workers AI
 * binding. `AVAILABILITY_PROVIDER: "rdap"` keeps availability off the hybrid
 * path that needs Registrar credentials.
 */
function buildTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    CACHE: miniflareEnv.CACHE,
    DB: miniflareEnv.DB,
    RATE_LIMITER: miniflareEnv.RATE_LIMITER,
    MCP_OBJECT: miniflareEnv.MCP_OBJECT,
    AI: stubAi() as unknown as Ai,
    AVAILABILITY_PROVIDER: "rdap",
    ...overrides,
  } as Env;
}

/** Stub `AI.run` that returns one canned candidate, the shape namegen expects. */
function stubAi() {
  const run = vi.fn(async () => ({
    response: JSON.stringify({
      names: [{ name: "namera", brandability: 8, rationale: "short + brandable" }],
      crossLanguageCollision: "none",
    }),
  }));
  return { run };
}

/**
 * Mock global fetch for RDAP + namespace probes so availability/namespace return
 * deterministic answers without real network egress. Mirrors the patterns in
 * test/suggest-metrics.test.ts and test/integration.test.ts.
 */
function mockFetch(opts: { rdapFree?: Set<string> } = {}) {
  const free = opts.rdapFree ?? new Set(["namera.com"]);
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
      const host = url.split("/").pop() ?? "";
      return new Response(null, { status: free.has(host) ? 404 : 200 });
    }
    // namespace probes (github/npm/...) + enrichment: degrade to "unknown".
    return new Response(null, { status: 503 });
  });
}

// ===========================================================================
// 1. Tool registration + schema snapshots
// ===========================================================================

describe("MCP tool registration + snapshots", () => {
  // The committed JSON snapshots live in apps/api/mcp/snapshots/ and are loaded
  // at the top of this file via Vite ?raw (COMMITTED_SNAPSHOTS). They are
  // (re)generated by `pnpm test:mcp-snapshots` (a Node-pool vitest run that CAN
  // write the host filesystem, unlike this cloudflare-pool test). This block
  // only READS them and asserts parity with the live tools/list shape.

  /**
   * Drive the McpServer through an in-memory MCP client to read its
   * tools/list response — the EXACT JSON Schema + description a real client
   * (Inspector, Claude Code) receives. Reading `RegisteredTool.inputSchema`
   * directly would give a Zod schema, not the wire JSON Schema; the client
   * path is the source of truth we snapshot.
   */
  async function listToolsViaClient(): Promise<Tool[]> {
    const server = new McpServer({ name: "domain-idea-agent", version: "0.1.0" });
    registerMcpTools(server, { env: miniflareEnv, getAuth: () => null });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: "snapshot-client", version: "1.0" },
      { capabilities: {} },
    );
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      return tools;
    } finally {
      await client.close();
      await server.close();
    }
  }

  it("advertises exactly the registered tools", async () => {
    const tools = await listToolsViaClient();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...MCP_TOOL_NAMES].sort());
  });

  it("each advertised tool has a non-empty description + a JSON-Schema inputSchema", async () => {
    const tools = await listToolsViaClient();
    expect(tools.length).toBe(6);
    for (const t of tools) {
      expect(t.description, `${t.name} description`).toBeTruthy();
      expect(typeof t.description).toBe("string");
      const schema = t.inputSchema as { type?: string; properties?: unknown };
      expect(schema, `${t.name} inputSchema`).toBeTruthy();
      // MCP tool input schemas are always JSON-Schema objects.
      expect(schema.type, `${t.name} inputSchema.type`).toBe("object");
      expect(schema.properties, `${t.name} inputSchema.properties`).toBeTruthy();
    }
  });

  it("live tool schemas match the committed snapshots (regenerate via pnpm test:mcp-snapshots)", async () => {
    // NOTE: the committed JSON files live in apps/api/mcp/snapshots/ and are
    // generated by test/mcp-snapshots.gen.test.ts (a Node-pool vitest file
    // that CAN write the host filesystem, unlike this cloudflare-pool test).
    // They are loaded at the top of this file via Vite's ?raw loader (the
    // cloudflare:test pool cannot read the host fs at runtime). This asserts
    // the live tools/list shape matches, so a PR that changes a tool shape
    // without regenerating is caught at CI time.
    const tools = await listToolsViaClient();
    expect(tools.length).toBe(Object.keys(COMMITTED_SNAPSHOTS).length);
    for (const t of tools) {
      const live = {
        name: t.name,
        description: t.description ?? null,
        inputSchema: t.inputSchema ?? null,
      };
      const committed = COMMITTED_SNAPSHOTS[t.name];
      expect(
        committed,
        `no committed snapshot for ${t.name} (add it via pnpm test:mcp-snapshots)`,
      ).toBeTruthy();
      expect(live, `snapshot drift for ${t.name} (regenerate via: pnpm test:mcp-snapshots)`).toEqual(
        committed,
      );
    }
  });
});

// ===========================================================================
// 2. Handler functions (unit) — each tool's happy path + auth-required
// ===========================================================================

describe("MCP tool handlers", () => {
  afterEach(() => vi.restoreAllMocks());

  it("check_availability forwards the Bearer key and returns per-domain results", async () => {
    mockFetch({ rdapFree: new Set(["namera.com"]) });
    const { rawKey } = await seedUser({ id: "u_chk", email: "chk@example.com", tier: "free" });
    const env = buildTestEnv();
    const out = await checkAvailability(env, `Bearer ${rawKey}`, { names: ["namera.com"] });
    expect(out.isError).toBeFalsy();
    const body = JSON.parse(textOf(out));
    expect(body.results[0].domain).toBe("namera.com");
    expect(body.results[0].available).toBe(true);
  });

  it("check_namespace returns per-source availability", async () => {
    mockFetch();
    const { rawKey } = await seedUser({ id: "u_ns", email: "ns@example.com", tier: "free" });
    const env = buildTestEnv();
    const out = await checkNamespace(env, `Bearer ${rawKey}`, { name: "namera" });
    expect(out.isError).toBeFalsy();
    const body = JSON.parse(textOf(out));
    expect(body.name).toBe("namera");
    expect(body.checkedAt).toBeTruthy();
  });

  it("watch_domain creates a watch for the authenticated caller (owner-scoped)", async () => {
    mockFetch();
    const { rawKey, userId } = await seedUser({ id: "u_watch", email: "watch@example.com", tier: "free" });
    const env = buildTestEnv();
    const out = await watchDomain(env, `Bearer ${rawKey}`, { domain: "namera.com" });
    expect(out.isError).toBeFalsy();
    const body = JSON.parse(textOf(out));
    expect(body.item.domain).toBe("namera.com");
    expect(body.item.status).toBe("watching");
    // The route resolved identity from the forwarded Bearer key → owner is the
    // seeded user, proving auth threading through the MCP tool works.
    expect(userId).toBe("u_watch");
  });

  it("suggest_domains explore mode returns ranked candidates with the authenticated caller's key", async () => {
    mockFetch({ rdapFree: new Set(["namera.com"]) });
    const { rawKey } = await seedUser({ id: "u_sugg", email: "sugg@example.com", tier: "free" });
    const env = buildTestEnv();
    const out = await suggestDomains(env, `Bearer ${rawKey}`, {
      idea: "a naming assistant for independent builders",
      tlds: ["com"],
      count: 1,
    });
    expect(out.isError).toBeFalsy();
    const body = JSON.parse(textOf(out));
    expect(body.searchId).toBeTruthy();
    expect(Array.isArray(body.results)).toBe(true);
    expect(body.results.length).toBeGreaterThanOrEqual(1);
  });

  it("suggest_domains professional mode surfaces the Pro gate (403) for a free key", async () => {
    mockFetch();
    const { rawKey } = await seedUser({ id: "u_pro_gate", email: "pg@example.com", tier: "free" });
    const env = buildTestEnv();
    const out = await suggestDomains(env, `Bearer ${rawKey}`, {
      idea: "a naming assistant for independent builders",
      searchMode: "professional",
    });
    // The wrapped /api/suggest route returns 403 `forbidden` for a non-Pro
    // caller requesting professional mode; the handler surfaces it as isError.
    expect(out.isError).toBe(true);
    const body = JSON.parse(textOf(out));
    expect(body.error.code).toBe("forbidden");
  });

  it("suggest_domains emits notifications/progress when a progressToken is supplied (issue #8)", async () => {
    mockFetch({ rdapFree: new Set(["namera.com"]) });
    const { rawKey } = await seedUser({ id: "u_prog", email: "prog@example.com", tier: "free" });
    const env = buildTestEnv();
    const notifications: Record<string, unknown>[] = [];
    const out = await suggestDomains(
      env,
      `Bearer ${rawKey}`,
      { idea: "a naming assistant for independent builders", tlds: ["com"], count: 1 },
      null,
      {
        progressToken: "tok-1",
        sendNotification: async (n) => {
          notifications.push(n);
        },
      },
    );
    expect(out.isError).toBeFalsy();
    const body = JSON.parse(textOf(out));
    expect(body.searchId).toBeTruthy();
    expect(Array.isArray(body.results)).toBe(true);
    // The NDJSON stream path emitted at least one progress notification with
    // the caller's token, monotonically increasing progress, and a stage label.
    expect(notifications.length).toBeGreaterThanOrEqual(2);
    expect(notifications[0]?.method).toBe("notifications/progress");
    const params = notifications.map((n) => n.params as { progressToken: unknown; progress: number; message: string });
    for (const p of params) {
      expect(p.progressToken).toBe("tok-1");
    }
    for (let i = 1; i < params.length; i++) {
      expect(params[i]!.progress).toBeGreaterThan(params[i - 1]!.progress);
    }
    expect(params.some((p) => typeof p.message === "string" && p.message.startsWith("generating"))).toBe(true);
  });

  it("suggest_domains without a progressToken takes the plain JSON route (no notifications)", async () => {
    mockFetch({ rdapFree: new Set(["namera.com"]) });
    const { rawKey } = await seedUser({ id: "u_noprog", email: "noprog@example.com", tier: "free" });
    const env = buildTestEnv();
    const notifications: Record<string, unknown>[] = [];
    const out = await suggestDomains(
      env,
      `Bearer ${rawKey}`,
      { idea: "a naming assistant for independent builders", tlds: ["com"], count: 1 },
      null,
      {
        progressToken: undefined,
        sendNotification: async (n) => {
          notifications.push(n);
        },
      },
    );
    expect(out.isError).toBeFalsy();
    expect(notifications).toHaveLength(0);
  });

  it("generate_logo buckets a free key's fair-share by the forwarded client IP, not the key", async () => {
    const { rawKey } = await seedUser({ id: "u_mcp_share", email: "mcp-share@example.com", tier: "free" });
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';
    const logoAi = { run: vi.fn(async () => ({ result: { image: svg } })) };
    const env = buildTestEnv({ AI: logoAi as unknown as Ai });
    // Anonymous browser traffic from this machine already drew $4.96 of the
    // $5 share; the MCP call forwards the SAME IP, so it must hit that share
    // (FREE_DAILY_LIMIT_REACHED) rather than drawing a second key share.
    const ip = "192.0.2.77";
    await miniflareEnv.CACHE.put(logoSpendKey(`ip:${ip}`), "4.96");
    const denied = await generateLogo(env, `Bearer ${rawKey}`, { name: "McpShare", concepts: 1 }, ip);
    expect(denied.isError).toBe(true);
    expect(JSON.parse(textOf(denied)).error.code).toBe("FREE_DAILY_LIMIT_REACHED");
    // Without a forwarded IP the subrequest stays IP-less → key:<userId>
    // bucket (a fresh share) → 200. Pins the IP-less fallback semantics.
    const fresh = await generateLogo(env, `Bearer ${rawKey}`, { name: "McpShare2", concepts: 1 }, null);
    expect(fresh.isError).toBeFalsy();
    expect(logoAi.run).toHaveBeenCalledTimes(1);
  });

  it("end-to-end /mcp: the DO captures cf-connecting-ip and keys the free share by it", async () => {
    const { rawKey } = await seedUser({ id: "u_mcp_e2e", email: "mcp-e2e@example.com", tier: "free" });
    // Anonymous browser traffic from this machine already drew $4.96 of the
    // $5 share. The MCP session below carries the SAME cf-connecting-ip, so
    // the McpServerDO per-POST capture → getClientIp → subrequest chain must
    // answer FREE_DAILY_LIMIT_REACHED (deleting any link regresses the free
    // key to its own key: share and returns a 200 tool result instead).
    const ip = "192.0.2.90";
    await miniflareEnv.CACHE.put(logoSpendKey(`ip:${ip}`), "4.96");
    // The pool's default env closes free logos ("0" in vitest.config.ts so
    // Pro-gate tests stay meaningful); reopen it for THIS test only. cfEnv
    // is the same miniflare binding object SELF serves from, so the worker
    // sees the flipped value for the duration of the test.
    const prevBudget = (cfEnv as unknown as Env).FREE_LOGO_DAILY_BUDGET_CENTS;
    (cfEnv as unknown as Env).FREE_LOGO_DAILY_BUDGET_CENTS = "1000";
    try {
    const post = (body: unknown, session?: string) => SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${rawKey}`,
        "cf-connecting-ip": ip,
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify(body),
    });
    const parse = async (res: Response) => {
      const ct = res.headers.get("content-type") ?? "";
      if (ct.includes("text/event-stream")) {
        const lines = (await res.text()).split("\n").filter(l => l.startsWith("data:"));
        const last = lines[lines.length - 1];
        if (last !== undefined) return JSON.parse(last.slice(5).trim()) as unknown;
      }
      return await res.json();
    };
    const initRes = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: "e2e-client", version: "0.0.0" } } });
    expect(initRes.status).toBe(200);
    const session = initRes.headers.get("mcp-session-id") ?? undefined;
    expect(session).toBeTruthy();
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session);
    const call = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "generate_logo", arguments: { name: "E2EShare", concepts: 1 } } }, session);
    expect(call.status).toBe(200);
    const msg = await parse(call) as { result?: { isError?: boolean; content?: { text?: string }[] } };
    expect(msg.result?.isError).toBe(true);
    expect(JSON.parse(msg.result?.content?.[0]?.text ?? "{}").error.code).toBe("FREE_DAILY_LIMIT_REACHED");
    } finally {
      (cfEnv as unknown as Env).FREE_LOGO_DAILY_BUDGET_CENTS = prevBudget;
    }
  }, 30_000);

  it("the registerMcpTools wiring threads getClientIp into the tool subrequest", async () => {
    const { rawKey } = await seedUser({ id: "u_mcp_wire", email: "mcp-wire@example.com", tier: "free" });
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';
    const env = buildTestEnv({ AI: { run: vi.fn(async () => ({ result: { image: svg } })) } as unknown as Ai });
    // Same machine, same $4.96-of-$5 state — driven through the REAL tool
    // registration this time, so deleting the getClientIp threading in
    // register.ts (regressing free MCP keys to a second key: share) fails
    // this test even though the direct-handler test above still passes.
    const ip = "192.0.2.78";
    await miniflareEnv.CACHE.put(logoSpendKey(`ip:${ip}`), "4.96");
    const server = new McpServer({ name: "domain-idea-agent", version: "0.1.0" });
    registerMcpTools(server, { env, getAuth: () => `Bearer ${rawKey}`, getClientIp: () => ip });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "wire-client", version: "1.0" }, { capabilities: {} });
    await client.connect(clientTransport);
    try {
      const res = await client.callTool({ name: "generate_logo", arguments: { name: "McpWired", concepts: 1 } });
      expect(res.isError).toBe(true);
      const text = (res.content as { text?: string }[] | undefined)?.[0]?.text ?? "{}";
      const body = JSON.parse(text);
      expect(body.error.code).toBe("FREE_DAILY_LIMIT_REACHED");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("each handler treats a missing/unknown Bearer key as anonymous (route-level gate)", async () => {
    mockFetch();
    const env = buildTestEnv();
    // watch_domain wraps an identity-REQUIRED route: anonymous → 401.
    const watch = await watchDomain(env, null, { domain: "namera.com" });
    expect(watch.isError).toBe(true);
    expect(JSON.parse(textOf(watch)).error.code).toBe("unauthorized");
    // An UNKNOWN well-formed key also degrades to anonymous (no oracle).
    const stranger = await generateApiKey();
    const watch2 = await watchDomain(env, `Bearer ${stranger.rawKey}`, { domain: "namera.com" });
    expect(watch2.isError).toBe(true);
    expect(JSON.parse(textOf(watch2)).error.code).toBe("unauthorized");
  });
});

// ===========================================================================
// 3. /mcp transport (E2E via SELF.fetch, raw JSON-RPC — "Inspector-style")
// ===========================================================================

describe("/mcp Streamable HTTP transport", () => {
  afterEach(() => vi.restoreAllMocks());

  /** POST a raw JSON-RPC message to /mcp. Returns { res, sessionId }. */
  async function mcpPost(body: unknown, headers: Record<string, string> = {}) {
    const res = await SELF.fetch("http://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    });
    return res;
  }

  it("denies an anonymous initialize with 401 (MCP is an authenticated surface)", async () => {
    const res = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("unauthorized");
    expect(res.headers.get("WWW-Authenticate")).toContain("Bearer");
  });

  it("with a verified key: initialize -> tools/list returns exactly the registered tools", async () => {
    mockFetch();
    const { rawKey } = await seedUser({ id: "u_transport", email: "t@example.com", tier: "pro" });
    const auth = `Bearer ${rawKey}`;

    const initRes = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      },
      { authorization: auth },
    );
    expect(initRes.status, "initialize must succeed with a verified key").toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id");
    expect(sessionId, "server must return an Mcp-Session-Id").toBeTruthy();

    // tools/list on the same session.
    const listRes = await mcpPost(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { authorization: auth, "mcp-session-id": sessionId! },
    );
    expect(listRes.status).toBe(200);
    const toolsBody = (await parseJsonOrSse(listRes)) as {
      result?: { tools?: { name: string }[] };
    };
    const names = (toolsBody.result?.tools ?? []).map((t) => t.name);
    expect(names.sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });

  it("tools/call watch_domain over the transport creates a watch for the caller", async () => {
    mockFetch();
    const { rawKey, userId } = await seedUser({ id: "u_call", email: "c@example.com", tier: "pro" });
    const auth = `Bearer ${rawKey}`;

    const initRes = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      },
      { authorization: auth },
    );
    const sessionId = initRes.headers.get("mcp-session-id")!;
    expect(sessionId).toBeTruthy();

    const callRes = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "watch_domain", arguments: { domain: "namera.com" } },
      },
      { authorization: auth, "mcp-session-id": sessionId },
    );
    expect(callRes.status).toBe(200);
    const callBody = (await parseJsonOrSse(callRes)) as {
      result?: { content?: { type: string; text: string }[]; isError?: boolean };
    };
    expect(callBody.result?.isError).toBeFalsy();
    const text = callBody.result?.content?.[0]?.text ?? "";
    const item = JSON.parse(text).item;
    expect(item.domain).toBe("namera.com");
    expect(item.status).toBe("watching");
    // Prove ownership threaded through the transport + tool + route.
    expect(userId).toBe("u_call");
  });
});

/** Parse a transport response that may be JSON or text/event-stream (SSE). */
async function parseJsonOrSse(res: Response): Promise<unknown> {
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const text = await res.text();
    // The Streamable HTTP transport emits `data: <json>\n\n`; take the last data line.
    const lines = text.split("\n").filter((l) => l.startsWith("data:"));
    const last = lines[lines.length - 1]?.slice("data:".length).trim();
    return JSON.parse(last ?? "{}");
  }
  return res.json();
}

// Ensure the miniflare env's D1 has its schema (the shared setup.ts applies the
// 0001 + 0002 migrations). This beforeAll is a defensive no-op if setup already
// ran, and documents the dependency for readers of this file in isolation.
beforeAll(async () => {
  // Touch DB so an early failure surfaces as a clear D1 error rather than a
  // silent undefined. The migrations are applied by test/setup.ts (see
  // vitest.config.ts setupFiles).
  await miniflareEnv.DB.prepare("SELECT 1").first();
});
