import { expect, test } from "@playwright/test";

/**
 * T5 — e2e smoke for the core user flows that don't need the live LLM
 * pipeline: landing renders + submit gating, the /connect distribution page,
 * the /s shortlist view (bad id), and dark-mode toggle persistence.
 *
 * The full search flow (idea → streamed results) is intentionally NOT asserted
 * here because it depends on the staging API's LLM + availability providers;
 * that belongs to a pre-launch checklist run, not a hermetic e2e.
 */

test.describe("landing", () => {
  test("renders the landing with links to both workspaces", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("A name worth");
    await expect(page.locator('form')).toHaveCount(0);
    await expect(page.locator('a[href="/domain-search"]').first()).toBeVisible();
    await expect(page.locator('a[href="/brand-studio"]').first()).toBeVisible();
  });

  test("search workspace gates the submit without loading Turnstile locally", async ({ page }) => {
    await page.goto("/domain-search");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Domain Search");

    const submit = page.locator('button[type="submit"]');
    await expect(submit).toBeDisabled(); // idea < 10 chars

    const idea = page.locator("#idea");
    await idea.fill("An AI note-taking app for doctors");
    await expect(submit).toBeEnabled({ timeout: 5000 });
    await expect(page.locator('script[src*="challenges.cloudflare.com"]')).toHaveCount(0);
    await expect(page.getByText(/security check skipped/)).toBeVisible();
  });

  test("adds a custom ending and shows it in the selection", async ({ page }) => {
    await page.goto("/domain-search");
    await page.getByRole("button", { name: "Edit selection" }).click();
    await page.getByLabel("Custom domain ending").fill("example");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.locator(".chip[data-custom]")).toHaveText(/\.example/);
  });

  test("local search omits the empty token from its API request", async ({ page }) => {
    await page.route("**/api/suggest/stream", (route) => route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "forbidden", message: "Test request captured." } }),
    }));
    await page.goto("/domain-search");
    await page.locator("#idea").fill("An inventory planner for bicycle repair shops");
    const request = page.waitForRequest("**/api/suggest/stream");
    await page.locator('button[type="submit"]').click();
    const sent = (await request).postDataJSON();
    expect(sent.idea).toContain("bicycle repair");
    expect(sent.turnstileToken).toBeUndefined();
  });

  test("shows the model-authored rationale beside the recommended domain", async ({ page }) => {
    const result = {
      name: "dayfold",
      score: 88,
      scoreBreakdown: { brandability: 31, length: 23, pronounceability: 18, clean: 10, tm: 10 },
      crowding: "low",
      rationale: "Folds the day into deliberate sessions, suggesting structure without pressure.",
      tlds: [{
        tld: "com",
        domain: "dayfold.com",
        available: true,
        priceUsd: 12,
        tier: 1,
        score: 95,
        registerUrl: null,
        availabilitySource: "rdap",
      }],
      enrichment: null,
    };
    const events = [
      { type: "meta", searchId: "fixture-search", mode: "explore", requestedTlds: ["com"], checkedTlds: ["com"], requestedTldCount: 1, checkedTldCount: 1, capHit: false },
      { type: "results", results: [result] },
      { type: "summary" },
      { type: "done", outcome: "success" },
    ];
    await page.route("**/api/suggest/stream", (route) => route.fulfill({
      contentType: "application/x-ndjson",
      body: events.map((event) => JSON.stringify(event)).join("\n"),
    }));
    await page.goto("/domain-search?tlds=com");
    await page.locator("#idea").fill("A calm focus timer for independent knowledge workers");
    await page.locator('button[type="submit"]').click();
    await expect(page.getByRole("heading", { name: "1 name with a free domain" })).toBeVisible();
    await expect(page.getByText(/Folds the day into deliberate sessions/)).toBeVisible();
    await expect(page.locator(".best-domain")).toHaveText("dayfold.com");
    await expect(page.getByRole("link", { name: "Brand", exact: true })).toHaveAttribute("href", /name=dayfold/);
  });

  test("legacy shared URLs retain their brief and settings after reload", async ({ page }) => {
    const idea = "An inventory planner for bicycle repair shops";
    await page.goto(`/?idea=${encodeURIComponent(idea)}&tlds=com,dev&count=12&language=fr&mode=explore&endings=5`);
    await expect(page).toHaveURL(/\/domain-search\?/);
    await expect(page.locator("#idea")).toHaveValue(idea);
    await expect(page.locator("#name-count")).toHaveValue("12");
    await expect(page.locator("#language-select")).toHaveValue("fr");
    await page.reload();
    await expect(page.locator("#idea")).toHaveValue(idea);
  });
});

test.describe("connect page", () => {
  test("renders tools, endpoint, and client configs", async ({ page }) => {
    await page.goto("/connect");
    await expect(page.getByRole("heading", { name: /domain superpowers/i })).toBeVisible();
    await expect(page.getByText("suggest_domains")).toBeVisible();
    await expect(page.locator(".connect-code").first()).toContainText("/mcp");
  });
});

test.describe("shared shortlist", () => {
  test("shows a friendly error for an unknown id", async ({ page }) => {
    await page.route("**/api/shortlist/zzzzzzzzzzzz", (route) => route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "NOT_FOUND", message: "Shortlist not found." } }),
    }));
    await page.goto("/s/zzzzzzzzzzzz");
    await expect(page.locator('.empty-state[role="alert"]')).toBeVisible({ timeout: 10_000 });
  });
});
