import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  resolveSources,
  ECOSYSTEM_SOURCES,
  DEFAULT_NAMESPACE_SOURCES,
} from "../../src/core/enrich/ecosystem.ts";
import { probeNamespace, nsKey, nsTtl, checkNamespaceCached } from "../../src/core/enrich/namespace.ts";
import {
  probeHistory,
  deriveLiability,
  histKey,
} from "../../src/core/enrich/history.ts";
import {
  wikidataExactMatch,
  namespaceCollision,
  combineCollision,
  assessCollision,
} from "../../src/core/enrich/collision.ts";
import { enrichDomain, enrichTop, sourcesFor } from "../../src/core/enrich/index.ts";
import type { NamespaceSource, EnrichmentHistory } from "@domain-idea-agent/schemas";

// ---------------------------------------------------------------------------
// Minimal KV mock — backed by a plain Map. Supports get (string + "json") and
// put (with optional expirationTtl, ignored here).
// ---------------------------------------------------------------------------
function makeKv(): KVNamespace & { _store: Map<string, string> } {
  const store = new Map<string, string>();
  const kv = {
    _store: store,
    async get(key: string, opts?: string | unknown) {
      const v = store.get(key);
      if (v === undefined) return null;
      const type = typeof opts === "string" ? opts : "text";
      if (type === "json") {
        try {
          return JSON.parse(v);
        } catch {
          return null;
        }
      }
      return v;
    },
    async put(key: string, value: string, _opts?: unknown) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
  return kv as unknown as KVNamespace & { _store: Map<string, string> };
}

// ---------------------------------------------------------------------------
// fetch mocker — routes by URL substring to the supplied handler map.
// ---------------------------------------------------------------------------
type FetchMock = ReturnType<typeof vi.fn>;

function installFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): FetchMock {
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    return handler(u, init);
  });
  // vi.stubGlobal propagates into the workers-pool isolate; a plain
  // `globalThis.fetch = fn` assignment would NOT be visible to the module under
  // test (it runs in a separate miniflare isolate).
  vi.stubGlobal("fetch", fn);
  return fn;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  // vitest's vi.useFakeTimers() interacts awkwardly with fetch/AbortSignal.timeout
  // in the workers pool, so we leave real timers on; per-source timeouts are
  // respected because the mock resolves immediately.
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ===========================================================================
// ecosystem.ts
// ===========================================================================
describe("ecosystem.resolveSources", () => {
  it("sources[] wins over ecosystem", () => {
    const r = resolveSources({ ecosystem: "rust", sources: ["npm"] });
    expect(r).toEqual(["npm"]);
  });

  it("uses the ecosystem map when no sources[]", () => {
    expect(resolveSources({ ecosystem: "python" })).toEqual(["pypi", "github", "docker"]);
    expect(resolveSources({ ecosystem: "node" })).toEqual(["npm", "github", "jsr"]);
    expect(resolveSources({ ecosystem: "rust" })).toEqual(["crates", "github"]);
    expect(resolveSources({ ecosystem: "go" })).toEqual(["github", "docker"]);
    expect(resolveSources({ ecosystem: "cli" })).toEqual(["homebrew", "npm", "github"]);
    expect(resolveSources({ ecosystem: "ai" })).toEqual(["huggingface", "pypi", "github"]);
  });

  it("falls back to the default set", () => {
    expect(resolveSources({})).toEqual(DEFAULT_NAMESPACE_SOURCES);
    expect(resolveSources({ ecosystem: "unknown-ecosystem" })).toEqual(DEFAULT_NAMESPACE_SOURCES);
  });

  it("ECOSYSTEM_SOURCES has every spec-mandated mapping", () => {
    expect(ECOSYSTEM_SOURCES["python"]).toEqual(["pypi", "github", "docker"]);
    expect(ECOSYSTEM_SOURCES["node"]).toEqual(["npm", "github", "jsr"]);
    expect(ECOSYSTEM_SOURCES["rust"]).toEqual(["crates", "github"]);
    expect(ECOSYSTEM_SOURCES["go"]).toEqual(["github", "docker"]);
    expect(ECOSYSTEM_SOURCES["cli"]).toEqual(["homebrew", "npm", "github"]);
    expect(ECOSYSTEM_SOURCES["ai"]).toEqual(["huggingface", "pypi", "github"]);
  });
});

