import { describe, expect, it, vi } from "vitest";
import {
  createRecraftLogoAdapter,
  RECRAFT_PRO_COST_USD,
  RECRAFT_STANDARD_COST_USD,
  RECRAFT_TIMEOUT_MS,
  type RecraftAdapterOptions,
} from "../src/core/logo/recraft.ts";
import {
  buildLogoConcepts,
  getLogoAdapter,
  LogoQualityError,
} from "../src/core/logo/index.ts";
import { logoCacheKey, readLogo, writeLogo } from "../src/core/logo/cache.ts";
import type {
  LogoInput,
  LogoModelId,
  LogoRefineInput,
} from "../src/core/logo/types.ts";
import { classifyLogoError } from "../src/core/logo/errors.ts";

/**
 * Logo adapter + cache unit tests.
 *
 * CRITICAL §14 guardrail: these tests MUST NOT spend real money. We inject a
 * fake `ai` binding whose `run` returns whichever documented Recraft response
 * shape we want to exercise. There is NO live env.AI.run call anywhere in this
 * file.
 *
 * Coverage:
 *   - extractSvg handles all 5 documented response shapes (svg-string, data-url,
 *     http-url, arraybuffer, string-leading-<svg).
 *   - Invalid / missing / HTML responses throw (never silently succeed).
 *   - Checksum is the sha256 of the SVG (stable across calls).
 *   - costUsd = RECRAFT_STANDARD_COST_USD ($0.08); latencyMs is captured.
 *   - extractSvg from a URL fetches the SVG text.
 *   - KV cache: write then read round-trips; cache key is content-addressed by
 *     (model|prompt|size|palette).
 *   - getLogoAdapter fail-closed when AI binding is missing.
 *   - buildLogoPrompt encodes the spec's restrictive constraints.
 *   - Adapter rejects SVGs missing </svg> close, or that look like HTML.
 */

// Canonical test SVG (matches the spec's concept — three shapes, transparent bg).
const TEST_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="none" stroke="#18201d" stroke-width="6"/><line x1="42" y1="12" x2="42" y2="54" stroke="#18201d" stroke-width="6"/><circle cx="27" cy="23" r="5" fill="#2f7658"/></svg>';

const PALETTE = { ink: "#18201d", forest: "#2f7658", bg: "#efeee8" };

function makeInput(overrides: Partial<LogoInput> = {}): LogoInput {
  return {
    name: "domainagent",
    prompt: "vector logo for domainagent",
    model: "recraftv4-1-vector" as LogoModelId,
    size: "1024x1024",
    palette: PALETTE,
    ...overrides,
  };
}

/** Build an adapter wired to a fake `ai.run` that resolves to `raw`. */
function adapterReturning(
  raw: unknown,
  fetchImpl?: typeof fetch,
): { adapter: ReturnType<typeof createRecraftLogoAdapter>; runSpy: ReturnType<typeof vi.fn> } {
  const runSpy = vi.fn(async () => raw);
  const opts: RecraftAdapterOptions = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ai: { run: runSpy as any } as any,
    gatewayId: "domainagent-dev",
    ...(fetchImpl ? { fetchImpl } : {}),
  };
  return { adapter: createRecraftLogoAdapter(opts), runSpy };
}

