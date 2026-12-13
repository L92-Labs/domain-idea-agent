import { defineConfig, devices } from "@playwright/test";

/**
 * T5 — Playwright e2e for the web workbench. Runs against `pnpm dev:web`
 * (localhost:3000). Browser-local; the API is hit wherever
 * NEXT_PUBLIC_API_ORIGIN points (staging by default in dev).
 *
 * First run: `pnpm --filter @domain-idea-agent/web exec playwright install chromium`
 * Then: `pnpm --filter @domain-idea-agent/web exec playwright test`
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  fullyParallel: false,
  retries: 1,
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // No webServer block: the web dev server needs env plumbing (API origin +
  // Turnstile keys) that differs per developer. Start it yourself first.
});