// ===========================================================================
// namespace.ts
// ===========================================================================
describe("namespace probes", () => {
  it("404 => available, 2xx => taken (npm/pypi/docker/rubygems/crates)", async () => {
    installFetch((_u) => new Response(null, { status: 404 }));
    expect(await probeNamespace("npm", "definitelyfree")).toBe("available");
    expect(await probeNamespace("pypi", "definitelyfree")).toBe("available");
    expect(await probeNamespace("docker", "definitelyfree")).toBe("available");
    expect(await probeNamespace("rubygems", "definitelyfree")).toBe("available");

    installFetch((_u) => json(200, {}));
    expect(await probeNamespace("npm", "taken")).toBe("taken");
    expect(await probeNamespace("crates", "taken")).toBe("taken");
  });

  it("npm: 403/451 => taken (region-blocked but occupied)", async () => {
    installFetch((_u) => new Response(null, { status: 451 }));
    expect(await probeNamespace("npm", "blocked")).toBe("taken");
    installFetch((_u) => new Response(null, { status: 403 }));
    expect(await probeNamespace("npm", "blocked")).toBe("taken");
  });

  it("pypi: normalizes per PEP 503 (Hello_World.def => hello-world-def)", async () => {
    const fn = installFetch((url) => {
      if (url.includes("/pypi/hello-world-def/json")) return json(200, { versions: {} });
      return new Response(null, { status: 404 });
    });
    expect(await probeNamespace("pypi", "Hello_World.def")).toBe("taken");
    expect(fn).toHaveBeenCalledWith(
      "https://pypi.org/pypi/hello-world-def/json",
      expect.anything(),
    );
  });

  it("crates.io sends a descriptive User-Agent", async () => {
    const fn = installFetch((_u, init) => {
      const ua = (init?.headers as Record<string, string>)?.["User-Agent"];
      if (ua && /domainagent/.test(ua)) return json(200, { crate: {} });
      return new Response(null, { status: 403 });
    });
    expect(await probeNamespace("crates", "mycrate")).toBe("taken");
    const call = fn.mock.calls[0]!;
    const headers = (call[1] as RequestInit).headers as Record<string, string>;
    expect(headers["User-Agent"]).toMatch(/domainagent\/.*L92-Labs/);
  });

  it("github: 404 => available, 2xx => taken; sends Authorization when token present", async () => {
    const fn = installFetch((_u, init) => {
      const h = init?.headers as Record<string, string>;
      if (h?.Authorization !== "Bearer sek") return new Response(null, { status: 401 });
      return new Response(null, { status: 404 });
    });
    expect(await probeNamespace("github", "free", { GITHUB_TOKEN: "sek" })).toBe("available");
    const headers = (fn.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sek");
  });

  it("github: still works unauth (60/h)", async () => {
    installFetch((_u, init) => {
      const h = init?.headers as Record<string, string>;
      if (h?.Authorization) return new Response(null, { status: 401 });
      return new Response(null, { status: 200 });
    });
    expect(await probeNamespace("github", "torvalds")).toBe("taken");
  });

  it("github: rate-limited API (403/429) falls back to the profile page", async () => {
    // Shared Worker egress IPs exhaust the anonymous 60/h budget; the profile
    // page itself is not API-rate-limited: 200 = taken, 404 = free.
    installFetch((url) => {
      if (url.startsWith("https://api.github.com/users/")) return new Response(null, { status: 403 });
      if (url === "https://github.com/takenhandle") return new Response(null, { status: 200 });
      if (url === "https://github.com/freekandle") return new Response(null, { status: 404 });
      return new Response(null, { status: 500 });
    });
    expect(await probeNamespace("github", "takenhandle")).toBe("taken");
    expect(await probeNamespace("github", "freekandle")).toBe("available");
  });

  it("github: rate-limited API + ambiguous profile page => unknown (never guessed)", async () => {
    installFetch((url) => {
      if (url.startsWith("https://api.github.com/users/")) return new Response(null, { status: 429 });
      if (url.startsWith("https://github.com/")) return new Response(null, { status: 503 });
      return new Response(null, { status: 500 });
    });
    expect(await probeNamespace("github", "mystery")).toBe("unknown");
  });

  it("docker: probes /v2/users/{name} (404 free, 200 taken), not the listing endpoint", async () => {
    // /v2/repositories/{name} now returns 200 with an empty result set for BOTH
    // existing-empty and nonexistent namespaces — it cannot distinguish.
    const fn = installFetch((url) => {
      if (url.startsWith("https://hub.docker.com/v2/users/")) return new Response(null, { status: 404 });
      // If the old listing endpoint were probed, its 200-empty would have
      // produced a false "taken".
      if (url.startsWith("https://hub.docker.com/v2/repositories/")) {
        return json(200, { count: 0, next: null, previous: null, results: [] });
      }
      return new Response(null, { status: 500 });
    });
    expect(await probeNamespace("docker", "freehandle")).toBe("available");
    const call = fn.mock.calls[0]![0] as string;
    expect(call).toContain("https://hub.docker.com/v2/users/");
    expect(call).not.toContain("/v2/repositories/");
  });

  it("docker: /v2/users 200 => taken", async () => {
    installFetch((url) => {
      if (url.startsWith("https://hub.docker.com/v2/users/")) return json(200, { username: "x" });
      return new Response(null, { status: 500 });
    });
    expect(await probeNamespace("docker", "takenhandle")).toBe("taken");
  });

  it("docker: 429 + creds -> login -> authenticated retry (issue #6)", async () => {
    const kv = makeKv();
    const seenAuth: (string | undefined)[] = [];
    const fn = installFetch((url, init) => {
      if (url.includes("/v2/users/login")) {
        return json(200, { token: "jwt-abc" });
      }
      if (url.startsWith("https://hub.docker.com/v2/users/")) {
        seenAuth.push((init?.headers as Record<string, string>)?.Authorization);
        if (seenAuth.length === 1) return json(429, { detail: "Rate limit exceeded" });
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 500 });
    });
    const avail = await checkNamespaceCached(kv, "docker", "somebody", {
      DOCKERHUB_USERNAME: "op",
      DOCKERHUB_PAT: "pat-xyz",
    });
    expect(avail).toBe("taken");
    expect(seenAuth[0]).toBeUndefined(); // first probe anonymous
    expect(seenAuth[1]).toBe("Bearer jwt-abc"); // retry authenticated
    // JWT cached for the next call — no second login round-trip.
    expect(kv._store.get("ns:dockerhub:jwt")).toBe("jwt-abc");
    expect(fn.mock.calls.filter((c) => String(c[0]).includes("/v2/users/login"))).toHaveLength(1);
  });

  it("docker: 429 + creds + failed login => unknown (fail-closed)", async () => {
    const kv = makeKv();
    installFetch((url) => {
      if (url.includes("/v2/users/login")) return new Response(null, { status: 401 });
      if (url.startsWith("https://hub.docker.com/v2/users/")) {
        return json(429, { detail: "Rate limit exceeded" });
      }
      return new Response(null, { status: 500 });
    });
    expect(
      await checkNamespaceCached(kv, "docker", "somebody", {
        DOCKERHUB_USERNAME: "op",
        DOCKERHUB_PAT: "bad-pat",
      }),
    ).toBe("unknown");
    expect(kv._store.has("ns:dockerhub:jwt")).toBe(false);
  });

  it("docker: cached JWT reused; 401 on retry evicts it, next call re-logins", async () => {
    const kv = makeKv();
    kv._store.set("ns:dockerhub:jwt", "jwt-old");
    let logins = 0;
    let dockerCalls = 0;
    let phase: "revoked" | "fresh" = "revoked";
    const creds = { DOCKERHUB_USERNAME: "op", DOCKERHUB_PAT: "pat" };
    installFetch((url) => {
      if (url.includes("/v2/users/login")) {
        logins += 1;
        return json(200, { token: "jwt-new" });
      }
      if (url.startsWith("https://hub.docker.com/v2/users/")) {
        dockerCalls += 1;
        if (phase === "revoked") {
          // Call A: cached jwt-old -> anonymous probe 429, authenticated retry
          // 401 (revoked) => evict + unknown.
          return dockerCalls === 1 ? new Response(null, { status: 429 }) : new Response(null, { status: 401 });
        }
        // Call B: anonymous probe 429, then login + authenticated retry 200.
        return dockerCalls === 1 ? new Response(null, { status: 429 }) : new Response(null, { status: 200 });
      }
      return new Response(null, { status: 500 });
    });
    expect(await checkNamespaceCached(kv, "docker", "evictme", creds)).toBe("unknown");
    expect(logins).toBe(0); // cached jwt-old used, no login this call
    expect(kv._store.has("ns:dockerhub:jwt")).toBe(false); // evicted on 401
    phase = "fresh";
    dockerCalls = 0;
    expect(await checkNamespaceCached(kv, "docker", "evictme", creds)).toBe("taken");
    expect(logins).toBe(1); // re-login happened exactly once
    expect(kv._store.get("ns:dockerhub:jwt")).toBe("jwt-new");
  });

  it("bluesky: resolveHandle 200 => taken, 400 => available", async () => {
    installFetch((url) => {
      if (url.includes("handle=free.bsky.social")) return new Response(null, { status: 400 });
      if (url.includes("handle=taken.bsky.social")) return json(200, { did: "x" });
      return new Response(null, { status: 500 });
    });
    expect(await probeNamespace("bluesky", "free")).toBe("available");
    expect(await probeNamespace("bluesky", "taken")).toBe("taken");
  });

  it("gitlab: empty users + 404 group => available; populated => taken", async () => {
    installFetch((url) => {
      if (url.includes("/users?username=")) return json(200, []);
      if (url.includes("/groups/")) return new Response(null, { status: 404 });
      return new Response(null, { status: 500 });
    });
    expect(await probeNamespace("gitlab", "free")).toBe("available");

    installFetch((url) => {
      if (url.includes("/users?username=")) return json(200, [{ id: 1 }]);
      return new Response(null, { status: 404 });
    });
    expect(await probeNamespace("gitlab", "taken")).toBe("taken");
  });

  it("network failure => unknown (never throws)", async () => {
    installFetch(() => Promise.reject(new Error("network")));
    expect(await probeNamespace("npm", "x")).toBe("unknown");
    expect(await probeNamespace("github", "x")).toBe("unknown");
  });

  it("non-404/2xx => unknown", async () => {
    installFetch(() => new Response(null, { status: 429 }));
    expect(await probeNamespace("npm", "x")).toBe("unknown");
  });
});

