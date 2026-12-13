import { describe, expect, it } from "vitest";
import { CURATED_TLDS } from "@domain-idea-agent/schemas";
import {
  CF_REGISTRAR_LAST_VERIFIED,
  CF_REGISTRAR_NOT_PURCHASABLE,
  CF_REGISTRAR_PURCHASABLE,
  staticRegistrarTldCatalog,
  isPurchasableViaCf,
} from "../src/core/availability/registrar-tlds.ts";
// PURCHASABLE_VIA_CF is the legacy alias re-exported from the provider boundary
// (backward-compat for existing call sites). Verify it through that surface.
import { PURCHASABLE_VIA_CF } from "../src/core/availability/provider.ts";

describe("registrar TLD catalog", () => {
  it("every curated TLD is classified exactly once (purchasable XOR not)", () => {
    for (const tld of CURATED_TLDS) {
      const purchasable = CF_REGISTRAR_PURCHASABLE.has(tld);
      const excluded = CF_REGISTRAR_NOT_PURCHASABLE.has(tld);
      expect(purchasable).toBe(!excluded);
      // No TLD may be in both sets, and the purchasable set must be a subset of
      // CURATED_TLDS (we never claim to sell a TLD we don't even surface).
      expect(CF_REGISTRAR_PURCHASABLE.has(tld) || CF_REGISTRAR_NOT_PURCHASABLE.has(tld)).toBe(true);
    }
  });

  it("the purchasable set is a subset of CURATED_TLDS", () => {
    for (const tld of CF_REGISTRAR_PURCHASABLE) {
      expect((CURATED_TLDS as readonly string[]).includes(tld)).toBe(true);
    }
  });

  it("runtime-confirmed exclusions (.ai/.io) are NOT purchasable", () => {
    // §15: Registrar domain-check returns extension_not_supported_via_api for
    // these even though .io appears on the public TLD-policies page.
    expect(CF_REGISTRAR_NOT_PURCHASABLE.has("ai")).toBe(true);
    expect(CF_REGISTRAR_NOT_PURCHASABLE.has("io")).toBe(true);
    expect(isPurchasableViaCf("ai")).toBe(false);
    expect(isPurchasableViaCf("io")).toBe(false);
  });

  it("local-presence / not-offered ccTLDs are NOT purchasable", () => {
    for (const tld of ["gg", "sh", "so", "to", "fr", "eu"]) {
      expect(CF_REGISTRAR_NOT_PURCHASABLE.has(tld)).toBe(true);
      expect(isPurchasableViaCf(tld)).toBe(false);
    }
  });

  it("commonly-sold TLDs ARE purchasable", () => {
    for (const tld of ["com", "dev", "app", "co", "xyz", "tech"]) {
      expect(isPurchasableViaCf(tld)).toBe(true);
    }
  });

  it("isPurchasableViaCf is case-insensitive", () => {
    expect(isPurchasableViaCf("COM")).toBe(true);
    expect(isPurchasableViaCf(".Ai")).toBe(false);
    expect(staticRegistrarTldCatalog.isPurchasable("IO")).toBe(false);
  });

  it("PURCHASABLE_VIA_CF (re-exported alias) matches the catalog set", () => {
    expect(PURCHASABLE_VIA_CF).toBe(CF_REGISTRAR_PURCHASABLE);
  });

  it("catalog exposes a 'last verified' ISO date and a static source", () => {
    expect(CF_REGISTRAR_LAST_VERIFIED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(staticRegistrarTldCatalog.lastVerified).toBe(CF_REGISTRAR_LAST_VERIFIED);
    expect(staticRegistrarTldCatalog.source).toBe("static");
    // Sanity: the verified date is the documented reconciliation date.
    expect(staticRegistrarTldCatalog.lastVerified).toBe("2026-07-18");
  });
});
