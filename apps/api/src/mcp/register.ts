import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  mcpBrandKitInputSchema,
  mcpCheckInputSchema,
  mcpLogoInputSchema,
  mcpNamespaceInputSchema,
  mcpSuggestInputSchema,
  mcpWatchInputSchema,
} from "@domain-idea-agent/schemas";
import type { Env } from "../index.ts";
import {
  MCP_TOOL_DESCRIPTIONS,
  MCP_TOOL_INPUT_SHAPES,
  MCP_TOOL_NAMES,
} from "./tool-meta.ts";
import {
  checkAvailability,
  checkNamespace,
  deriveBrandKit,
  generateLogo,
  suggestDomains,
  watchDomain,
} from "./handlers.ts";

/**
 * M3.1+ — register the MCP tools (six as of generate_logo/derive_brand_kit)
 * on an McpServer instance.
 *
 * Tool metadata (names, descriptions, Zod input shapes) lives in
 * apps/api/src/mcp/tool-meta.ts so the snapshot GENERATOR (Node pool) can
 * reproduce the identical tool definitions with stub handlers, without
 * importing the route layer (which pulls in Workers-only modules). This keeps
 * the live registration and the committed snapshots in lockstep via ONE source
 * of truth.
 *
 * `deps.env` + `deps.getAuth()` are captured by the tool callbacks so each
 * handler sees the live env + the per-POST Bearer key at call time. The DO
 * supplies `this.env` and `() => this.currentAuth`; a test supplies a miniflare
 * env and a stub auth getter.
 *
 * The `server.tool(...)` calls are written EXPLICITLY (not via a map over
 * MCP_TOOL_NAMES) because the SDK infers each callback's `args` type from the
 * per-call Zod raw shape — a `map`/indexed lookup would widen `args` to a
 * union and break the per-handler input contract.
 */

/** Dependencies the tool callbacks close over. */
export interface McpToolDeps {
  /** Worker env (bindings + secrets) used for in-process route subrequests. */
  readonly env: Env;
  /** Returns the caller's Bearer header captured for the current POST. */
  readonly getAuth: () => string | null;
  /** Returns the caller's client IP captured for the current POST (MCP over
   * HTTP carries cf-connecting-ip like any Worker request). Optional because
   * stub registrations (snapshot generation) have no request context; when
   * absent, subrequests stay IP-less and free keys bucket by key:<userId>. */
  readonly getClientIp?: () => string | null;
}

// Re-export the metadata so callers that already import from register.ts (the
// McpServerDO, the cloudflare-pool tests) keep compiling without a second
// import site.
export { MCP_TOOL_DESCRIPTIONS, MCP_TOOL_INPUT_SHAPES, MCP_TOOL_NAMES };

/** Register all tools (MCP_TOOL_NAMES) on `server`. Returns the RegisteredTool objects. */
export function registerMcpTools(server: McpServer, deps: McpToolDeps): RegisteredTool[] {
  const { env, getAuth } = deps;
  const clientIp = () => deps.getClientIp?.() ?? null;
  return [
    server.tool(
      "suggest_domains",
      MCP_TOOL_DESCRIPTIONS.suggest_domains,
      mcpSuggestInputSchema.shape,
      async (args, extra) => {
        // Issue #8 — thread the client's progressToken (when supplied) so the
        // long suggest pipeline emits notifications/progress per stage event.
        const progressToken = (extra._meta as { progressToken?: unknown } | undefined)
          ?.progressToken;
        const progress =
          progressToken !== undefined && progressToken !== null
            ? {
                progressToken,
                sendNotification: (n: Record<string, unknown>) =>
                  extra.sendNotification(
                    n as Parameters<typeof extra.sendNotification>[0],
                  ),
              }
            : undefined;
        return suggestDomains(env, getAuth(), args, clientIp(), progress);
      },
    ),
    server.tool(
      "check_availability",
      MCP_TOOL_DESCRIPTIONS.check_availability,
      mcpCheckInputSchema.shape,
      async (args) => checkAvailability(env, getAuth(), args, clientIp()),
    ),
    server.tool(
      "check_namespace",
      MCP_TOOL_DESCRIPTIONS.check_namespace,
      mcpNamespaceInputSchema.shape,
      async (args) => checkNamespace(env, getAuth(), args, clientIp()),
    ),
    server.tool(
      "watch_domain",
      MCP_TOOL_DESCRIPTIONS.watch_domain,
      mcpWatchInputSchema.shape,
      async (args) => watchDomain(env, getAuth(), args, clientIp()),
    ),
    server.tool(
      "generate_logo",
      MCP_TOOL_DESCRIPTIONS.generate_logo,
      mcpLogoInputSchema.shape,
      async (args) => generateLogo(env, getAuth(), args, clientIp()),
    ),
    server.tool(
      "derive_brand_kit",
      MCP_TOOL_DESCRIPTIONS.derive_brand_kit,
      mcpBrandKitInputSchema.shape,
      async (args) => deriveBrandKit(env, getAuth(), args, clientIp()),
    ),
  ];
}