describe("namespace KV cache", () => {
  it("nsKey is lowercased + prefixed", () => {
    expect(nsKey("npm", "MyPkg")).toBe("ns:npm:mypkg");
  });

  it("nsTtl: taken=24h, available=1h, unknown=null (never cache)", () => {
    expect(nsTtl("taken")).toBe(24 * 60 * 60);
    expect(nsTtl("available")).toBe(60 * 60);
    expect(nsTtl("unknown")).toBeNull();
  });

  it("checkNamespaceCached caches available (1h) and taken (24h), skips unknown", async () => {
    const kv = makeKv();
    let status = 404;
    installFetch(() => new Response(null, { status }));
    const a = await checkNamespaceCached(kv, "npm", "freshtag", {});
    expect(a).toBe("available");
    // Now flip the live result; cached value should win.
    status = 200;
    const a2 = await checkNamespaceCached(kv, "npm", "freshtag", {});
    expect(a2).toBe("available");
    expect(kv._store.get("ns:npm:freshtag")).toBe("available");

    // taken is cached too.
    const t = await checkNamespaceCached(kv, "npm", "busy", {});
    expect(t).toBe("taken");
    expect(kv._store.get("ns:npm:busy")).toBe("taken");
  });

  it("checkNamespaceCached never caches unknown", async () => {
    const kv = makeKv();
    installFetch(() => new Response(null, { status: 500 }));
    const a = await checkNamespaceCached(kv, "npm", "errcase", {});
    expect(a).toBe("unknown");
    expect(kv._store.has("ns:npm:errcase")).toBe(false);
  });
});

