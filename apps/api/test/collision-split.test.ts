import { describe, expect, it, vi } from "vitest";
import {
  assessCollisionSplit,
  combineCollision,
  namespaceCollision,
} from "../src/core/enrich/collision.ts";

/**
 * M2.4 — collision split (exact namespace vs entity).
 *
 * The combined `collision` rollup stays equal to the M1 `assessCollision`
 * value (backward compatibility). The two new fields decompose it:
 *   exact  — namespace-registry collision
 *   entity — Wikidata entity collision (wider-web footprint folded in upstream)
 */
describe("assessCollisionSplit — M2.4 collision decomposition", () => {
  it("returns 'unlikely' across all three when nothing is taken and no entity", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ search: [] }), { status: 200 }),
    );
    const split = await assessCollisionSplit("neatcare", {
      github: "available",
      npm: "available",
    });
    expect(split.collision).toBe("unlikely");
    expect(split.exact).toBe("unlikely");
    expect(split.entity).toBe("unlikely");
  });

  it("returns 'likely' entity when Wikidata has an exact-label match (and exact stays unlikely)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          search: [{ label: "Stripe", description: "payment company" }],
        }),
        { status: 200 },
      ),
    );
    const split = await assessCollisionSplit("stripe", {
      github: "available",
    });
    // Exact (namespace) is unlikely because nothing is taken; the collision
    // rollup goes 'likely' because Wikidata returned a match.
    expect(split.exact).toBe("unlikely");
    expect(split.entity).toBe("likely");
    expect(split.collision).toBe("likely");
  });

  it("returns 'likely' exact when ≥3 namespaces are taken (independent of Wikidata)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ search: [] }), { status: 200 }),
    );
    const split = await assessCollisionSplit("busyname", {
      github: "taken",
      npm: "taken",
      pypi: "taken",
    });
    expect(split.exact).toBe("likely");
    expect(split.entity).toBe("unlikely");
    expect(split.collision).toBe("likely");
  });

  it("returns 'unknown' entity when Wikidata probe fails", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    const split = await assessCollisionSplit("flakyname", { github: "available" });
    expect(split.exact).toBe("unlikely");
    expect(split.entity).toBe("unknown");
    // Wikidata failed + namespace says unlikely → rollup stays 'unlikely'.
    expect(split.collision).toBe("unlikely");
  });

  it("returns 'unknown' across the board when no signal is usable", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    const split = await assessCollisionSplit("mystery", {});
    expect(split.exact).toBe("unknown");
    expect(split.entity).toBe("unknown");
    expect(split.collision).toBe("unknown");
  });
});

describe("namespaceCollision — pure helper", () => {
  it("returns 'unknown' when no namespace returned a known value", () => {
    expect(namespaceCollision({ github: "unknown", npm: "unknown" })).toBe("unknown");
  });

  it("returns 'likely' when ≥3 namespaces are taken", () => {
    expect(
      namespaceCollision({ github: "taken", npm: "taken", pypi: "taken" }),
    ).toBe("likely");
  });

  it("returns 'unlikely' when some namespaces known and none taken", () => {
    expect(namespaceCollision({ github: "available", npm: "available" })).toBe("unlikely");
  });
});

describe("combineCollision — M1 behavior preserved", () => {
  it("Wikidata true forces 'likely'", () => {
    expect(combineCollision(true, "unlikely")).toBe("likely");
  });
  it("Wikidata false + namespace unlikely → 'unlikely'", () => {
    expect(combineCollision(false, "unlikely")).toBe("unlikely");
  });
  it("Wikidata null (probe failed) → defer to namespace signal", () => {
    expect(combineCollision(null, "likely")).toBe("likely");
    expect(combineCollision(null, "unlikely")).toBe("unlikely");
    expect(combineCollision(null, "unknown")).toBe("unknown");
  });
});
