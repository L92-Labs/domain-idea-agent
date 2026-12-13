/**
 * M4.1 — API reference generator (barrel).
 *
 * Pure builders functions consumed by:
 *   - the Node-pool generator test (apps/api/test/api-reference.gen.test.ts),
 *     which writes `docs/openapi.json` + `docs/api-reference.md`;
 *   - the sync test (apps/api/test/api-reference.sync.test.ts), which
 *     re-derives both in-memory and fails on any byte-level drift vs. the
 *     committed files.
 *
 * Never imported by the Worker entry graph → tree-shaken from the deployed
 * bundle (the zod-to-json-schema devDep stays out of the Worker).
 */
export { buildOpenApiDocument } from "./openapi.ts";
export { buildApiReferenceMarkdown } from "./markdown.ts";
export { ROUTES } from "./routes.ts";
export type { AuthModel, ResponseSpec, RouteSpec } from "./routes.ts";