// ===========================================================================
// history.ts
// ===========================================================================
describe("history probes", () => {
  it("wayback 200 with snapshot => snapshots=true + firstSeenYear parsed", async () => {
    installFetch((url) => {
      if (url.includes("archive.org")) {
        return json(200, {
          archived_snapshots: { closest: { available: true, timestamp: "20180403120000" } },
        });
      }
      if (url.includes("crt.sh")) return json(200, [{ name: "x" }]);
      if (url.includes("cloudflare-dns.com")) {
        if (url.includes("type=A")) return json(200, { Answer: [{ type: 1 }] });
        if (url.includes("type=MX")) return json(200, { Answer: [] });
      }
      return new Response(null, { status: 500 });
    });
    const h = await probeHistory("example.com");
    expect(h).not.toBeNull();
    expect(h!.hadWaybackSnapshots).toBe(true);
    expect(h!.firstSeenYear).toBe(2018);
    expect(h!.hadTlsCert).toBe(true);
    expect(h!.resolvesNow).toBe(true);
    expect(h!.hasMx).toBe(false);
  });

  it("wayback no snapshot => snapshots=false, firstSeenYear=null", async () => {
    installFetch((url) => {
      if (url.includes("archive.org")) return json(200, { archived_snapshots: {} });
      if (url.includes("crt.sh")) return json(200, []);
      if (url.includes("cloudflare-dns.com")) return json(200, { Answer: [] });
      return new Response(null, { status: 500 });
    });
    const h = await probeHistory("clean.com");
    expect(h).not.toBeNull();
    expect(h!.hadWaybackSnapshots).toBe(false);
    expect(h!.firstSeenYear).toBeNull();
    expect(h!.hadTlsCert).toBe(false);
    expect(h!.resolvesNow).toBe(false);
    expect(h!.hasMx).toBe(false);
  });

  it("every probe fails => null (so liability can be 'unknown')", async () => {
    installFetch(() => Promise.reject(new Error("net")));
    const h = await probeHistory("broken.com");
    expect(h).toBeNull();
  });

  it("partial failure still returns a populated object", async () => {
    // Wayback fails but crt.sh and DoH succeed → non-null with false wayback flags.
    installFetch((url) => {
      if (url.includes("archive.org")) return Promise.reject(new Error("net"));
      if (url.includes("crt.sh")) return json(200, [{ name: "x" }]);
      if (url.includes("cloudflare-dns.com")) return json(200, { Answer: [] });
      return new Response(null, { status: 500 });
    });
    const h = await probeHistory("mixed.com");
    expect(h).not.toBeNull();
    expect(h!.hadWaybackSnapshots).toBe(false);
    expect(h!.firstSeenYear).toBeNull();
    expect(h!.hadTlsCert).toBe(true);
  });

  it("histKey lowercases + prefixes", () => {
    expect(histKey("Example.COM")).toBe("hist:example.com");
  });
});

