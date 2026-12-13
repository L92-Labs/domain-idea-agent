// @vitest-environment node
/**
 * M4.1 — API reference GENERATOR (Node pool, writes the host filesystem).
 *
 * Regenerate the committed reference after changing any Zod schema in
 * packages/schemas OR any entry in apps/api/src/docs/routes.ts:
 *
 *   pnpm docs:api            # alias for the line below
 *   pnpm --filter @domain-idea-agent/api docs:api
 *
 * What it does: call the pure builders in apps/api/src/docs (which source the
 * Zod schemas + the route catalog + the MCP tool metadata) and write two files
 * to the repo-root `docs/` directory:
 *   - docs/openapi.json        (OpenAPI 3.1)
 *   - docs/api-reference.md    (rendered Markdown)
 *
 * The cloudflare-pool sync test (apps/api/test/api-reference.sync.test.ts)
 * then re-derives both in-memory and fails on any byte-level drift vs. the
 * committed files — so a schema change that forgets to regen is caught in the
 * default `pnpm test` run.
 *
 * This file is excluded from apps/api/tsconfig.json (Node globals) and from the
 * default vitest.config.ts (it writes files; the cloudflare pool can't). It
 * runs only via the dedicated vitest.docs.config.ts. Mirrors the MCP snapshot
 * generator (test/mcp-snapshots.gen.test.ts + vitest.snapshots.config.ts).
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildApiReferenceMarkdown, buildOpenApiDocument } from "../src/docs/index.ts";

const DOCS_DIR = resolve(__dirname, "../../../docs");
const OPENAPI_PATH = resolve(DOCS_DIR, "openapi.json");
const MARKDOWN_PATH = resolve(DOCS_DIR, "api-reference.md");

describe("API reference generator", () => {
  it("writes docs/openapi.json + docs/api-reference.md from the live schemas", () => {
    const openapi = buildOpenApiDocument();
    const markdown = buildApiReferenceMarkdown();

    // Sanity: the generated doc covers every required route before we commit
    // it. If a route rename drops a path, this throws and the generator does
    // not write a half-reference.
    const paths = Object.keys(openapi.paths ?? {});
    for (const required of [
      "/healthz",
      "/api/suggest",
      "/api/check",
      "/api/namespace",
      "/api/deepcheck",
      "/api/rewrite",
      "/api/watchlist",
      "/api/watchlist/{id}",
      "/mcp",
    ]) {
      expect(paths, `generated OpenAPI missing ${required}`).toContain(required);
    }

    mkdirSync(DOCS_DIR, { recursive: true });
    writeFileSync(OPENAPI_PATH, JSON.stringify(openapi, null, 2) + "\n", "utf8");
    writeFileSync(MARKDOWN_PATH, markdown, "utf8");
    // biome-ignore lint/suspicious/noConsole: intentional CLI output
    console.log(`[docs:api] wrote ${OPENAPI_PATH}`);
    // biome-ignore lint/suspicious/noConsole: intentional CLI output
    console.log(`[docs:api] wrote ${MARKDOWN_PATH}`);
  });
});
