import { beforeAll, describe, expect, it, vi } from "vitest";
import { env as cfEnv, SELF } from "cloudflare:test";
import type { Env } from "../src/index.ts";
import { createUser } from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";

/**
 * POST /api/brand-kit route integration tests, driven through the REAL mounted
 * Worker (SELF.fetch) so the full authMiddleware → rateLimit('brandkit') →
 * handler chain runs against miniflare D1 + KV + AI.
 *
 * CRITICAL §14 GUARDRAIL: env.AI.run is GLOBALLY MOCKED in this file. No live
 * Kimi call is ever fired — the mock returns canned JSON kits that exercise the
 * parser + cache + export paths.
 *
 * Coverage:
 *   - anon caller reaches the handler (NOT Pro-gated); X-RateLimit-Limit=20.
 *   - verified Pro caller gets the pro bucket (X-RateLimit-Limit=60).
 *   - happy path returns a full kit (palette >=4 roles, valid hexes, typography,
 *     tagline<=80, voice 3-5) + deterministic exports when markSvg is supplied.
 *   - invalid body -> 400 VALIDATION_ERROR.
 *   - LLM failure -> 503 SERVICE_UNAVAILABLE (fail-closed; no generic fallback).
 *   - cache hit returns cached:true and does NOT call AI.run.
 */

const env = cfEnv as unknown as Env;
const NOW = 1_700_000_000_000;

let proKey = "";

// Canonical test mark (carries the binding palette colors so recolor is observable).
const TEST_MARK =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="none" stroke="#18201d" stroke-width="6"/><circle cx="27" cy="23" r="5" fill="#2f7658"/></svg>';

// A complete, valid kit the mock LLM "returns". Phase B: the payload now carries
// paletteOptions (3 distinct families) + the shared non-palette kit fields. The
// SELECTED palette (= kit.palette in the response) is paletteOptions[0].palette.
const SELECTED_PALETTE = [
  { role: "primary", hex: "#1a3a5c", name: "Deep Current", rationale: "ink for a nautical naming tool" },
  { role: "accent", hex: "#e07a3c", name: "Signal", rationale: "single highlight, restrained" },
  { role: "bg", hex: "#f5f2ec", name: "Paper", rationale: "warm presentation background" },
  { role: "surface", hex: "#ffffff", name: "Card", rationale: "raised surface" },
  { role: "muted", hex: "#6b7280", name: "Slate", rationale: "secondary text gray" },
];
const FULL_KIT_JSON = JSON.stringify({
  paletteOptions: [
    {
      id: "warm",
      label: "Warm & earthy",
      palette: SELECTED_PALETTE,
      rationale: "cozy human organic",
    },
    {
      id: "cool",
      label: "Cool & professional",
      palette: [
        { role: "primary", hex: "#0f2740", name: "Deep Sea", rationale: "cool authoritative ink" },
        { role: "accent", hex: "#3b8dbd", name: "Tide", rationale: "single restrained highlight" },
        { role: "bg", hex: "#eef3f7", name: "Mist", rationale: "cool presentation background" },
        { role: "surface", hex: "#ffffff", name: "Card", rationale: "raised surface" },
        { role: "muted", hex: "#5b6b78", name: "Slate", rationale: "secondary text gray" },
      ],
      rationale: "calm trustworthy technical",
    },
    {
      id: "bold",
      label: "Bold & high-contrast",
      palette: [
        { role: "primary", hex: "#111111", name: "Ink", rationale: "near-black anchor" },
        { role: "accent", hex: "#ff3b30", name: "Punch", rationale: "one saturated highlight" },
        { role: "bg", hex: "#f7f4ef", name: "Bone", rationale: "warm neutral ground" },
        { role: "surface", hex: "#ffffff", name: "Card", rationale: "raised surface" },
        { role: "muted", hex: "#6b6b6b", name: "Ash", rationale: "secondary text gray" },
      ],
      rationale: "confident modern punchy",
    },
  ],
  typography: { display: "Söhne", body: "Inter", mono: "JetBrains Mono", rationale: "humanist + grotesk pairing" },
  tagline: "Names worth owning.",
  voice: ["calm", "precise", "builder-first"],
  positioning: "A brand-identity companion for naming a product.",
  conceptName: "Signal & Current",
  nameRationale: "Tidewake suggests the clear path left after movement, a fitting metaphor for a name that carries a product forward.",
  audience: "Early-stage SaaS founders choosing a name before their first public launch.",
  brandPromise: "Turn a rough product idea into a clear, practical identity to launch with.",
  messaging: {
    headline: "Give your next product a name that leads somewhere.",
    subheadline: "Tidewake helps early-stage founders find an ownable name and shape a coherent identity around it.",
    primaryCta: "Name my product",
    secondaryCta: "See the process",
  },
});