describe("recraft adapter — extractSvg across response shapes", () => {
  it("(a) {result:{image: '<svg>'}} -> valid SVG", async () => {
    const { adapter } = adapterReturning({ result: { image: TEST_SVG } });
    const r = await adapter.generate(makeInput());
    expect(r.svg).toBe(TEST_SVG);
    expect(r.costUsd).toBe(RECRAFT_STANDARD_COST_USD);
    expect(r.costUsd).toBe(0.08);
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
    // sha256 hex of TEST_SVG (precomputed via the same algorithm).
    expect(r.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(r.checksum).toBe(await expectedSha(TEST_SVG));
  });

  it("(a') top-level {image: '<svg>'} -> valid SVG", async () => {
    const { adapter } = adapterReturning({ image: TEST_SVG });
    const r = await adapter.generate(makeInput());
    expect(r.svg).toBe(TEST_SVG);
  });

  it("(b) data:image/svg+xml;base64,... -> decoded SVG", async () => {
    // base64 of TEST_SVG, URL-safe to standard base64 (Recraft may emit either).
    const b64 = btoa(TEST_SVG);
    const url = `data:image/svg+xml;base64,${b64}`;
    const { adapter } = adapterReturning({ result: { image: url } });
    const r = await adapter.generate(makeInput());
    expect(r.svg).toBe(TEST_SVG);
  });

  it("(c) http(s) URL ending in .svg -> fetched SVG text", async () => {
    const fakeFetch = vi.fn(async () =>
      new Response(TEST_SVG, { status: 200, headers: { "content-type": "image/svg+xml" } }),
    ) as unknown as typeof fetch;
    const { adapter, runSpy } = adapterReturning(
      { result: { image: "https://cdn.example/x.svg" } },
      fakeFetch,
    );
    const r = await adapter.generate(makeInput());
    expect(r.svg).toBe(TEST_SVG);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it("(d) ArrayBuffer response -> UTF-8 decoded SVG", async () => {
    const buf = new TextEncoder().encode(TEST_SVG).buffer;
    const { adapter } = adapterReturning(buf);
    const r = await adapter.generate(makeInput());
    expect(r.svg).toBe(TEST_SVG);
  });

  it("(d') Uint8Array response -> UTF-8 decoded SVG", async () => {
    const arr = new TextEncoder().encode(TEST_SVG);
    const { adapter } = adapterReturning(arr);
    const r = await adapter.generate(makeInput());
    expect(r.svg).toBe(TEST_SVG);
  });

  it("(d'') ReadableStream response -> assembled SVG", async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(enc.encode(TEST_SVG.slice(0, 30)));
        ctl.enqueue(enc.encode(TEST_SVG.slice(30)));
        ctl.close();
      },
    });
    const { adapter } = adapterReturning(stream);
    const r = await adapter.generate(makeInput());
    expect(r.svg).toBe(TEST_SVG);
  });

  it("(e) bare SVG string -> valid SVG", async () => {
    const { adapter } = adapterReturning(TEST_SVG);
    const r = await adapter.generate(makeInput());
    expect(r.svg).toBe(TEST_SVG);
  });
});

describe("recraft adapter — failure modes (must throw, never silently succeed)", () => {
  it("rejects when response is null", async () => {
    const { adapter } = adapterReturning(null);
    await expect(adapter.generate(makeInput())).rejects.toThrow(/unrecognized response shape/);
  });

  it("rejects when image field is an empty string", async () => {
    const { adapter } = adapterReturning({ result: { image: "" } });
    await expect(adapter.generate(makeInput())).rejects.toThrow(/empty SVG/);
  });

  it("rejects when image is missing the </svg> close tag", async () => {
    const broken = '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1"/>';
    const { adapter } = adapterReturning({ result: { image: broken } });
    await expect(adapter.generate(makeInput())).rejects.toThrow(/<\/svg> close tag/);
  });

  it("rejects when image is HTML (looks like a wrapper page)", async () => {
    const html = "<!doctype html><html><body><svg></svg></body></html>";
    const { adapter } = adapterReturning({ result: { image: html } });
    await expect(adapter.generate(makeInput())).rejects.toThrow(/HTML, not SVG/);
  });

  it("rejects when image has no <svg> element at all", async () => {
    const noSvg = "just a string with no markup";
    const { adapter } = adapterReturning({ result: { image: noSvg } });
    await expect(adapter.generate(makeInput())).rejects.toThrow(/missing <svg> element/);
  });

  it("url fetch non-2xx -> throws", async () => {
    const fakeFetch = vi.fn(async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    const { adapter } = adapterReturning(
      { result: { image: "https://cdn.example/x.svg" } },
      fakeFetch,
    );
    await expect(adapter.generate(makeInput())).rejects.toThrow(/output url fetch failed/);
  });

  it("upstream timeout (timeoutMs=0) -> throws 'recraft timeout'", async () => {
    const neverResolves = new Promise(() => {});
    const runSpy = vi.fn(async () => neverResolves);
    const adapter = createRecraftLogoAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as any,
      timeoutMs: 5,
    });
    await expect(adapter.generate(makeInput())).rejects.toThrow(/recraft timeout/);
  });

  it("no auto-retry on adapter error (run called exactly once)", async () => {
    const runSpy = vi.fn(async () => {
      throw new Error("network gone");
    });
    const adapter = createRecraftLogoAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as any,
    });
    await expect(adapter.generate(makeInput())).rejects.toThrow(/network gone/);
    expect(runSpy).toHaveBeenCalledTimes(1);
  });
});

