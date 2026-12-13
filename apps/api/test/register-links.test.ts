import { describe, expect, it } from "vitest";
import { buildRegisterLinks } from "../src/core/availability/register-links.ts";

/**
 * R1 — account-neutral register links: public search pages only. The Jul 19
 * amendment's actual concern (owner-account exposure) is the invariant here.
 */

describe("buildRegisterLinks (R1)", () => {
  it("builds registrar search links keyed only by the domain", () => {
    const links = buildRegisterLinks("namera.com");
    expect(links.length).toBeGreaterThanOrEqual(2);
    expect(links[0]).toEqual({
      registrar: "Porkbun",
      url: "https://porkbun.com/checkout/search?q=namera.com",
    });
    expect(links[1]).toEqual({
      registrar: "Namecheap",
      url: "https://www.namecheap.com/domains/registration/results/?domain=namera.com",
    });
  });

  it("never embeds an account id, token, or affiliate code", () => {
    for (const link of buildRegisterLinks("example.dev")) {
      expect(link.url).not.toMatch(/account|token|affiliat|ref=|sk_live|[0-9a-f]{32}/i);
      expect(new URL(link.url).username).toBe("");
    }
  });

  it("URL-encodes the domain", () => {
    const links = buildRegisterLinks("weird-name.io");
    for (const link of links) {
      expect(link.url).toContain(encodeURIComponent("weird-name.io"));
    }
  });

  it("returns a fresh array each call (no shared mutable state)", () => {
    const a = buildRegisterLinks("a.com");
    const b = buildRegisterLinks("a.com");
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
  });
});
