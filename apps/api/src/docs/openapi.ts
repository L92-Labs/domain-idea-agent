/**
 * M4.1 — OpenAPI 3.1 builder.
 *
 * Produces a complete OpenAPI 3.1 document for the HTTP API from:
 *   - the route catalog (./routes.ts) — every HTTP route + its Zod request/
 *     response schemas + auth/rate-limit metadata;
 *   - a curated set of reusable component schemas (the public contract types
 *     an API consumer looks up by name).
 *
 * The `/mcp` JSON-RPC surface is documented as a single POST path whose
 * description links to the tool list + the committed input-schema snapshots
 * (OpenAPI does not natively describe JSON-RPC tool batches).
 *
 * Determinism (binding): the output is a pure function of the schemas +
 * catalog. The sync test (apps/api/test/api-reference.sync.test.ts) regenerates
 * this exact document and fails on any byte-level drift vs. the committed
 * `docs/openapi.json`, so the reference cannot silently diverge from the
 * contract.
 */
import type { ZodType } from "zod";
import {
  apiErrorSchema,
  availabilityProviderSchema,
  availabilityResultSchema,
  availabilitySourceSchema,
  availSchema,
  checkRequestSchema,
  checkResponseSchema,
  constraintsSchema,
  crossLanguageCollisionSchema,
  crowdingSchema,
  deepcheckRequestSchema,
  deepcheckResponseSchema,
  enrichmentHistorySchema,
  enrichmentSchema,
  healthSchema,
  historyProbesSchema,
  nameResultSchema,
  nameSignalsSchema,
  namespaceRequestSchema,
  namespaceResponseSchema,
  namespaceSourceSchema,
  probeStatusSchema,
  rewriteIdeaRequestSchema,
  rewriteIdeaResponseSchema,
  scoreBreakdownSchema,
  searchModeSchema,
  signalLevelSchema,
  suggestRequestSchema,
  suggestResponseSchema,
  tldOptionSchema,
  verdictSchema,
  watchlistCreateRequestSchema,
  watchlistCreateResponseSchema,
  watchlistDeleteResponseSchema,
  watchlistItemSchema,
  watchlistListResponseSchema,
  watchlistStatusSchema,
  webFootprintAnalysisSchema,
  webFootprintLevelSchema,
  webResultSchema,
  webSearchSchema,
} from "@domain-idea-agent/schemas";
import type { JsonSchema } from "./json-schema.ts";
import { zodToComponentSchema, zodToInlineJsonSchema } from "./json-schema.ts";
import type { AuthModel } from "./routes.ts";
import { ROUTES } from "./routes.ts";
import { MCP_TOOL_DESCRIPTIONS, MCP_TOOL_NAMES } from "../mcp/tool-meta.ts";

/** Public API base URL (the deployed Worker). */
const SERVER_URL = "https://domain-agent-api.l92-labs.com";

/**
 * Curated set of named component schemas. Ordered roughly by what an API
 * consumer searches for first (request/response envelopes, then the nested
 * types they reference). Every schema exported from packages/schemas that a
 * route references appears here so the components catalog is complete.
 */
