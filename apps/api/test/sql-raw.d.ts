// Vite `?raw` import types. Used by test/setup.ts to inline migration SQL and
// by test/mcp.test.ts to inline committed MCP snapshots. Narrow declarations
// (per extension) so we don't pull in the full vite/client DOM types (which
// would clash with @cloudflare/workers-types globals).
declare module "*.sql?raw" {
  const sql: string;
  export default sql;
}

declare module "*.json?raw" {
  const json: string;
  export default json;
}