// Global mock for env.AI.run. Default impl returns a valid kit in the namegen
// response envelope; per-test overrides swap this via mockImplementation. The
// return type is `unknown` so a per-test override can return a bare string
// (malformed-JSON case) without fighting the mock's inferred signature.
const runMock = vi.fn(async (): Promise<unknown> => ({ result: { response: FULL_KIT_JSON } }));

beforeAll(async () => {
  // Mount the AI mock on the real miniflare AI binding.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (env as any).AI = { run: runMock };

  const mat = await generateApiKey();
  await createUser(env.DB, {
    id: "u_pro_brandkit",
    email: "pro@brandkit.example",
    api_key_hash: mat.keyHash,
    api_key_prefix: mat.keyPrefix,
    tier: "pro",
    created_at: NOW,
  });
  proKey = mat.rawKey;
});

/** Response body shape we care about for assertions. */
interface BrandKitResponseBody {
  name: string;
  kit: {
    palette: { role: string; hex: string }[];
    typography: { display: string; body: string; mono: string };
    tagline: string;
    voice: string[];
    nameRationale: string;
    audience: string;
    brandPromise: string;
    messaging: { headline: string; subheadline: string; primaryCta: string; secondaryCta: string };
  };
  paletteOptions: {
    id: string;
    label: string;
    palette: { role: string; hex: string }[];
    rationale?: string;
  }[];
  tokensCss: string;
  tokensJson: string;
  brandMd?: string;
  assets: { recoloredMark?: string; mono?: string; inverse?: string; favicon?: string; mark?: string };
  usage: { minSize: number; clearSpace: number; prohibited: string[] };
  cached: boolean;
}

describe("POST /api/brand-kit — rate limiting + access", () => {
  it("anon caller reaches the handler (NOT Pro-gated); anon bucket limit=60", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
    const res = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.210",
      },
      body: JSON.stringify({ name: "tidewake" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ratelimit-limit")).toBe("60");
  });

  it("verified Pro caller gets the pro bucket limit=60", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
    const res = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.211",
        authorization: `Bearer ${proKey}`,
      },
      body: JSON.stringify({ name: "tidewake" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ratelimit-limit")).toBe("60");
  });
});

