import { chromium } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const routes = ["/", "/domain-search", "/brand-studio", "/connect", "/s/zzzzzzzzzzzz"];

const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page = await ctx.newPage();

let total = 0;
for (const route of routes) {
  await page.goto(BASE + route, { waitUntil: "networkidle" });
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const violations = results.violations.filter((v) => v.impact !== "minor");
  console.log(`\n== ${route} — ${violations.length} violations (non-minor)`);
  for (const v of violations) {
    total++;
    console.log(`  [${v.impact}] ${v.id}: ${v.help} (${v.nodes.length} node(s))`);
    for (const n of v.nodes.slice(0, 2)) console.log(`    <- ${n.target.join(" ")}`);
  }
}
await browser.close();
console.log(total === 0 ? "\nAXE-CLEAN" : `\nAXE-TOTAL ${total}`);
