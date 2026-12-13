#!/usr/bin/env node
/**
 * Offline admin CLI: mint a Domain Idea Agent API key (spec §5).
 *
 * Run from the repo root:
 *   pnpm --filter @domain-idea-agent/api issue-key -- --email you@example.com [--tier pro]
 *
 * What it does:
 *   1. Generates a fresh `sk_live_<32hex>` key (Web Crypto CSPRNG).
 *   2. Computes the sha256 hash + 24-char hash-prefix (what gets stored).
 *   3. Prints the RAW KEY ONCE to stdout — capture it now, it is never shown
 *      again and never persisted by this script.
 *   4. Prints a human-readable report + the two `wrangler d1 execute` commands
 *      (local + remote) to apply the INSERT to stderr. The INSERT carries ONLY
 *      hash + prefix, never the raw key.
 *
 * Why stdout/stderr split: so `pnpm issue-key -- --email x > secret.txt`
 * captures exactly the raw key, while the operator still sees the apply
 * commands in the terminal.
 *
 * Runtime: plain Node >=20 (Web Crypto + native TS type-stripping in Node 24+).
 * No tsx/jiti dependency (§14 minimal-deps). All pure logic lives in
 * ../src/core/identity.ts and ../src/admin/issuance.ts and is unit-tested +
 * typechecked there; this file is intentionally a thin argv + IO shell.
 *
 * NOTE: this file is outside apps/api/tsconfig.json's `include` (Node globals
 * like `process` clash with @cloudflare/workers-types). The pure helpers it
 * imports ARE typechecked under the worker program. Keep this file IO-only.
 */

import { generateApiKey } from "../src/core/identity.ts";
import { buildIssuanceReport } from "../src/admin/issuance.ts";

interface Args {
  email: string | null;
  tier: string;
  help: boolean;
}

const D1_BINDING = "domainagent";
const VALID_TIERS = new Set(["free", "pro"]);

function parseArgs(argv: string[]): Args {
  const out: Args = { email: null, tier: "free", help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--email") out.email = argv[++i] ?? null;
    else if (a === "--tier") out.tier = argv[++i] ?? "free";
    else if (a.startsWith("--email=")) out.email = a.slice("--email=".length);
    else if (a.startsWith("--tier=")) out.tier = a.slice("--tier=".length);
  }
  return out;
}

function usage(): string {
  return [
    "issue-api-key — mint a Domain Idea Agent API key (offline)",
    "",
    "Usage:",
    "  pnpm --filter @domain-idea-agent/api issue-key -- --email <email> [--tier free|pro]",
    "",
    "The raw key is printed ONCE to stdout. Apply commands are printed to stderr.",
  ].join("\n");
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stderr.write(usage() + "\n");
    return 0;
  }
  if (!args.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.email)) {
    process.stderr.write("error: --email <you@example.com> is required.\n\n");
    process.stderr.write(usage() + "\n");
    return 1;
  }
  if (!VALID_TIERS.has(args.tier)) {
    process.stderr.write(`error: --tier must be one of: ${[...VALID_TIERS].join(", ")}\n`);
    return 1;
  }

  const material = await generateApiKey();
  const report = buildIssuanceReport(
    {
      material,
      // UUID v4 from Web Crypto — globally available in Node 24+.
      userId: crypto.randomUUID(),
      email: args.email,
      tier: args.tier,
      createdAtMs: Date.now(),
    },
    D1_BINDING,
  );

  // RAW KEY ONCE on stdout. Nothing else goes to stdout.
  process.stdout.write(report.rawKey + "\n");

  // Everything safe to display goes to stderr.
  const stderrLines = [
    "",
    "========================================",
    "  API KEY ISSUED — apply to D1 now",
    "========================================",
    `Key id (hash prefix, safe to store/label): ${report.keyPrefix}`,
    `User id: ${report.userId}`,
    `Email:   ${report.email}`,
    `Tier:    ${report.tier}`,
    "",
    "Apply to LOCAL D1 (miniflare):",
    "  " + report.localCommand,
    "",
    "Apply to REMOTE D1 (staging/prod):",
    "  " + report.remoteCommand,
    "",
    "The raw key on stdout is shown ONCE and is NOT in the INSERT above.",
    "========================================",
    "",
  ];
  process.stderr.write(stderrLines.join("\n"));
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`issue-api-key: fatal: ${(err as Error)?.message ?? String(err)}\n`);
    process.exitCode = 1;
  });
