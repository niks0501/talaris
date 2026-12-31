// The public release uses the same Philippine Store listing as GitHub, not a second installer.
import { expect, test } from "./test";

const listing = "https://apps.microsoft.com/detail/9PNQV7478SPV";

test("Home leads to the free Philippine Store release and its install guide", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-scene="Get it"]').getByRole("link", { name: "Get Talaris" }).click({ timeout: 5000 });
  const main = page.getByRole("main");
  await expect(main.getByRole("link", { name: "Get it from Microsoft Store" })).toHaveAttribute("href", listing);
  await expect(main).toContainText("Free in the Philippines");
  await expect(main).toContainText("Use made-up interviews only");
  await expect(main.locator('a[href$=".msix"], a[href$=".exe"], a[href$=".zip"], a[href$=".msi"]')).toHaveCount(0);
  await main.getByRole("link", { name: "See each step" }).click();
  const guide = page.getByRole("article");
  await expect(guide.getByRole("link", { name: "Microsoft Store" })).toHaveAttribute("href", listing);
  await expect(guide).not.toContainText("Not yet available");
  await expect(guide).toContainText("Philippines");
  await expect(guide).toContainText("Removing Talaris");
});
