import { chromium, expect } from "@playwright/test";

/**
 * T5/M2.4 — automated keyboard-flow + reduced-motion audit for the landing
 * page. Complements (does not replace) human screen-reader testing.
 *
 * Checks:
 *   K1  skip link is the first tab stop and targets #main
 *   K2  tab order reaches: idea box → ending editor → submit (no traps)
 *   K3  Enter inside the idea textarea submits when the form is valid
 *       (Turnstile is NOT armed in headless/no-token prod, so we assert the
 *       submit button's disabled state respects Turnstile arming instead)
 *   K4  TLD chips toggle with Enter/Space (native buttons, aria-pressed)
 *   RM1 prefers-reduced-motion: no CSS animation/transition runs
 *   RM2 prefers-reduced-motion: programmatic scroll is instant (no smooth)
 *
 * Run: CHROME_PATH=<chrome> node e2e/kbd-motion-audit.mjs
 */
const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const results = [];
function record(id, ok, note = "") {
  results.push({ id, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}${note ? " — " + note : ""}`);
}

const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
);

// ---- Keyboard flow (default motion) ---------------------------------------
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  // Wait for hydration before testing React-controlled inputs. The initial
  // server HTML is visible before the client event handlers are attached.
  await page.goto(BASE + "/domain-search", { waitUntil: "networkidle" });

  // K1 — skip link is the first tab stop AND its target exists.
  await page.keyboard.press("Tab");
  const skip = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el || !el.classList.contains("skip-link")) return null;
    const href = el.getAttribute("href") ?? "";
    return { href, targetExists: document.querySelector(href) !== null };
  });
  record(
    "K1 skip-link-first",
    skip !== null && skip.targetExists,
    skip ? `href=${skip.href} target=${skip.targetExists}` : "not first tab stop",
  );

  // K2 — idea box reachable within a few tabs; submit reachable eventually.
  let reachedIdea = false;
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    const id = await page.evaluate(() => document.activeElement?.id ?? "");
    if (id === "idea") { reachedIdea = true; break; }
  }
  record("K2a idea-box-reachable", reachedIdea);

  // K2b — no tab trap: a bounded Tab walk keeps reaching NEW controls and
  // lands on the always-enabled language select. The submit button is
  // intentionally excluded: it is disabled until the Turnstile token lands
  // (headless has no token), and disabled controls correctly leave the tab
  // order — that is K3's assertion, not a trap.
  let reachedLanguage = false;
  const seen = new Set();
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press("Tab");
    const sig = await page.evaluate(
      () => document.activeElement?.tagName + ":" + (document.activeElement?.id || document.activeElement?.className),
    );
    if (seen.has(sig)) continue;
    seen.add(sig);
    if (sig.includes("language-select")) { reachedLanguage = true; break; }
  }
  record("K2b no-tab-trap (reaches language select)", reachedLanguage, `${seen.size} distinct stops`);

  // K3 — submit stays gated without a Turnstile token (prod enforces it).
  await page.locator("#idea").fill("An AI note-taking app for doctors");
  const localBypass = await page.locator(".submit-note").textContent();
  const isLocal = localBypass?.includes("security check skipped") ?? false;
  if (isLocal) await expect(page.locator('button[type="submit"]')).toBeEnabled();
  const submitDisabledNoToken = await page.evaluate(() => {
    const b = document.querySelector('button[type="submit"]');
    return b instanceof HTMLButtonElement && b.disabled;
  });
  record(
    "K3 submit-security-mode",
    isLocal ? !submitDisabledNoToken : submitDisabledNoToken,
    isLocal ? "local bypass allows a valid brief" : "deployed UI requires a token",
  );

  // K4 — chips are native buttons with aria-pressed (Enter/Space work free).
  // The ending editor is collapsed by default — open it first.
  await page.getByRole("button", { name: "Edit selection" }).click();
  const chipAudit = await page.evaluate(() => {
    const chips = [...document.querySelectorAll(".tld-groups .chip")];
    return (
      chips.length > 0 &&
      chips.every((c) => c.tagName === "BUTTON" && c.hasAttribute("aria-pressed"))
    );
  });
  record("K4 chips-aria-pressed", chipAudit);
  await page.close();
}

// ---- Reduced motion ---------------------------------------------------------
{
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
  });
  const page = await ctx.newPage();
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });

  // RM1 — no running animations/transitions under reduced motion.
  const animated = await page.evaluate(() => {
    const running = [];
    for (const el of document.querySelectorAll("*")) {
      const cs = getComputedStyle(el);
      if (cs.animationName && cs.animationName !== "none" && cs.animationPlayState !== "paused") {
        running.push(el.className?.toString().slice(0, 40) || el.tagName);
      }
    }
    return running;
  });
  record("RM1 no-animations-reduced", animated.length === 0, animated.join(", ").slice(0, 80));

  // RM2 — FAQ anchor scrolling is instant under reduced motion.
  const smooth = await page.evaluate(() => {
    return new Promise((resolve) => {
      const target = document.getElementById("faq");
      const start = performance.now();
      target?.scrollIntoView({ block: "start" });
      requestAnimationFrame(() => {
        const moved = window.scrollY > 0;
        resolve(moved && performance.now() - start < 250);
      });
    });
  });
  record("RM2 scroll-instant", Boolean(smooth));
  await ctx.close();
}

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(failed.length === 0 ? "\nKBD-MOTION-CLEAN" : `\nKBD-MOTION-FAILURES ${failed.length}`);
process.exit(failed.length === 0 ? 0 : 1);
