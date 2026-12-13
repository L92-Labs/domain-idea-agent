import { describe, it, expect } from "vitest";
import {
  API_KEY_SCHEME,
  SECRET_HEX_LEN,
  HASH_PREFIX_LEN,
  apiKeyPrefix,
  constantTimeEqual,
  generateApiKey,
  hashApiKey,
  parseBearerToken,
} from "../src/core/identity.ts";

/**
 * Pure primitives in src/core/identity.ts (no D1, no IO). These back both the
 * issuance CLI and the auth middleware, so they are tested exhaustively here.
 */

describe("generateApiKey", () => {
  it("produces a sk_live_<32hex> key with matching hash + prefix", async () => {
    const m = await generateApiKey();
    expect(m.rawKey).toMatch(new RegExp(`^${API_KEY_SCHEME}[0-9a-f]{${SECRET_HEX_LEN}}$`));
    expect(m.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(m.keyPrefix).toBe(m.keyHash.slice(0, HASH_PREFIX_LEN));
    expect(m.keyPrefix).toHaveLength(HASH_PREFIX_LEN);
  });

  it("hash equals hashApiKey(rawKey); the raw key never appears in hash or prefix", async () => {
    const m = await generateApiKey();
    expect(m.keyHash).toBe(await hashApiKey(m.rawKey));
    expect(m.keyHash).not.toContain(m.rawKey);
    expect(m.keyPrefix).not.toContain(m.rawKey);
    // The raw secret portion (after sk_live_) must not appear in the hash/prefix
    // verbatim (it shouldn't — sha256 output is uncorrelated with input bytes).
    const secret = m.rawKey.slice(API_KEY_SCHEME.length);
    expect(m.keyHash).not.toContain(secret);
    expect(m.keyPrefix).not.toContain(secret);
  });

  it("is unique across many invocations (CSPRNG)", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 256; i++) {
      const m = await generateApiKey();
      seen.add(m.rawKey);
    }
    expect(seen.size).toBe(256);
  });

  it("hash is deterministic for the same raw key", async () => {
    const a = await generateApiKey();
    const rehash = await hashApiKey(a.rawKey);
    expect(rehash).toBe(a.keyHash);
  });
});

describe("apiKeyPrefix", () => {
  it("returns the first 24 hex chars of the digest", () => {
    const h = "abcdef0123456789".repeat(4); // 64 chars
    expect(apiKeyPrefix(h)).toBe(h.slice(0, HASH_PREFIX_LEN));
  });
});

describe("parseBearerToken", () => {
  it("accepts a well-formed Bearer header", async () => {
    const m = await generateApiKey();
    expect(parseBearerToken(`Bearer ${m.rawKey}`)).toBe(m.rawKey);
  });

  it("is case-insensitive on the scheme (Bearer)", async () => {
    const m = await generateApiKey();
    expect(parseBearerToken(`bearer ${m.rawKey}`)).toBe(m.rawKey);
    expect(parseBearerToken(`BEARER ${m.rawKey}`)).toBe(m.rawKey);
  });

  it("trims surrounding whitespace", async () => {
    const m = await generateApiKey();
    expect(parseBearerToken(`  Bearer   ${m.rawKey}  `)).toBe(m.rawKey);
  });

  it("rejects undefined / empty / wrong scheme", async () => {
    expect(parseBearerToken(undefined)).toBe(null);
    expect(parseBearerToken(null)).toBe(null);
    expect(parseBearerToken("")).toBe(null);
    expect(parseBearerToken("Basic abc")).toBe(null);
    expect(parseBearerToken("token")).toBe(null); // no scheme
  });

  it("rejects malformed tokens (oracle-free: looks identical to missing)", async () => {
    // Too short, uppercase hex, junk — all collapse to null so the middleware
    // treats them as anonymous (no distinction from "no key").
    expect(parseBearerToken("Bearer sk_live_short")).toBe(null);
    expect(parseBearerToken("Bearer sk_live_" + "A".repeat(SECRET_HEX_LEN))).toBe(null); // uppercase
    expect(parseBearerToken("Bearer not-a-key")).toBe(null);
    expect(parseBearerToken("Bearer sk_live_" + "g".repeat(SECRET_HEX_LEN))).toBe(null); // non-hex
  });

  it("rejects a token with the right shape but wrong scheme prefix", () => {
    const hex = "0".repeat(SECRET_HEX_LEN);
    expect(parseBearerToken(`Bearer sk_test_${hex}`)).toBe(null);
    expect(parseBearerToken(`Bearer sk_live_${hex}extra`)).toBe(null); // too long
  });
});

describe("constantTimeEqual", () => {
  it("returns true for equal strings", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("", "")).toBe(true);
    expect(constantTimeEqual("a".repeat(64), "a".repeat(64))).toBe(true);
  });

  it("returns false for differing strings of the same length", () => {
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "xbc")).toBe(false); // diff at index 0
    expect(constantTimeEqual("a".repeat(64), "b" + "a".repeat(63))).toBe(false);
  });

  it("returns false immediately on length mismatch (length is not a secret)", () => {
    expect(constantTimeEqual("abc", "ab")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("", "a")).toBe(false);
  });

  it("compares two sha256 hashes (the real usage)", async () => {
    const m = await generateApiKey();
    const rehash = await hashApiKey(m.rawKey);
    expect(constantTimeEqual(m.keyHash, rehash)).toBe(true);
    // Construct a GUARANTEED-different same-length hash: flipping the last hex
    // char deterministically avoids the 1/16 flake where the real last char is
    // already "0" (which would make the inputs byte-identical -> true).
    const last = rehash.charAt(63);
    const differentLast = last === "a" ? "b" : "a";
    expect(constantTimeEqual(m.keyHash, rehash.slice(0, 63) + differentLast)).toBe(false);
  });
});
