/**
 * M4.1 — Zod → JSON Schema bridge for the API reference generator.
 *
 * Wraps `zod-to-json-schema` (already a transitive dep via Hono; added here as
 * a direct devDep so pnpm's strict node_modules exposes it). The Worker entry
 * never imports this module, so it is tree-shaken out of the deployed bundle
 * (confirmed by `wrangler deploy --dry-run`).
 *
 * Two post-processing steps make the output OpenAPI-3.1-clean:
 *   1. STRIP the top-level `$schema` (draft-07) marker — OpenAPI `components.
 *      schemas` entries MUST NOT carry their own `$schema`.
 *   2. REWRITE `$ref: "#/definitions/X"` → `$ref: "#/components/schemas/X"` so
 *      the (rare, recursive) internal refs resolve inside an OpenAPI doc.
 *
 * The MCP tool snapshots (apps/api/mcp/snapshots/*.json) keep the raw draft-07
 * output intentionally — that is the wire shape MCP clients see. THIS module
 * is only for the HTTP OpenAPI doc, where the OpenAPI-3.1 rules apply.
 */
import { zodToJsonSchema } from "zod-to-json-schema";
import type { ZodType } from "zod";

/** A JSON Schema object (the subset we emit — we don't need the full type). */
export type JsonSchema = Record<string, unknown>;

/**
 * Convert a named Zod schema into a self-contained JSON Schema object suitable
 * for an OpenAPI `components.schemas` entry.
 *
 * zod-to-json-schema with a `name` returns
 *   `{ $ref: "#/definitions/<name>", definitions: { <name>: { ... } } }`
 * — we unwrap to the inner definition, strip `$schema`, and rewrite any nested
 * `#/definitions/` refs to the OpenAPI component path.
 */
export function zodToComponentSchema(schema: ZodType, name: string): JsonSchema {
  const raw = zodToJsonSchema(schema, name) as unknown as {
    $ref?: string;
    definitions?: Record<string, JsonSchema>;
  } & JsonSchema;
  const def = raw.definitions?.[name] ?? raw;
  return rewriteRefs(stripSchemaKey(def)) as JsonSchema;
}

/**
 * Convert a Zod schema into an INLINE JSON Schema (no name, no $ref wrapper)
 * — used for the Markdown reference where a self-contained block is clearer
 * than a `$ref` into a components map the reader can't see.
 */
export function zodToInlineJsonSchema(schema: ZodType): JsonSchema {
  const raw = zodToJsonSchema(schema) as unknown as JsonSchema;
  return rewriteRefs(stripSchemaKey(raw)) as JsonSchema;
}

/** Remove the draft-07 `$schema` marker (OpenAPI components forbid it). */
function stripSchemaKey(s: JsonSchema): JsonSchema {
  if (typeof s !== "object" || s === null) return s;
  const out: JsonSchema = { ...s };
  delete out.$schema;
  return out;
}

/**
 * Recursively rewrite `$ref: "#/definitions/X"` → `$ref: "#/components/schemas/X"`.
 * Best-effort over arbitrary JSON; only the `#/definitions/` prefix is touched.
 */
function rewriteRefs(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(rewriteRefs);
  }
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "$ref" && typeof v === "string" && v.startsWith("#/definitions/")) {
        out[k] = "#/components/schemas/" + v.slice("#/definitions/".length);
      } else {
        out[k] = rewriteRefs(v);
      }
    }
    return out;
  }
  return node;
}
