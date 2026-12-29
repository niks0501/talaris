// Intent: TALA-217 / Goal F — check rendered output only for what static data cannot prove:
// stable claim IDs and destinations on home, shared claim status on docs, and rendered privacy
// dates plus disclosures (WebView2, no interview names in notifications, My words withdrawal,
// prompt recipients, plain copy, uninstall and public reports).
import { claims } from "../src/claims";
import { privacyPolicy } from "../src/policy";
import { expect, test } from "./test";

test("home renders each claim with its stable id, state and docs destination", async ({ page }) => {
  await page.goto("/");
  for (const claim of claims) {
    const row = page.locator(`[data-claim="${claim.id}"]`);
    await expect(row).toHaveCount(1);
    await expect(row).toHaveAttribute("data-state", claim.state);
    await expect(row).toContainText(claim.state === "checked" ? "Checked" : "Not yet");
    if (claim.docs) {
      await expect(row.getByRole("link")).toHaveAttribute("href", `/docs/${claim.docs}/`);
    } else {
      await expect(row.getByRole("link")).toHaveCount(0);
    }
  }
});

test("docs pages reflect the shared claim state for second-listen and lectures", async ({ page }) => {
  await page.goto("/docs/second-listen/");
  await expect(page.getByRole("main")).not.toContainText("Not yet available");

  await page.goto("/docs/mark/");
  await expect(page.getByRole("main")).toContainText("Not yet available");
});

test("privacy page renders distinct effective and changed dates plus required disclosures", async ({ page }) => {
  await page.goto("/privacy/");
  const main = page.getByRole("main");

  const dates = main.locator("[data-policy-dates]");
  await expect(dates).toContainText(`Effective since ${privacyPolicy.effectiveDate}.`);
  await expect(dates).toContainText(`Last changed ${privacyPolicy.lastChanged}.`);
  await expect(dates).not.toContainText("when this site opens");

  const latest = main.locator("[data-policy-change]").first();
  await expect(latest).toHaveAttribute("data-policy-change", privacyPolicy.lastChanged);

  // WebView2 background requests disclosure (PR #48).
  await expect(main).toContainText("WebView2’s browser process may still open HTTPS connections to Microsoft while a Talaris window is open and you are online.");
  // Notifications do not name the interview (PR #44).
  await expect(main).toContainText("It does not name the interview.");
  // My words withdrawal steps (PR #44).
  await expect(main).toContainText("Remove their name from My words too");
  // Prompt recipients (PR #60).
  await expect(main).toContainText("You ask Claude, ChatGPT or Antigravity.");
  // Plain copy consequence (PR #51 / PR #63).
  await expect(main).toContainText("without encryption");
  // Uninstall deletes interviews in package folder (PR #63).
  await expect(main).toContainText("Removing Talaris then deletes every interview kept there, without asking you first.");
  // Public reporting (PR #63 / PR #65).
  await expect(main).toContainText("There is no private way to report to us.");
  await expect(main.getByRole("link", { name: "GitHub issues" })).toHaveAttribute("href", "https://github.com/niks0501/talaris/issues");
});
