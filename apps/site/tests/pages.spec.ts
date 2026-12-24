// Every intent here is the brief for these three pages: visitors and the Microsoft Store "find a
// true privacy policy, a way to get help, and an honest download page", and help is asked for on
// GitHub issues only, "where everyone can read them".
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "./test";

// What the app can put on screen: its code without comments, Rust tests or the component sampler.
const appSource = ["../desktop/src", "../desktop/src-tauri/src"]
  .flatMap((folder) =>
    readdirSync(folder)
      .filter((name) => /\.(ts|rs)$/.test(name) && name !== "components-page.ts")
      .map((name) => readFileSync(`${folder}/${name}`, "utf8").split("#[cfg(test)]")[0]),
  )
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");

test("the Get page says Talaris is not released and offers nothing to download", async ({ page }) => {
  await page.goto("/get/");
  const main = page.getByRole("main");
  await expect(main.getByText("Not released yet")).toBeVisible();
  await expect(main.getByRole("link", { name: "Read the docs" })).toBeVisible();
  const targets = await main.getByRole("link").evaluateAll((links) => links.map((a) => (a as HTMLAnchorElement).href));
  expect(targets.filter((to) => /\.(exe|msi|msix|zip)$|microsoft\.com|\/releases/.test(to))).toEqual([]);
});

test("the privacy page stays at /privacy/ and answers what a person with recordings asks", async ({ page }) => {
  await page.goto("/privacy/");
  for (const name of ["What Talaris uses", "Where it is kept", "When something leaves your PC", "See it, copy it, delete it", "This website"])
    await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
  const main = page.getByRole("main");
  await expect(main).toContainText("adds no password or encryption of its own today");
  await expect(main).toContainText("We have not yet tested what removing the app does");
  await expect(main.getByRole("link", { name: "Read Vercel’s privacy notice" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Main" }).locator("[aria-current=page]")).toHaveText("Privacy");
});

test("help is asked for on GitHub, in public, never with a recording and by no email", async ({ page }) => {
  await page.goto("/support/");
  const main = page.getByRole("main");
  await expect(main.getByRole("link", { name: "Open an issue on GitHub" })).toHaveAttribute("href", "https://github.com/niks0501/talaris/issues");
  await expect(main).toContainText("Everyone can read what you write there");
  await expect(main).toContainText("Never send a recording, a transcript or a participant’s name.");
  for (const path of ["/support/", "/privacy/"]) {
    await page.goto(path);
    await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
  }
});

test("typing the words on the screen finds their fix", async ({ page }) => {
  await page.goto("/support/");
  const box = page.getByRole("searchbox", { name: "Words on your screen" });
  const shown = page.getByRole("main").getByRole("heading", { level: 3 }).filter({ visible: true });
  await expect(shown).toHaveCount(4);
  // A name the app's icon set lacks still renders an empty picture without an error.
  expect(await page.locator(".find .icon > *").count()).toBeGreaterThan(0);

  await box.fill("sound file");
  await expect(shown).toHaveText(["Sound file missing"]);
  await expect(page.getByRole("status")).toHaveText("1 found");

  await box.fill("purple");
  await expect(shown).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText("No message matches. Try one word, such as sound or file.");
});

// Each word marked as the app's must still be in the app, or a person looks for nothing.
test("every message and button these pages name is one the app shows", async ({ page }) => {
  const named: string[] = [];
  for (const path of ["/get/", "/privacy/", "/support/"]) {
    await page.goto(path);
    named.push(...(await page.locator(".app").allTextContents()));
  }
  expect(named.length).toBeGreaterThan(20);
  const gone = [...new Set(named)].filter((words) => {
    const exact = words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return !new RegExp(`(?<![A-Za-z])${exact}(?![A-Za-z])`).test(appSource);
  });
  expect(gone).toEqual([]);
});