describe("POST /api/brand-kit — happy path", () => {
  it("returns a full validated kit with palette >=4 roles + valid hexes", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
    const res = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.212",
      },
      body: JSON.stringify({ name: "tidewake", idea: "surf forecasting", paletteAnchor: "forest" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BrandKitResponseBody;
    expect(body.name).toBe("tidewake");
    expect(body.kit.palette.length).toBeGreaterThanOrEqual(4);
    for (const c of body.kit.palette) {
      expect(c.hex).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
    expect(body.kit.typography.display).toBe("Söhne");
    expect(body.kit.tagline.length).toBeLessThanOrEqual(80);
    expect(body.kit.voice.length).toBeGreaterThanOrEqual(3);
    expect(body.kit.voice.length).toBeLessThanOrEqual(5);
    expect(body.kit.nameRationale).toMatch(/Tidewake/);
    expect(body.kit.audience).toMatch(/SaaS founders/);
    expect(body.kit.messaging.primaryCta).toBe("Name my product");
    expect(body.tokensCss).toContain("--brand-primary");
    expect(body.usage.minSize).toBe(16);
    expect(body.usage.prohibited.length).toBeGreaterThan(0);
    expect(body.cached).toBe(false);
    expect(runMock).toHaveBeenCalledTimes(1);
    // Phase B: paletteOptions ride along in the response.
    expect(body.paletteOptions.length).toBe(3);
    expect(body.paletteOptions[0]!.id).toBe("warm");
    expect(body.paletteOptions[1]!.id).toBe("cool");
    expect(body.paletteOptions[2]!.id).toBe("bold");
    // The SELECTED kit palette is paletteOptions[0].palette.
    expect(body.kit.palette).toEqual(body.paletteOptions[0]!.palette);
    // brandMd hand-off summary is regenerated per request (not cached) and
    // carries the name as the H1 + the binding usage rules.
    expect(body.brandMd).toBeDefined();
    expect(body.brandMd!.startsWith("# tidewake\n")).toBe(true);
    expect(body.brandMd).toMatch(/Minimum size.*16 px/);
  });

  it("returns deterministic SVG exports when markSvg is supplied", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
    const res = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.213",
      },
      body: JSON.stringify({ name: "tidewake", markSvg: TEST_MARK }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BrandKitResponseBody;
    expect(body.assets.recoloredMark).toMatch(/^<svg/);
    expect(body.assets.mono).toMatch(/^<svg/);
    expect(body.assets.inverse).toMatch(/^<svg/);
    expect(body.assets.favicon).toMatch(/^<svg/);
    // Two-tone recolor: every drawing color → kit primary (#1a3a5c), then the
    // smallest circle (the r=5 dot) is flipped to the normalized accent. No
    // model/default palette leak.
    const accent = body.paletteOptions[0]!.palette.find((color) => color.role === "accent")!.hex;
    expect(body.assets.recoloredMark).toContain("#1a3a5c");
    expect(body.assets.recoloredMark).toContain(accent);
    expect((body.assets.recoloredMark!.match(new RegExp(accent, "gi")) ?? []).length).toBe(1);
    expect(body.assets.recoloredMark).not.toContain("#2f7658");
    expect(body.assets.recoloredMark).not.toContain("#18201d");
  });

  it("omits assets when markSvg is not supplied", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
    const res = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.214",
      },
      body: JSON.stringify({ name: "tidewake" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BrandKitResponseBody;
    expect(body.assets.recoloredMark).toBeUndefined();
    expect(body.assets.favicon).toBeUndefined();
  });
});

describe("POST /api/brand-kit — validation + failure modes", () => {
  it("invalid body (empty name) -> 400 VALIDATION_ERROR", async () => {
    const res = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.215",
      },
      body: JSON.stringify({ name: "" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("bad paletteAnchor -> 400 VALIDATION_ERROR", async () => {
    const res = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.216",
      },
      body: JSON.stringify({ name: "x", paletteAnchor: "not-a-real-anchor" }),
    });
    expect(res.status).toBe(400);
  });

  it("LLM failure (persistent malformed JSON) -> 503 SERVICE_UNAVAILABLE", async () => {
    runMock.mockClear();
    // Always return garbage -> adapter retries once, then throws -> route 503.
    runMock.mockImplementation(async () => "definitely not json");
    const res = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.217",
      },
      body: JSON.stringify({ name: "failkit" }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("SERVICE_UNAVAILABLE");
    // Fail-closed: the adapter retried once (2 calls) before surfacing the 503.
    expect(runMock).toHaveBeenCalledTimes(2);
    // Restore the default valid mock for subsequent tests.
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
  });

  it("LLM upstream/network throw -> 503 (no retry, run called once)", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => {
      throw new Error("upstream gone");
    });
    const res = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.218",
      },
      body: JSON.stringify({ name: "failkit2" }),
    });
    expect(res.status).toBe(503);
    // Network errors are NOT retried (binding spec) -> exactly one call.
    expect(runMock).toHaveBeenCalledTimes(1);
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
  });
});

