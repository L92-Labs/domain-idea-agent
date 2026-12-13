import assert from "node:assert/strict";
import console from "node:console";
import process from "node:process";
import { URL } from "node:url";
const { fetch } = globalThis;

// Run against wrangler preview AND the deployed Worker. next dev alone cannot
// validate the OpenNext adapter's conditional-redirect implementation.
const origin = process.env.WEB_SMOKE_ORIGIN ?? "http://localhost:3000";
for (const path of ["/", "/?utm_source=smoke", "/domain-search", "/brand-studio", "/privacy"]) {
  const response = await fetch(origin + path, { redirect: "manual" });
  assert.equal(response.status, 200, `${path} must render, not redirect`);
  const html = await response.text();
  assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1, `${path}: one H1`);
  if (path === "/") assert.match(html, /A name worth/);
  console.log(`PASS ${path}`);
}
for (const [path, status, destination] of [
  ["/?idea=A%20focus%20timer&tlds=com&count=12", 307, "/domain-search"],
  ["/brand?name=Lumen&idea=A%20focus%20timer", 308, "/brand-studio"],
]) {
  const response = await fetch(origin + path, { redirect: "manual" });
  assert.equal(response.status, status, path);
  const target = new URL(response.headers.get("location"), origin);
  assert.equal(target.pathname, destination);
  assert.equal(target.search, new URL(origin + path).search);
  console.log(`PASS ${path} → ${destination} (query preserved)`);
}
const asset = await fetch(origin + "/brand/favicon.svg");
assert.equal(asset.status, 200);
assert.match(asset.headers.get("content-type"), /image\/svg/);
console.log("PASS /brand/favicon.svg");