const COMPONENT_SCHEMAS: ReadonlyArray<readonly [string, ZodType]> = [
  // System + errors.
  ["Health", healthSchema],
  ["ApiError", apiErrorSchema],
  // Availability + check.
  ["AvailabilityProvider", availabilityProviderSchema],
  ["AvailabilitySource", availabilitySourceSchema],
  ["AvailabilityResult", availabilityResultSchema],
  ["CheckRequest", checkRequestSchema],
  ["CheckResponse", checkResponseSchema],
  // Suggest.
  ["SearchMode", searchModeSchema],
  ["Constraints", constraintsSchema],
  ["SuggestRequest", suggestRequestSchema],
  ["SuggestResponse", suggestResponseSchema],
  ["NameResult", nameResultSchema],
  ["ScoreBreakdown", scoreBreakdownSchema],
  ["TldOption", tldOptionSchema],
  ["Crowding", crowdingSchema],
  ["Verdict", verdictSchema],
  ["NameSignals", nameSignalsSchema],
  ["SignalLevel", signalLevelSchema],
  ["CrossLanguageCollision", crossLanguageCollisionSchema],
  // Enrichment + namespace.
  ["Avail", availSchema],
  ["NamespaceSource", namespaceSourceSchema],
  ["ProbeStatus", probeStatusSchema],
  ["HistoryProbes", historyProbesSchema],
  ["EnrichmentHistory", enrichmentHistorySchema],
  ["Enrichment", enrichmentSchema],
  ["NamespaceRequest", namespaceRequestSchema],
  ["NamespaceResponse", namespaceResponseSchema],
  // Web footprint + deepcheck.
  ["WebResult", webResultSchema],
  ["WebFootprintLevel", webFootprintLevelSchema],
  ["WebFootprintAnalysis", webFootprintAnalysisSchema],
  ["WebSearch", webSearchSchema],
  ["DeepcheckRequest", deepcheckRequestSchema],
  ["DeepcheckResponse", deepcheckResponseSchema],
  // Rewrite.
  ["RewriteIdeaRequest", rewriteIdeaRequestSchema],
  ["RewriteIdeaResponse", rewriteIdeaResponseSchema],
  // Watchlist.
  ["WatchlistStatus", watchlistStatusSchema],
  ["WatchlistItem", watchlistItemSchema],
  ["WatchlistCreateRequest", watchlistCreateRequestSchema],
  ["WatchlistCreateResponse", watchlistCreateResponseSchema],
  ["WatchlistListResponse", watchlistListResponseSchema],
  ["WatchlistDeleteResponse", watchlistDeleteResponseSchema],
] as const;

/** Map a route's request-body Zod schema to its component name (for $ref). */
function componentNameFor(schema: ZodType): string | null {
  for (const [name, s] of COMPONENT_SCHEMAS) {
    if (s === schema) return name;
  }
  return null;
}

/** Build the `components.schemas` map from the curated registry. */
function buildComponentsSchemas(): Record<string, JsonSchema> {
  const out: Record<string, JsonSchema> = {};
  for (const [name, schema] of COMPONENT_SCHEMAS) {
    out[name] = zodToComponentSchema(schema, name);
  }
  return out;
}

/**
 * Render a route's Zod schema as either a $ref (when the schema is a named
 * component) or an inline schema object. Named components keep the path
 * entries terse and the components catalog authoritative.
 */
function schemaRefOrInline(schema: ZodType): JsonSchema {
  const name = componentNameFor(schema);
  if (name) {
    return { $ref: `#/components/schemas/${name}` };
  }
  // Fallback if a route ever references a schema not in the curated registry.
  return zodToInlineJsonSchema(schema);
}

/** OpenAPI security requirement for a route, given its auth model. */
function securityFor(auth: AuthModel): unknown[] {
  switch (auth) {
    case "none":
      return [];
    case "optional":
      // Optional: the caller MAY send a Bearer key to elevate quotas. We
      // express this as an empty requirement (any) + document the Turnstile
      // alternative in the description.
      return [];
    case "required":
      return [{ bearerAuth: [] }];
    case "pro":
      return [{ bearerAuth: ["pro"] }];
  }
}

