import { describe, it, expect } from "vitest";
import { generateApiKey } from "../src/core/identity.ts";
import { buildIssuanceReport, buildUserInsertSql } from "../src/admin/issuance.ts";

/**
 * Pure issuance helpers (src/admin/issuance.ts) used by the offline CLI.
 * These prove the operator-facing artifacts carry ONLY hash + prefix — never
 * the raw key — and that the emitted SQL is well-formed.
 */

const NOW = 1_700_000_000_000;

async function makeInput(email = "owner@example.com", tier = "pro") {
  const material = await generateApiKey();
  return {
    input: { material, userId: "u-uuid-1", email, tier, createdAtMs: NOW },
    material,
  };
}

describe("buildUserInsertSql", () => {
  it("emits a parameter-free INSERT carrying hash + prefix (NOT the raw key)", async () => {
    const { input, material } = await makeInput();
    const out = buildUserInsertSql(input);

    expect(out.keyPrefix).toBe(material.keyPrefix);
    expect(out.userId).toBe("u-uuid-1");
    expect(out.email).toBe("owner@example.com");
    expect(out.tier).toBe("pro");

    expect(out.sql).toContain("INSERT INTO users");
    expect(out.sql).toContain(material.keyHash);
    expect(out.sql).toContain(material.keyPrefix);
    expect(out.sql).toContain("'u-uuid-1'");
    expect(out.sql).toContain("'owner@example.com'");
    expect(out.sql).toContain("'pro'");
    expect(out.sql).toContain(String(NOW));

    // The raw key and its secret portion must NEVER appear in the SQL.
    expect(out.sql).not.toContain(material.rawKey);
    expect(out.sql).not.toContain(material.rawKey.slice("sk_live_".length));
  });

  it("single-quote-escapes the email (apostrophe => doubled)", async () => {
    const { input, material } = await makeInput("o'brien@example.com", "pro");
    const out = buildUserInsertSql(input);
    expect(out.sql).toContain("'o''brien@example.com'");
    // And the raw key still absent.
    expect(out.sql).not.toContain(material.rawKey);
  });
});

describe("buildIssuanceReport", () => {
  it("returns the raw key exactly once + apply commands for local AND remote, neither containing the raw key", async () => {
    const { input, material } = await makeInput();
    const report = buildIssuanceReport(input, "domainagent");

    expect(report.rawKey).toBe(material.rawKey);
    expect(report.keyPrefix).toBe(material.keyPrefix);

    expect(report.localCommand).toContain("wrangler d1 execute domainagent --local");
    expect(report.localCommand).toContain("--command");
    expect(report.remoteCommand).toContain("wrangler d1 execute domainagent --remote");
    expect(report.remoteCommand).toContain("--command");

    // The apply commands embed the INSERT, which carries hash + prefix only.
    expect(report.localCommand).toContain(material.keyHash);
    expect(report.localCommand).toContain(material.keyPrefix);
    expect(report.remoteCommand).toContain(material.keyHash);

    // CRITICAL: the raw key (or its secret) must not appear in EITHER command.
    expect(report.localCommand).not.toContain(material.rawKey);
    expect(report.remoteCommand).not.toContain(material.rawKey);
    expect(report.localCommand).not.toContain(material.rawKey.slice("sk_live_".length));
    expect(report.remoteCommand).not.toContain(material.rawKey.slice("sk_live_".length));
  });

  it("uses the supplied D1 binding name in both commands", async () => {
    const { input } = await makeInput();
    const report = buildIssuanceReport(input, "domainagent");
    expect(report.localCommand.startsWith("pnpm --filter @domain-idea-agent/api exec wrangler d1 execute domainagent --local")).toBe(true);
    expect(report.remoteCommand.startsWith("pnpm --filter @domain-idea-agent/api exec wrangler d1 execute domainagent --remote")).toBe(true);
  });
});