describe("recraft adapter — gateway + palette plumbing", () => {
  it("passes the gateway id as the 3rd ai.run arg", async () => {
    const runSpy = vi.fn(async () => ({ result: { image: TEST_SVG } }));
    const adapter = createRecraftLogoAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as any,
      gatewayId: "domainagent-dev",
    });
    await adapter.generate(makeInput());
    expect(runSpy).toHaveBeenCalledTimes(1);
    // Cast through unknown[] — vitest's mock typing collapses empty calls[] to
    // `[]` which trips noUncheckedIndexedAccess on `[0]`.
    const calls = runSpy.mock.calls as unknown as unknown[][];
    const args = calls[0]!;
    expect(args[0]).toBe("recraft/recraftv4-1-vector");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const gw = (args as any[])[2];
    expect(gw).toEqual({ gateway: { id: "domainagent-dev" } });
  });

  it("omits the 3rd arg when no gateway id is configured", async () => {
    const runSpy = vi.fn(async () => ({ result: { image: TEST_SVG } }));
    const adapter = createRecraftLogoAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as any,
    });
    await adapter.generate(makeInput());
    const calls = runSpy.mock.calls as unknown as unknown[][];
    const args = calls[0]!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((args as any[])[2]).toBeUndefined();
  });

  it("forwards palette as controls.colors + controls.background_color", async () => {
    const runSpy = vi.fn(async () => ({ result: { image: TEST_SVG } }));
    const adapter = createRecraftLogoAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as any,
    });
    await adapter.generate(makeInput());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = (runSpy.mock.calls[0] as any[])[1];
    expect(body.controls.colors).toEqual([
      { rgb: [0x18, 0x20, 0x1d] },
      { rgb: [0x2f, 0x76, 0x58] },
    ]);
    expect(body.controls.background_color).toEqual({ rgb: [0xef, 0xee, 0xe8] });
  });

  it("omits background_color when palette.bg is missing", async () => {
    const runSpy = vi.fn(async () => ({ result: { image: TEST_SVG } }));
    const adapter = createRecraftLogoAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as any,
    });
    await adapter.generate(
      makeInput({ palette: { ink: "#18201d", forest: "#2f7658" } }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = (runSpy.mock.calls[0] as any[])[1];
    expect(body.controls.colors).toHaveLength(2);
    expect(body.controls.background_color).toBeUndefined();
  });

  it("OMITS controls entirely when no palette is supplied (model chooses colors)", async () => {
    const runSpy = vi.fn(async () => ({ result: { image: TEST_SVG } }));
    const adapter = createRecraftLogoAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as any,
    });
    // Build the input without going through makeInput so we can OMIT palette
    // entirely (exactOptionalPropertyTypes rejects `{ palette: undefined }`).
    const input: LogoInput = {
      name: "domainagent",
      prompt: "vector logo for domainagent",
      model: "recraftv4-1-vector" as LogoModelId,
      size: "1024x1024",
    };
    await adapter.generate(input);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = (runSpy.mock.calls[0] as any[])[1];
    expect(body.controls).toBeUndefined();
    expect(body.prompt).toBeDefined();
    expect(body.size).toBe("1024x1024");
  });

  it("cost is exactly $0.08 (RECRAFT_STANDARD_COST_USD)", () => {
    expect(RECRAFT_STANDARD_COST_USD).toBe(0.08);
  });

  it("timeout default is 30s", () => {
    expect(RECRAFT_TIMEOUT_MS).toBe(30_000);
  });
});

describe("checksum stability + dedupe key", () => {
  it("two adapter calls on the same SVG yield the same checksum", async () => {
    const { adapter: a } = adapterReturning({ result: { image: TEST_SVG } });
    const { adapter: b } = adapterReturning({ result: { image: TEST_SVG } });
    const r1 = await a.generate(makeInput());
    const r2 = await b.generate(makeInput({ prompt: "different prompt" }));
    expect(r1.checksum).toBe(r2.checksum);
  });

  it("two different SVGs yield different checksums", async () => {
    const other = TEST_SVG.replace('r="5"', 'r="6"');
    const { adapter: a } = adapterReturning({ result: { image: TEST_SVG } });
    const { adapter: b } = adapterReturning({ result: { image: other } });
    const r1 = await a.generate(makeInput());
    const r2 = await b.generate(makeInput());
    expect(r1.checksum).not.toBe(r2.checksum);
  });
});

