import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";
import { test } from "node:test";

test("only a development build with a loopback API skips Turnstile", async () => {
  const original = { ...process.env };
  const cases = [
    ["development", undefined, true],
    ["development", "", true],
    ["development", "http://127.0.0.1:8787", true],
    ["development", "https://example.workers.dev", false],
    ["development", "http://localhost.evil.example:8787", false],
    ["production", undefined, false],
    ["production", "http://localhost:8787", false],
  ];
  try {
    for (const [index, [mode, origin, skips]] of cases.entries()) {
      process.env.NODE_ENV = mode;
      if (origin === undefined) delete process.env.NEXT_PUBLIC_API_ORIGIN;
      else process.env.NEXT_PUBLIC_API_ORIGIN = origin;
      delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
      const config = await import(`../apps/web/lib/api-config.ts?case=${index}`);
      assert.equal(config.LOCAL_API_DEVELOPMENT, skips, `${mode} / ${origin}`);
      assert.equal(config.TURNSTILE_SITE_KEY.length === 0, skips);
      if (mode === "development" && !origin) assert.equal(config.API_ORIGIN, "http://localhost:8787");
    }
  } finally {
    for (const key of ["NODE_ENV", "NEXT_PUBLIC_API_ORIGIN", "NEXT_PUBLIC_TURNSTILE_SITE_KEY"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
});

test("the bypass belongs to the dev command, never the deployment config", () => {
  const scripts = JSON.parse(readFileSync(new URL("../apps/api/package.json", import.meta.url), "utf8")).scripts;
  assert.match(scripts.dev, /wrangler dev.*--ip 127\.0\.0\.1.*--var TURNSTILE_ENABLED:false/);
  assert.equal(scripts.deploy, "wrangler deploy");
  const deployed = readFileSync(new URL("../apps/api/wrangler.jsonc", import.meta.url), "utf8");
  assert.doesNotMatch(deployed, /"TURNSTILE_ENABLED"\s*:\s*"false"/);
});

test("legacy homepage redirects cannot match an absent query on OpenNext", async () => {
  const { default: config } = await import("../apps/web/next.config.ts");
  const routes = (await config.redirects()).filter((route) => route.source === "/");
  assert.equal(routes.length, 6);
  for (const route of routes) {
    const condition = route.has[0];
    assert.equal(condition.type, "query");
    // Mirrors the deployed adapter's empty-string fallback, not Next dev's
    // key-presence check. This catches the production-only redirect bug.
    const matcher = new RegExp(condition.value ?? "");
    assert.equal(matcher.test(""), false);
    assert.equal(matcher.test("a-valid-search-setting"), true);
  }
});
