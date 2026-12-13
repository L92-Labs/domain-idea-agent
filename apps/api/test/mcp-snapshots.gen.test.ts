// @vitest-environment node
/**
 * M3.2 — MCP tool schema snapshot GENERATOR (runs in the Node pool, not the
 * cloudflare:test pool, so it CAN write the host filesystem).
 *
 * Regenerate the committed snapshots after changing a tool's input shape or
 * description in apps/api/src/mcp/register.ts or packages/schemas:
 *
 *   pnpm test:mcp-snapshots
 *
 * What it does: drive a standalone McpServer (with the 6 tools registered via
 * the shared registerMcpTools) through an in-memory MCP client and write one
 * JSON file per tool to apps/api/mcp/snapshots/. Each file captures the
 * `name`, `description`, and `inputSchema` (JSON Schema) that a real MCP client
 * (Inspector, Claude Code) sees in tools/list — the wire shape, not the Zod
 * shape. The cloudflare-pool parity test (test/mcp.test.ts) reads these back
 * and fails if the committed JSON drifts from the live shape.
 *
 * This file is excluded from the default `pnpm test` run (vitest.config.ts) so
 * CI does not depend on writeable filesystem access; it runs only on demand.
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  MCP_TOOL_DESCRIPTIONS,
  MCP_TOOL_INPUT_SHAPES,
  MCP_TOOL_NAMES,
} from "../src/mcp/tool-meta.ts";

const SNAPSHOT_DIR = resolve(__dirname, "../mcp/snapshots");

describe("MCP snapshot generator", () => {
  it("writes one JSON snapshot per tool from the live tools/list shape", async () => {
    const server = new McpServer({ name: "domain-idea-agent", version: "0.1.0" });
    // Register the tools with STUB handlers using the SAME metadata the live
    // registerMcpTools uses (tool-meta.ts). We import tool-meta directly — NOT
    // register.ts — so this Node-pool file does not transitively import the
    // route layer (which pulls in Workers-only `cloudflare:sockets`). The stub
    // handlers never run during a tools/list, so only the input shapes +
    // descriptions affect the snapshot, and those are identical to the live
    // server because they come from the same source.
    for (const name of MCP_TOOL_NAMES) {
      server.tool(
        name,
        MCP_TOOL_DESCRIPTIONS[name],
        MCP_TOOL_INPUT_SHAPES[name],
        async () => ({ content: [{ type: "text" as const, text: "stub" }] }),
      );
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: "snapshot-client", version: "1.0" },
      { capabilities: {} },
    );
    await client.connect(clientTransport);
    let tools;
    try {
      ({ tools } = await client.listTools());
    } finally {
      await client.close();
      await server.close();
    }

    mkdirSync(SNAPSHOT_DIR, { recursive: true });
    expect(tools.length).toBe(6);
    for (const t of tools) {
      const snapshot = {
        name: t.name,
        description: t.description ?? null,
        inputSchema: t.inputSchema ?? null,
      };
      const dest = resolve(SNAPSHOT_DIR, `${t.name}.json`);
      writeFileSync(dest, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
      // biome-ignore lint/suspicious/noConsole: intentional CLI output
      console.log(`[mcp snapshots] wrote ${dest}`);
    }
  });
});