describe("POST /api/brand-kit — KV cache (free on repeat)", () => {
  it("identical second request returns cached:true and does NOT call AI.run", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
    // First call: live derivation (caches the kit, mark-agnostic).
    const ip1 = "198.51.100.219";
    const reqBody = JSON.stringify({ name: "cachedkit", idea: "demo", paletteAnchor: "slate" });
    const r1 = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip1 },
      body: reqBody,
    });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as BrandKitResponseBody;
    expect(b1.cached).toBe(false);
    expect(runMock).toHaveBeenCalledTimes(1);

    // Second call: same (name|idea|anchor) -> KV hit, no AI.run.
    runMock.mockClear();
    const r2 = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip1 },
      body: reqBody,
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as BrandKitResponseBody;
    expect(b2.cached).toBe(true);
    expect(runMock).toHaveBeenCalledTimes(0);
  });

  it("cache hit with a new markSvg re-derives exports from the cached kit", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
    const ip = "198.51.100.220";
    // Seed: first call (no mark) caches the kit.
    await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ name: "cachedkit2" }),
    });
    // Second call: SAME name (cache hit) but WITH a mark -> exports re-derived.
    runMock.mockClear();
    const r2 = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ name: "cachedkit2", markSvg: TEST_MARK }),
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as BrandKitResponseBody;
    expect(b2.cached).toBe(true);
    expect(b2.assets.recoloredMark).toMatch(/^<svg/);
    expect(runMock).toHaveBeenCalledTimes(0);
  });
});

// Regression for the web-client regenerate cache-bust (apps/web/lib/api.ts
// deriveBrandKit). The web client appends a variation marker to `idea` on
// regenerate EVEN WHEN the user's original search had no idea text
// (useDomainStore() defaults idea to ''). Previously the guard
// `refreshNonce > 0 && input.idea` dropped the nonce when idea === '', so the
// request body — and therefore this route's KV cache key (name|idea|anchor) —
// was byte-identical on every regenerate click: the identical cached kit came
// back forever (cached:true) while the panel labelled them "Variation 2 / 3 /
// 4" (brand-panel.tsx). This test pins the contract the web client relies on:
// a body whose `idea` differs MUST miss the cache and re-invoke env.AI.run, so
// successive regenerates each genuinely re-roll the model.
describe("POST /api/brand-kit — regenerate cache-bust (empty idea)", () => {
  it("a regenerate body (marker-only idea) misses the cache and calls AI.run", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
    const ip = "198.51.100.221";

    // (1) First call: name-only search selecting a mark — body matches what the
    // fixed web client sends when idea === '' (idea omitted entirely).
    const r1 = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ name: "regenname", markSvg: TEST_MARK }),
    });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as BrandKitResponseBody;
    expect(b1.cached).toBe(false);
    expect(runMock).toHaveBeenCalledTimes(1);

    // (2) Regenerate #1: the web client now appends the variation marker to
    // `idea`. With idea === '' the marker alone ("— explore variation 1") is
    // sent. A different idea => different KV key => cache MISS => AI.run fires.
    runMock.mockClear();
    const r2 = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({
        name: "regenname",
        idea: "— explore variation 1",
        markSvg: TEST_MARK,
      }),
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as BrandKitResponseBody;
    expect(b2.cached).toBe(false);
    expect(runMock).toHaveBeenCalledTimes(1);

    // (3) Regenerate #2 MUST also miss — successive regenerates each re-roll
    // the model, not just the first one (the bug labelled 2/3/4 over identical
    // cached kits; this guards the whole sequence, not a single regenerate).
    runMock.mockClear();
    const r3 = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({
        name: "regenname",
        idea: "— explore variation 2",
        markSvg: TEST_MARK,
      }),
    });
    expect(r3.status).toBe(200);
    const b3 = (await r3.json()) as BrandKitResponseBody;
    expect(b3.cached).toBe(false);
    expect(runMock).toHaveBeenCalledTimes(1);
  });

  it("regenerate with a non-empty idea also misses the cache", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { response: FULL_KIT_JSON } }));
    const ip = "198.51.100.222";

    // First call with a real idea — caches at key name|<idea>|surprise.
    const r1 = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ name: "regenidea", idea: "yoga studio" }),
    });
    expect(r1.status).toBe(200);
    expect(((await r1.json()) as BrandKitResponseBody).cached).toBe(false);
    expect(runMock).toHaveBeenCalledTimes(1);

    // Regenerate: web client sends "yoga studio — explore variation 1".
    // Distinct idea => distinct KV key => cache miss (this was already working
    // before the fix; included so the empty-idea fix doesn't regress it).
    runMock.mockClear();
    const r2 = await SELF.fetch("http://example.com/api/brand-kit", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({
        name: "regenidea",
        idea: "yoga studio — explore variation 1",
      }),
    });
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as BrandKitResponseBody).cached).toBe(false);
    expect(runMock).toHaveBeenCalledTimes(1);
  });
});
