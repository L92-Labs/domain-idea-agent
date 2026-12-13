import { expect, test } from "@playwright/test";
import { installBrandMocks } from "./brand-fixtures";

const STUDIO_URL = "/brand-studio?name=Lumen&idea=A%20calm%20focus%20timer%20for%20deep%20work";

test.describe("Brand Studio direction-first workflow", () => {
  test("authors the full direction and lets the user refine color and mark", async ({ page }) => {
    await installBrandMocks(page);
    await page.goto(STUDIO_URL);

    await expect(page.getByRole("heading", { name: "A direction, not just a color palette" })).toBeVisible();
    await expect(page.getByText("Make room for deep work.", { exact: true })).toBeVisible();
    await expect(page.getByText(/Lumen suggests a small, steady light/)).toBeVisible();
    await expect(page.getByText(/Independent knowledge workers/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Focus feels different when the noise stops." })).toBeVisible();
    await expect(page.getByText("Start a focus session", { exact: true }).first()).toBeVisible();

    const colorways = page.getByRole("radio", { name: /Use palette/ });
    await expect(colorways).toHaveCount(3);
    await colorways.nth(1).click();
    await expect(colorways.nth(1)).toHaveAttribute("aria-checked", "true");

    await page.getByRole("button", { name: "Select candidate 1" }).click();
    await expect(page.getByText("Mark variants")).toBeVisible();
    await expect(page.getByText("Preview mockups")).toBeVisible();
    await expect(page.getByRole("button", { name: /Download brand kit/ })).toBeVisible();
  });

  test("keeps the free identity and launch copy available when logos require Pro", async ({ page }) => {
    await installBrandMocks(page, { logoForbidden: true });
    await page.goto(STUDIO_URL);

    await expect(page.getByRole("heading", { name: "A direction, not just a color palette" })).toBeVisible();
    await expect(page.getByText("Logo generation needs a Pro account")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Homepage messaging" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Focus feels different when the noise stops." })).toBeVisible();
    await expect(page.getByText("Color roles")).toBeVisible();
    await expect(page.getByRole("button", { name: /Download brand kit/ })).toBeVisible();
  });
});