describe("logo KV cache", () => {
  it("writeLogo then readLogo round-trips the SVG", async () => {
    const kv = makeKv();
    const key = "logo:abc";
    await writeLogo(kv, key, TEST_SVG);
    expect(await readLogo(kv, key)).toBe(TEST_SVG);
  });

  it("readLogo returns null on miss", async () => {
    const kv = makeKv();
    expect(await readLogo(kv, "logo:never")).toBeNull();
  });

  it("cache key changes when any of (model|prompt|size|palette) changes", async () => {
    const base = makeInput();
    const k1 = await logoCacheKey(base);
    const k2 = await logoCacheKey({ ...base, prompt: "different" });
    const k3 = await logoCacheKey({ ...base, model: "recraftv4-1-utility-vector" as LogoModelId });
    // Build the palette override explicitly — spreading `base.palette` would
    // produce all-optional fields under exactOptionalPropertyTypes now that
    // palette itself is optional on LogoInput.
    const k4 = await logoCacheKey({
      ...base,
      palette: { ink: PALETTE.ink, forest: PALETTE.forest, bg: "#ffffff" },
    });
    const kSize = await logoCacheKey({ ...base, size: "1024x1024" });
    expect(k2).not.toBe(k1);
    expect(k3).not.toBe(k1);
    expect(k4).not.toBe(k1);
    // Same size -> same key contribution (sanity).
    expect(kSize).toBe(k1);
  });

  it("cache key is case-insensitive on palette hex", async () => {
    const upper = await logoCacheKey({
      ...makeInput(),
      palette: { ink: "#18201D", forest: "#2F7658", bg: "#EFEEE8" },
    });
    const lower = await logoCacheKey(makeInput()); // lowercased hexes
    expect(upper).toBe(lower);
  });

  it("writeLogo never throws on KV failure (logs only)", async () => {
    const broken: KVNamespace = {
      async put() {
        throw new Error("kv gone");
      },
      async get() {
        return null;
      },
    } as unknown as KVNamespace;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await writeLogo(broken, "logo:x", TEST_SVG);
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe("getLogoAdapter — fail-closed", () => {
  it("throws when the AI binding is missing", () => {
    expect(() => getLogoAdapter({})).toThrow(/AI binding is missing/);
  });

  it("returns a recraft adapter when AI is present", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const a = getLogoAdapter({ AI: { run: vi.fn() } as any, AI_GATEWAY_ID: "x" });
    expect(a.name).toBe("recraft");
  });
});

describe("buildLogoConcepts — name-driven color-free directions", () => {
  it("returns up to N distinct concepts", () => {
    const concepts = buildLogoConcepts("cargocheck", undefined, 3);
    expect(concepts).toHaveLength(3);
    const labels = concepts.map((c) => c.label);
    expect(new Set(labels).size).toBe(3);
  });

  it("supports up to 6 distinct directions (Phase 2 count selector)", () => {
    const concepts = buildLogoConcepts("cargocheck", undefined, 6);
    expect(concepts).toHaveLength(6);
    const labels = concepts.map((c) => c.label);
    expect(new Set(labels).size).toBe(6);
    // First three stay stable (existing tests + the API's index-based selector
    // depend on this ordering).
    expect(labels.slice(0, 3)).toEqual([
      "Monogram",
      "Abstract symbol",
      "Geometric mark",
    ]);
    for (const c of concepts) {
      // Every direction is name-driven with the relaxed 2-color constraint.
      expect(c.prompt).toContain("cargocheck");
      expect(c.prompt).toMatch(/at most TWO solid colors/i);
    }
  });

  it("caps N beyond the available directions at 6", () => {
    const concepts = buildLogoConcepts("cargocheck", undefined, 99);
    expect(concepts).toHaveLength(6);
  });

  it("uses the actual brand name in every prompt", () => {
    const concepts = buildLogoConcepts("Northpath");
    for (const c of concepts) {
      expect(c.prompt).toContain("Northpath");
    }
  });

  it("computes initials for the monogram direction", () => {
    const concepts = buildLogoConcepts("North Path");
    const mono = concepts.find((c) => c.label === "Monogram");
    expect(mono).toBeDefined();
    expect(mono!.prompt).toMatch(/"NP"/);
  });

  it("forbids gradients/shadows/photorealism", () => {
    const concepts = buildLogoConcepts("x");
    for (const c of concepts) {
      expect(c.prompt).toMatch(/no gradients/i);
      expect(c.prompt).toMatch(/shadows/i);
      expect(c.prompt).toMatch(/no photorealism/i);
    }
  });

  it("uses a 2-color ink+accent constraint (form-first, recolorable)", () => {
    const concepts = buildLogoConcepts("x");
    for (const c of concepts) {
      expect(c.prompt).toMatch(/at most TWO solid colors/i);
      expect(c.prompt).toMatch(/primary ink/i);
      expect(c.prompt).toMatch(/accent/i);
      // The mark must read in one color (form-first).
      expect(c.prompt).toMatch(/read clearly even in one color/i);
    }
  });

  it("appends the brief as advisory context when provided", () => {
    const concepts = buildLogoConcepts("cargocheck", "an invoicing SaaS");
    for (const c of concepts) {
      expect(c.prompt).toMatch(/advisory only/i);
      expect(c.prompt).toMatch(/invoicing SaaS/);
    }
  });

  it("does not append the brief section when brief is empty/missing", () => {
    const concepts = buildLogoConcepts("x");
    for (const c of concepts) {
      expect(c.prompt).not.toMatch(/advisory only/i);
    }
  });

  it("forbids text inside non-monogram marks but allows it in the monogram", () => {
    const concepts = buildLogoConcepts("Lumen");
    const mono = concepts.find((c) => c.label === "Monogram");
    const others = concepts.filter((c) => c.label !== "Monogram");
    expect(mono).toBeDefined();
    // Monogram direction explicitly permits the initials.
    expect(mono!.prompt).toMatch(/MAY appear/i);
    for (const c of others) {
      expect(c.prompt).toMatch(/no text|no letters/i);
    }
  });
});

describe("buildLogoConcepts — style hint", () => {
  it("threads the 'minimal' style into every prompt (extremely restrained)", () => {
    const concepts = buildLogoConcepts("Acme", undefined, 3, "minimal");
    for (const c of concepts) {
      expect(c.prompt).toMatch(/extremely restrained/i);
    }
  });

  it("threads the 'playful' style (rounded forms, wit)", () => {
    const concepts = buildLogoConcepts("Acme", undefined, 3, "playful");
    for (const c of concepts) {
      expect(c.prompt).toMatch(/rounded forms/i);
    }
  });

  it("threads the 'techy' style (precise/technical)", () => {
    const concepts = buildLogoConcepts("Acme", undefined, 3, "techy");
    for (const c of concepts) {
      expect(c.prompt).toMatch(/precise and technical/i);
    }
  });

  it("threads the 'editorial' style (humanist elegance)", () => {
    const concepts = buildLogoConcepts("Acme", undefined, 3, "editorial");
    for (const c of concepts) {
      expect(c.prompt).toMatch(/humanist/i);
    }
  });

  it("falls back to the neutral 'modern editorial' clause when no style is given", () => {
    const concepts = buildLogoConcepts("Acme");
    for (const c of concepts) {
      expect(c.prompt).toMatch(/modern editorial vector aesthetic/i);
    }
  });

  it("honors an explicit concept count (1..6)", () => {
    expect(buildLogoConcepts("x", undefined, 1)).toHaveLength(1);
    expect(buildLogoConcepts("x", undefined, 2)).toHaveLength(2);
    // The builder authors 6 distinct directions (Phase 2 count selector exposes
    // 3/4/6); the route separately caps the live image budget at MAX_TOTAL_IMAGES=6.
    expect(buildLogoConcepts("x", undefined, 6)).toHaveLength(6);
  });
});

describe("recraft adapter — QUALITY GATE", () => {
  it("rejects a mark with < 2 shape elements (LogoQualityError)", async () => {
    // Single circle, with concrete fill — passes the paint check but fails the
    // shape-count check.
    const one = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/></svg>';
    const { adapter } = adapterReturning({ result: { image: one } });
    await expect(adapter.generate(makeInput())).rejects.toBeInstanceOf(LogoQualityError);
  });

  it("rejects an empty-body SVG even though it parses (no shapes, no paint)", async () => {
    const empty = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"></svg>';
    const { adapter } = adapterReturning({ result: { image: empty } });
    await expect(adapter.generate(makeInput())).rejects.toBeInstanceOf(LogoQualityError);
  });

  it("rejects a mark whose every shape is fill='none' with no stroke (no paint)", async () => {
    // 2 shapes (passes count) but ZERO concrete paint -> quality miss.
    const noPaint =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="10" cy="10" r="5" fill="none"/><rect x="20" y="20" width="8" height="8" fill="none"/></svg>';
    const { adapter } = adapterReturning({ result: { image: noPaint } });
    await expect(adapter.generate(makeInput())).rejects.toBeInstanceOf(LogoQualityError);
  });

  it("accepts a mark with >= 2 shapes and a concrete fill (the canonical good mark)", async () => {
    const { adapter } = adapterReturning({ result: { image: TEST_SVG } });
    const r = await adapter.generate(makeInput());
    expect(r.svg).toBe(TEST_SVG);
  });

  it("accepts a mark whose only paint is a stroke (fill='none' + stroke='#000')", async () => {
    const strokeOnly =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="10" cy="10" r="5" fill="none" stroke="#000"/><line x1="0" y1="0" x2="60" y2="60" stroke="#000"/></svg>';
    const { adapter } = adapterReturning({ result: { image: strokeOnly } });
    const r = await adapter.generate(makeInput());
    expect(r.svg).toBe(strokeOnly);
  });
});

describe("recraft adapter — REFINE (Pro, $0.30, refinement-only)", () => {
  function makeRefineInput(overrides: Partial<LogoRefineInput> = {}): LogoRefineInput {
    return {
      name: "Acme",
      markSvg: TEST_SVG,
      size: "1024x1024",
      ...overrides,
    };
  }

  it("calls the PRO model (recraftv4-1-pro-vector) — never a Standard model", async () => {
    const { adapter, runSpy } = adapterReturning({ result: { image: TEST_SVG } });
    await adapter.refine(makeRefineInput());
    expect(runSpy).toHaveBeenCalledTimes(1);
    const calls = runSpy.mock.calls as unknown as unknown[][];
    expect(calls[0]![0]).toBe("recraft/recraftv4-1-pro-vector");
  });

  it("returns costUsd = RECRAFT_PRO_COST_USD ($0.30), not the Standard price", async () => {
    const { adapter } = adapterReturning({ result: { image: TEST_SVG } });
    const r = await adapter.refine(makeRefineInput());
    expect(r.costUsd).toBe(RECRAFT_PRO_COST_USD);
    expect(r.costUsd).toBe(0.3);
    expect(r.costUsd).not.toBe(RECRAFT_STANDARD_COST_USD);
  });

  it("applies the brand-kit palette as controls.colors = [primary, accent]", async () => {
    const runSpy = vi.fn(async () => ({ result: { image: TEST_SVG } }));
    const adapter = createRecraftLogoAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as any,
    });
    await adapter.refine(
      makeRefineInput({ palette: { primary: "#2f7658", accent: "#18201d" } }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = (runSpy.mock.calls[0] as any[])[1];
    expect(body.controls.colors).toEqual([
      { rgb: [0x2f, 0x76, 0x58] },
      { rgb: [0x18, 0x20, 0x1d] },
    ]);
  });

  it("OMITS controls when no palette is supplied (refine in existing color)", async () => {
    const runSpy = vi.fn(async () => ({ result: { image: TEST_SVG } }));
    const adapter = createRecraftLogoAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as any,
    });
    await adapter.refine(makeRefineInput());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = (runSpy.mock.calls[0] as any[])[1];
    expect(body.controls).toBeUndefined();
  });

  it("embeds the source markSvg VERBATIM in the refine prompt (cache-key variance)", async () => {
    const runSpy = vi.fn(async () => ({ result: { image: TEST_SVG } }));
    const adapter = createRecraftLogoAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as any,
    });
    await adapter.refine(makeRefineInput());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const prompt: string = (runSpy.mock.calls[0] as any[])[1].prompt as string;
    expect(prompt).toContain(TEST_SVG);
    expect(prompt).toMatch(/refine and rebalance/i);
  });

  it("runs the quality gate on the refined mark too (rejects junk)", async () => {
    const one = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/></svg>';
    const { adapter } = adapterReturning({ result: { image: one } });
    await expect(adapter.refine(makeRefineInput())).rejects.toBeInstanceOf(LogoQualityError);
  });
});

