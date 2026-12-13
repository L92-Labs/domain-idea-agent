import { describe, expect, it } from "vitest";
// Committed reference files are loaded via Vite's ?raw loader (the SAME pattern
// apps/api/test/mcp.test.ts uses for the MCP snapshots). The cloudflare:test
// pool runs in a Worker isolate that cannot read the host filesystem via
// node:fs at runtime; ?raw inlines each file at test-transform time, so the
// sync check works inside the pool.
import committedOpenapi from "../../../docs/openapi.json?raw";
import committedMarkdown from "../../../docs/api-reference.md?raw";
import { buildApiReferenceMarkdown, buildOpenApiDocument } from "../src/docs/index.ts";

/**
 * M4.1 — API reference SYNC test.
 *
 * The committed `docs/openapi.json` + `docs/api-reference.md` MUST stay in
 * lockstep with the Zod schemas in packages/schemas and the route catalog in
 * apps/api/src/docs/routes.ts. This test regenerates BOTH artifacts in-memory
 * from the live builders and fails on any byte-level drift.
 *
 * On failure: run `pnpm docs:api` (alias for the Node-pool generator) and
 * commit the resulting diff — do NOT edit the docs by hand.
 *
 * This runs in the DEFAULT `pnpm test` (cloudflare pool), so CI catches a
 * schema change that forgets to regenerate. The generator itself
 * (test/api-reference.gen.test.ts) is excluded from the default run because it
 * writes the host filesystem.
 */
describe("API reference stays in sync with the schemas", () => {
  it("docs/openapi.json matches a fresh buildOpenApiDocument()", () => {
    const fresh = JSON.stringify(buildOpenApiDocument(), null, 2) + "\n";
    expect(
      committedOpenapi,
      "docs/openapi.json is stale. Run `pnpm docs:api` and commit the diff.",
    ).toBe(fresh);
  });

  it("docs/api-reference.md matches a fresh buildApiReferenceMarkdown()", () => {
    const fresh = buildApiReferenceMarkdown();
    expect(
      committedMarkdown,
      "docs/api-reference.md is stale. Run `pnpm docs:api` and commit the diff.",
    ).toBe(fresh);
  });

  it("covers every binding-plan route + the MCP surface", () => {
    // Belt-and-braces: even if the byte comparison passed, assert the required
    // surfaces are present by name. Guards against an accidental catalog trim
    // that happens to produce identical bytes for a smaller doc (e.g. an empty
    // regen). The binding plan requires these eight routes + /mcp.
    const openapi = JSON.parse(committedOpenapi);
    const paths = Object.keys(openapi.paths ?? {});
    const required = [
      "/healthz",
      "/api/suggest",
      "/api/check",
      "/api/namespace",
      "/api/deepcheck",
      "/api/rewrite",
      "/api/watchlist",
      "/mcp",
    ];
    for (const p of required) {
      expect(paths, `generated OpenAPI missing ${p}`).toContain(p);
    }
    // Every required route has a defined operation on its method.
    expect(openapi.paths["/healthz"].get, "/healthz GET").toBeDefined();
    expect(openapi.paths["/api/suggest"].post, "/api/suggest POST").toBeDefined();
    expect(openapi.paths["/api/check"].post, "/api/check POST").toBeDefined();
    expect(openapi.paths["/api/namespace"].post, "/api/namespace POST").toBeDefined();
    expect(openapi.paths["/api/deepcheck"].post, "/api/deepcheck POST").toBeDefined();
    expect(openapi.paths["/api/rewrite"].post, "/api/rewrite POST").toBeDefined();
    expect(openapi.paths["/api/watchlist"].post, "/api/watchlist POST").toBeDefined();
    expect(openapi.paths["/mcp"].post, "/mcp POST").toBeDefined();
    // The Markdown names every required route too.
    for (const p of required) {
      expect(committedMarkdown, `markdown missing ${p}`).toContain(p);
    }
  });

  it("references every component schema via #/components/schemas/ (no leftover draft-07 refs)", () => {
    // The OpenAPI doc must never carry a draft-07 $schema marker or an
    // unresolved #/definitions/ ref (both would break strict OpenAPI 3.1
    // validators). This catches a regression in the json-schema bridge.
    expect(committedOpenapi).not.toContain('"$schema"');
    expect(committedOpenapi).not.toContain("#/definitions/");
    expect(committedOpenapi).toContain("#/components/schemas/");
  });
});