/** Build the OpenAPI 3.1 document. Pure + deterministic. */
export function buildOpenApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};

  for (const route of ROUTES) {
    const pathItem = paths[route.path] ?? (paths[route.path] = {});
    const operation: Record<string, unknown> = {
      operationId: route.operationId,
      summary: route.summary,
      description: route.description,
      tags: route.tags,
    };
    if (route.rateLimit) {
      operation["x-rate-limit"] = route.rateLimit;
    }
    if (route.turnstile) {
      operation["x-turnstile"] = true;
    }
    operation["security"] = securityFor(route.auth);

    if (route.requestBody) {
      operation["requestBody"] = {
        required: true,
        description: route.requestBody.description ?? "Request body.",
        content: {
          "application/json": {
            schema: schemaRefOrInline(route.requestBody.schema),
          },
        },
      };
    }

    const responses: Record<string, unknown> = {};
    for (const [status, spec] of Object.entries(route.responses)) {
      const code = String(status);
      if (spec.schema) {
        responses[code] = {
          description: spec.description,
          content: {
            [spec.contentType ?? "application/json"]: {
              schema: schemaRefOrInline(spec.schema),
            },
          },
        };
      } else {
        responses[code] = { description: spec.description };
      }
    }
    operation["responses"] = responses;
    pathItem[route.method.toLowerCase()] = operation;
  }

  // /mcp — JSON-RPC surface, documented as a single POST (OpenAPI has no
  // native JSON-RPC batch model). The description carries the tool table +
  // links the committed input-schema snapshots so a reader gets the full
  // picture without a second lookup.
  paths["/mcp"] = {
    post: {
      operationId: "mcp",
      summary: "MCP Streamable HTTP server (JSON-RPC 2.0)",
      description: buildMcpDescription(),
      tags: ["MCP"],
      security: [{ bearerAuth: [] }],
      requestBody: {
        required: true,
        description:
          "A JSON-RPC 2.0 envelope. Required methods: `initialize` (returns an mcp-session-id), then `notifications/initialized`, then `tools/list` or `tools/call`. Every POST after `initialize` MUST carry the returned `mcp-session-id` header.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["jsonrpc", "method"],
              properties: {
                jsonrpc: { type: "string", enum: ["2.0"] },
                id: { type: ["string", "number"] },
                method: {
                  type: "string",
                  enum: [
                    "initialize",
                    "notifications/initialized",
                    "tools/list",
                    "tools/call",
                    "ping",
                  ],
                },
                params: { type: "object" },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description:
            "JSON-RPC 2.0 response (`application/json`) or an SSE stream (`text/event-stream`) depending on the request's `accept` header. The first `initialize` response carries the `mcp-session-id` header.",
        },
        "401": {
          description:
            "Anonymous callers (no/malformed/unknown Bearer key) are rejected before the McpAgent runs. MCP is an authenticated surface — there is no useful anonymous behavior.",
        },
      },
    },
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Domain Idea Agent — HTTP API",
      version: "0.1.0",
      description:
        "Idea → ranked domain candidates, builder-namespace checks, brand-name candidates, and watchlists. Usable by humans (web) and agents (MCP).\n\nEvery request/response body is defined by a Zod schema in `packages/schemas` (the single source of truth). This document is GENERATED from those schemas — run `pnpm docs:api` to regenerate, and the sync test fails on any drift.\n\n**Error envelope (§4):** every non-2xx response is `{ error: { code, message } }`.",
    },
    servers: [{ url: SERVER_URL, description: "Production API worker" }],
    tags: [
      { name: "System", description: "Health, telemetry, and the registrar handoff." },
      { name: "Core", description: "The suggest/check/rewrite pipeline." },
      { name: "Enrichment", description: "Namespace + deep-check enrichment surfaces." },
      { name: "Watchlist", description: "Identity-scoped domain watch CRUD." },
      { name: "MCP", description: "The /mcp Streamable HTTP JSON-RPC server." },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "sk_live_<32hex>",
          description:
            "A Domain Idea Agent API key (`sk_live_<32hex>`) issued via the offline admin CLI. Anonymous callers may omit it on `optional`-auth routes (Turnstile-gated); `required` routes 401 without it, and `pro` routes 403 unless the key is Pro-tier.",
        },
      },
      schemas: buildComponentsSchemas(),
    },
    paths,
  };
}

/** Markdown-flavored tool list + snapshot links for the /mcp description. */
function buildMcpDescription(): string {
  const rows = MCP_TOOL_NAMES.map(
    (n) => `- \`${n}\` — ${MCP_TOOL_DESCRIPTIONS[n]}`,
  ).join("\n");
  return (
    "Streamable HTTP MCP server (JSON-RPC 2.0). Lets MCP clients (Inspector, " +
    "Claude Code, Cursor) drive the same pipelines as the HTTP API as " +
    "authenticated tool calls. Each tool returns its route's JSON body " +
    "verbatim as a single text content block; a Pro-required 403 or " +
    "rate-limit 429 surfaces to the agent exactly as it would to an HTTP " +
    "client.\n\n" +
    "Every request MUST carry `Authorization: Bearer sk_live_<32hex>` — " +
    "anonymous callers are 401'd at the transport gate before the McpAgent " +
    "runs.\n\nTools:\n" +
    rows +
    "\n\nInput schemas are committed as JSON Schema snapshots in " +
    "`apps/api/mcp/snapshots/` (regenerate with `pnpm test:mcp-snapshots`). " +
    "See `apps/api/mcp/README.md` for the Inspector + Claude Code setup."
  );
}