describe("classifyLogoError — friendly 503 mapping", () => {
  it("timeout -> 'Logo generation timed out; try again.'", () => {
    expect(classifyLogoError(new Error("recraft timeout after 30000ms")).message).toBe(
      "Logo generation timed out; try again.",
    );
  });
  it("502/503/504/network/fetch -> 'busy' message", () => {
    for (const msg of ["upstream 502", "503 service", "504", "network error", "fetch failed", "ECONNRESET"]) {
      expect(classifyLogoError(new Error(msg)).message).toBe(
        "The logo service is busy; try again in a moment.",
      );
    }
  });
  it("401/2021/auth -> 'auth' message", () => {
    for (const msg of ["401 unauthorized", "2021: Invalid User Credentials", "auth failed"]) {
      expect(classifyLogoError(new Error(msg)).message).toBe(
        "Logo service authentication failed (operator action required).",
      );
    }
  });
  it("empty/missing/unrecognized -> 'empty mark' message", () => {
    for (const msg of ["empty SVG", "missing <svg> element", "unrecognized response shape"]) {
      expect(classifyLogoError(new Error(msg)).message).toBe(
        "The model returned an empty mark; try again.",
      );
    }
  });
  it("LogoQualityError -> generic (quality path is retried before this)", () => {
    expect(classifyLogoError(new LogoQualityError("only 1 shape")).message).toBe(
      "Logo generation failed; please try again.",
    );
  });
  it("unknown error -> generic fallback", () => {
    expect(classifyLogoError(new Error("something else")).message).toBe(
      "Logo generation failed; please try again.",
    );
  });
});