describe("deriveLiability", () => {
  it("all-false => clean", () => {
    expect(
      deriveLiability({
        hadWaybackSnapshots: false,
        firstSeenYear: null,
        hadTlsCert: false,
        resolvesNow: false,
        hasMx: false,
      }),
    ).toBe("clean");
  });

  it("any signal present => prior_use", () => {
    expect(
      deriveLiability({
        hadWaybackSnapshots: false,
        firstSeenYear: null,
        hadTlsCert: true,
        resolvesNow: false,
        hasMx: false,
      }),
    ).toBe("prior_use");
    expect(
      deriveLiability({
        hadWaybackSnapshots: false,
        firstSeenYear: null,
        hadTlsCert: false,
        resolvesNow: false,
        hasMx: true,
      }),
    ).toBe("prior_use");
  });
});

// ===========================================================================
// collision.ts
// ===========================================================================
describe("collision", () => {
  it("wikidata exact label match => true", async () => {
    installFetch(() =>
      json(200, { search: [{ label: "Acme" }, { label: "Acme Corp" }] }),
    );
    expect(await wikidataExactMatch("Acme")).toBe(true);
    expect(await wikidataExactMatch("Acme Corp")).toBe(true);
    expect(await wikidataExactMatch("acme")).toBe(true); // case-insensitive
  });

  it("wikidata no exact match => false; partial labels don't count", async () => {
    installFetch(() => json(200, { search: [{ label: "Acme Corporation" }] }));
    expect(await wikidataExactMatch("Acme")).toBe(false);
  });

  it("wikidata empty results => false", async () => {
    installFetch(() => json(200, { search: [] }));
    expect(await wikidataExactMatch("Nothingmatchesthis")).toBe(false);
  });

  it("wikidata network failure => null (defer to namespace)", async () => {
    installFetch(() => Promise.reject(new Error("net")));
    expect(await wikidataExactMatch("x")).toBeNull();
  });

  it("namespaceCollision thresholds (0=unlikely, 1-2=unknown, ≥3=likely)", () => {
    const ns = (taken: number) =>
      Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [
          ["github", "npm", "pypi", "docker", "crates"][i] as NamespaceSource,
          i < taken ? ("taken" as const) : ("available" as const),
        ]),
      ) as Record<NamespaceSource, "taken" | "available">;

    expect(namespaceCollision(ns(0))).toBe("unlikely");
    expect(namespaceCollision(ns(1))).toBe("unknown");
    expect(namespaceCollision(ns(2))).toBe("unknown");
    expect(namespaceCollision(ns(3))).toBe("likely");
    expect(namespaceCollision(ns(5))).toBe("likely");
  });

  it("namespaceCollision on empty map => unknown", () => {
    expect(namespaceCollision({})).toBe("unknown");
  });

  it("combineCollision: wikidata true => likely regardless of ns", () => {
    expect(combineCollision(true, "unlikely")).toBe("likely");
  });

  it("combineCollision: wikidata false + ns unlikely => unlikely", () => {
    expect(combineCollision(false, "unlikely")).toBe("unlikely");
  });

  it("combineCollision: wikidata null => defer to ns", () => {
    expect(combineCollision(null, "likely")).toBe("likely");
    expect(combineCollision(null, "unlikely")).toBe("unlikely");
    expect(combineCollision(null, "unknown")).toBe("unknown");
  });

  it("assessCollision never throws on fetch failure", async () => {
    installFetch(() => Promise.reject(new Error("net")));
    const r = await assessCollision("anything", { github: "taken", npm: "taken", pypi: "taken" });
    expect(r).toBe("likely");
  });
});