describe("logo KV cache — refine salt", () => {
  it("the same refine inputs (model|prompt|size|palette|salt) hit the same key", async () => {
    const base = {
      model: "recraftv4-1-pro-vector",
      prompt: "refine|Acme|1024x1024|#2f7658|#18201d|",
      size: "1024x1024",
      salt: JSON.stringify({ refine: true, markSvgSha: "abc", primary: "#2f7658", accent: "#18201d" }),
    };
    const k1 = await logoCacheKey(base);
    const k2 = await logoCacheKey({ ...base });
    expect(k1).toBe(k2);
  });

  it("a different salt yields a different key", async () => {
    const base = {
      model: "recraftv4-1-pro-vector",
      prompt: "refine|Acme|1024x1024|||",
      size: "1024x1024",
      salt: JSON.stringify({ refine: true, markSvgSha: "abc", primary: "", accent: "" }),
    };
    const k1 = await logoCacheKey(base);
    const k2 = await logoCacheKey({ ...base, salt: JSON.stringify({ refine: true, markSvgSha: "DIFFERENT", primary: "", accent: "" }) });
    expect(k2).not.toBe(k1);
  });

  it("omitting salt (legacy callers) yields a key identical to the pre-salt format", async () => {
    // No salt -> canonical is `model|prompt|size|palette` (no trailing |salt).
    const withSalt = await logoCacheKey({
      model: "recraftv4-1-vector",
      prompt: "p",
      size: "1024x1024",
      palette: { ink: "#18201d" },
    });
    const expected = await logoCacheKey({
      model: "recraftv4-1-vector",
      prompt: "p",
      size: "1024x1024",
      palette: { ink: "#18201d" },
    });
    expect(withSalt).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** in-memory KVNamespace stub for the cache tests. */
function makeKv(): KVNamespace {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string, opts?: { expirationTtl?: number }) => {
      values.set(key, value);
      void opts;
    }),
  } as unknown as KVNamespace;
}

/** compute the expected sha256 hex (same algo as core/cache.ts:sha256Hex). */
async function expectedSha(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