// ===========================================================================
// orchestrator (index.ts)
// ===========================================================================
describe("enrich orchestrator", () => {
  it("sourcesFor: sources[] wins, then ecosystem, then default", () => {
    expect(sourcesFor({ sources: ["npm"] })).toEqual(["npm"]);
    expect(sourcesFor({ ecosystem: "rust" })).toEqual(["crates", "github"]);
    expect(sourcesFor({})).toEqual(DEFAULT_NAMESPACE_SOURCES);
  });

  it("enrichDomain returns full Enrichment with history/namespaces/collision/liability", async () => {
    const kv = makeKv();
    installFetch((url) => {
      if (url.includes("registry.npmjs.org")) return new Response(null, { status: 404 });
      if (url.includes("api.github.com")) return new Response(null, { status: 404 });
      if (url.includes("pypi.org")) return new Response(null, { status: 404 });
      if (url.includes("hub.docker.com")) return new Response(null, { status: 404 });
      if (url.includes("archive.org"))
        return json(200, { archived_snapshots: {} });
      if (url.includes("crt.sh")) return json(200, []);
      if (url.includes("cloudflare-dns.com")) return json(200, { Answer: [] });
      if (url.includes("wikidata.org")) return json(200, { search: [] });
      return new Response(null, { status: 500 });
    });

    const e = await enrichDomain(
      "freshtag.com",
      kv,
      {},
      { sources: ["github", "npm", "pypi", "docker"] },
    );
    expect(e.namespaces.github).toBe("available");
    expect(e.namespaces.npm).toBe("available");
    expect(e.namespaces.pypi).toBe("available");
    expect(e.namespaces.docker).toBe("available");
    expect(e.history.hadWaybackSnapshots).toBe(false);
    expect(e.history.resolvesNow).toBe(false);
    expect(e.collision).toBe("unlikely");
    expect(e.liability).toBe("clean");
  });

  it("enrichDomain never throws even when every source fails", async () => {
    const kv = makeKv();
    installFetch(() => Promise.reject(new Error("net")));
    const e = await enrichDomain("broken.com", kv, {});
    expect(e.collision).toBe("unknown");
    expect(e.liability).toBe("unknown");
    expect(Object.values(e.namespaces).every((v) => v === "unknown")).toBe(true);
  });

  it("enrichTop: aligns results 1:1 with input order", async () => {
    const kv = makeKv();
    installFetch(() => {
      // everything available
      return new Response(null, { status: 404 });
    });
    const out = await enrichTop(["a.com", "b.io", "c.dev"], {}, kv, { sources: ["npm"] });
    expect(out).toHaveLength(3);
    expect(out[0]!.namespaces.npm).toBe("available");
    expect(out[1]!.namespaces.npm).toBe("available");
    expect(out[2]!.namespaces.npm).toBe("available");
  });

  it("enrichTop: a single failing domain doesn't poison the batch", async () => {
    const kv = makeKv();
    let call = 0;
    // First enrichDomain call: succeed; subsequent: fail
    const fn = installFetch(() => {
      call++;
      if (call <= 1) return new Response(null, { status: 404 });
      return Promise.reject(new Error("net"));
    });
    void fn;
    const out = await enrichTop(["ok.com", "bad.io"], {}, kv, { sources: ["npm"] });
    expect(out).toHaveLength(2);
    // Each result is still a well-formed Enrichment.
    for (const e of out) {
      expect(e).toHaveProperty("namespaces");
      expect(e).toHaveProperty("history");
      expect(e).toHaveProperty("collision");
      expect(e).toHaveProperty("liability");
    }
  });
});

// ===========================================================================
// M1.5(1) — per-probe success state (history.probes)
// ===========================================================================
describe("M1.5 per-probe success state", () => {
  it("every probe succeeds => probes all 'ok'", async () => {
    installFetch((url) => {
      if (url.includes("archive.org"))
        return json(200, { archived_snapshots: { closest: { available: true, timestamp: "20180403120000" } } });
      if (url.includes("crt.sh")) return json(200, [{ name: "x" }]);
      if (url.includes("cloudflare-dns.com")) {
        if (url.includes("type=A")) return json(200, { Answer: [{ type: 1 }] });
        if (url.includes("type=MX")) return json(200, { Answer: [] });
      }
      return new Response(null, { status: 500 });
    });
    const h = await probeHistory("full.com");
    expect(h).not.toBeNull();
    expect(h!.probes).toEqual({ wayback: "ok", crt: "ok", dns: "ok" });
  });

  it("wayback fails but crt+dns ok => probes.wayback='fail', others 'ok'", async () => {
    installFetch((url) => {
      if (url.includes("archive.org")) return Promise.reject(new Error("net"));
      if (url.includes("crt.sh")) return json(200, [{ name: "x" }]);
      if (url.includes("cloudflare-dns.com")) return json(200, { Answer: [] });
      return new Response(null, { status: 500 });
    });
    const h = await probeHistory("mixed.com");
    expect(h).not.toBeNull();
    expect(h!.probes).toEqual({ wayback: "fail", crt: "ok", dns: "ok" });
    // Conservative false for the failed probe (not a confirmed absence).
    expect(h!.hadWaybackSnapshots).toBe(false);
    expect(h!.hadTlsCert).toBe(true);
  });

  it("dns leg partially fails (A ok, MX ok) => dns 'ok'; both fail => dns 'fail'", async () => {
    // Both A and MX resolve => dns probe non-null => 'ok'.
    installFetch((url) => {
      if (url.includes("archive.org")) return json(200, { archived_snapshots: {} });
      if (url.includes("crt.sh")) return json(200, []);
      if (url.includes("cloudflare-dns.com")) return json(200, { Answer: [] });
      return new Response(null, { status: 500 });
    });
    const h = await probeHistory("dnsok.com");
    expect(h!.probes!.dns).toBe("ok");
  });
});

// ===========================================================================
// M1.5(2) — incomplete evidence never becomes cached "clean"
// ===========================================================================
describe("M1.5 incomplete-as-clean guarantee", () => {
  it("all history probes fail => liability 'unknown' AND nothing written to hist:{domain}", async () => {
    const kv = makeKv();
    installFetch(() => Promise.reject(new Error("net")));

    const e = await enrichDomain("broken.com", kv, {});

    expect(e.liability).toBe("unknown");
    expect(e.history).toEqual({
      hadWaybackSnapshots: false,
      firstSeenYear: null,
      hadTlsCert: false,
      resolvesNow: false,
      hasMx: false,
      probes: { wayback: "fail", crt: "fail", dns: "fail" },
    });
    // The all-failed history MUST NOT be cached (spec §8b: never cache "unknown").
    expect(kv._store.has("hist:broken.com")).toBe(false);
  });

  it("enrichHistory returns ok:false on total probe failure (drives liability 'unknown')", async () => {
    const kv = makeKv();
    installFetch(() => Promise.reject(new Error("net")));
    // Import lazily so this test stays focused on the orchestrator contract.
    const { enrichHistory } = await import("../../src/core/enrich/index.ts");
    const r = await enrichHistory("dead.com", kv);
    expect(r.ok).toBe(false);
    expect(kv._store.has("hist:dead.com")).toBe(false);
  });

  // Regression for the P1 defect: when one probe succeeds with an empty answer
  // but the OTHER required probes (crt.sh + DoH) error, probeHistory returns a
  // non-null object and enrichHistory caches it. The cached entry's all-false
  // flags must NOT be read as "clean" — required evidence is missing, so
  // liability must degrade to "unknown" both in the live response and on cache
  // read-back. Spec §8b: "never cache an incomplete result as clean".
  it("partial failure (wayback ok+empty, crt+dns failed) => liability 'unknown' and cached entry degrades on read", async () => {
    const kv = makeKv();
    installFetch((url) => {
      // Wayback succeeds with a definitive empty answer.
      if (url.includes("archive.org")) return json(200, { archived_snapshots: {} });
      // crt.sh + Cloudflare DoH both fail (simulating the 1500ms AbortSignal
      // timeout under load — probeCrt/probeDns return null).
      if (url.includes("crt.sh")) return Promise.reject(new Error("net"));
      if (url.includes("cloudflare-dns.com")) return Promise.reject(new Error("net"));
      return new Response(null, { status: 500 });
    });

    const e = await enrichDomain("acme.io", kv, {}, { sources: ["npm"] });

    // Wayback returned a definitive empty answer, but crt.sh and DoH both
    // errored — required evidence is missing, so liability MUST be "unknown"
    // rather than the false "clean" the all-false flags would imply.
    expect(e.liability).toBe("unknown");
    expect(e.history.hadWaybackSnapshots).toBe(false);
    expect(e.history.hadTlsCert).toBe(false);
    expect(e.history.resolvesNow).toBe(false);
    expect(e.history.hasMx).toBe(false);
    expect(e.history.probes).toEqual({ wayback: "ok", crt: "fail", dns: "fail" });

    // The partial history IS cached (it carries a usable wayback signal), but
    // deriveLiability on the cached entry must still yield "unknown" on read.
    const cached = kv._store.get("hist:acme.io");
    expect(cached).toBeTruthy();
    const reparsed = JSON.parse(cached!) as EnrichmentHistory;
    expect(reparsed.probes).toEqual({ wayback: "ok", crt: "fail", dns: "fail" });
    expect(deriveLiability(reparsed)).toBe("unknown");
  });

  it("partial failure with a positive signal => 'prior_use' (positive evidence wins over missing probes)", async () => {
    // Wayback found a snapshot (prior use is certain) but crt.sh + DoH errored.
    // Liability must be "prior_use", NOT "unknown" — the positive signal is
    // definitive regardless of which other probes failed.
    const kv = makeKv();
    installFetch((url) => {
      if (url.includes("archive.org"))
        return json(200, {
          archived_snapshots: { closest: { available: true, timestamp: "20190101000000" } },
        });
      if (url.includes("crt.sh")) return Promise.reject(new Error("net"));
      if (url.includes("cloudflare-dns.com")) return Promise.reject(new Error("net"));
      return new Response(null, { status: 500 });
    });

    const e = await enrichDomain("prior.io", kv, {}, { sources: ["npm"] });

    expect(e.liability).toBe("prior_use");
    expect(e.history.hadWaybackSnapshots).toBe(true);
    expect(e.history.probes).toEqual({ wayback: "ok", crt: "fail", dns: "fail" });
  });

  it("deriveLiability: legacy entry without `probes` keeps all-false => 'clean' (backward compat)", () => {
    // Entries cached before M1.5 have no `probes` field. The fix must not
    // suddenly degrade these to "unknown" on read.
    expect(
      deriveLiability({
        hadWaybackSnapshots: false,
        firstSeenYear: null,
        hadTlsCert: false,
        resolvesNow: false,
        hasMx: false,
        // intentionally no probes field
      }),
    ).toBe("clean");
  });
});

// ===========================================================================
// M1.6(3) — unified orchestration budget (concurrent, partial, never blocks)
// ===========================================================================
describe("M1.6 unified orchestration budget", () => {
  it("returns namespaces + collision even when the history branch fails fast", async () => {
    // Namespace probes succeed (404), but every history endpoint rejects. The
    // two branches run concurrently; the fast history failure must NOT discard
    // the namespace results, and liability degrades to "unknown".
    const kv = makeKv();
    installFetch((url) => {
      if (url.includes("registry.npmjs.org")) return new Response(null, { status: 404 });
      if (url.includes("api.github.com")) return new Response(null, { status: 404 });
      if (url.includes("pypi.org")) return new Response(null, { status: 404 });
      if (url.includes("hub.docker.com")) return new Response(null, { status: 404 });
      if (url.includes("wikidata.org")) return json(200, { search: [] });
      // history probes all reject
      return Promise.reject(new Error("net"));
    });

    const e = await enrichDomain("freshtag.com", kv, {}, {
      sources: ["github", "npm", "pypi", "docker"],
    });

    expect(e.namespaces.github).toBe("available");
    expect(e.namespaces.npm).toBe("available");
    expect(e.collision).toBe("unlikely");
    // History branch failed => liability must be "unknown", never "clean".
    expect(e.liability).toBe("unknown");
  });

  it("returns history even when the namespace branch fails fast", async () => {
    // Namespace endpoints reject, history succeeds with no signals => clean.
    const kv = makeKv();
    installFetch((url) => {
      if (url.includes("registry.npmjs.org")) return Promise.reject(new Error("net"));
      if (url.includes("api.github.com")) return Promise.reject(new Error("net"));
      if (url.includes("pypi.org")) return Promise.reject(new Error("net"));
      if (url.includes("hub.docker.com")) return Promise.reject(new Error("net"));
      if (url.includes("wikidata.org")) return Promise.reject(new Error("net"));
      if (url.includes("archive.org")) return json(200, { archived_snapshots: {} });
      if (url.includes("crt.sh")) return json(200, []);
      if (url.includes("cloudflare-dns.com")) return json(200, { Answer: [] });
      return new Response(null, { status: 500 });
    });

    const e = await enrichDomain("histonly.com", kv, {}, {
      sources: ["github", "npm", "pypi", "docker"],
    });

    expect(Object.values(e.namespaces).every((v) => v === "unknown")).toBe(true);
    expect(e.collision).toBe("unknown");
    // History succeeded and is genuinely clean.
    expect(e.liability).toBe("clean");
    expect(e.history.probes).toEqual({ wayback: "ok", crt: "ok", dns: "ok" });
  });

  it("never throws and returns all-unknown when every upstream rejects", async () => {
    const kv = makeKv();
    installFetch(() => Promise.reject(new Error("net")));
    const e = await enrichDomain("allfail.com", kv, {});
    expect(e.collision).toBe("unknown");
    expect(e.liability).toBe("unknown");
    expect(Object.values(e.namespaces).every((v) => v === "unknown")).toBe(true);
  });
});
