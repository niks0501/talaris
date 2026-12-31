import { readdirSync } from "node:fs";
import { HELP_KEYS } from "../../desktop/src/practice";
import { isWordInAppSource, readAppSource } from "./app-source";
import { expect, test } from "./test";

const docsPages = readdirSync("src/content/docs").map((file) => `/docs/${file.replace(/\.md$/, "")}/`);

const appSource = readAppSource(["../desktop/src", "../desktop/src-tauri/src"]);
const inApp = (words: string) => isWordInAppSource(appSource, words);

// Intent: an honest download page. Alpha builds are listed on GitHub, with their risks
// said first; the page itself offers no file and no Store listing before there is one.
test("the Get page says Talaris is not released and sends testers to the alpha list with its risks", async ({ page }) => {
  await page.goto("/get/");
  const main = page.getByRole("main");
  await expect(main.getByText("Not released yet")).toBeVisible();
  await expect(main.getByRole("link", { name: "Read the docs" })).toBeVisible();
  const targets = await main.getByRole("link").evaluateAll((links) => links.map((a) => (a as HTMLAnchorElement).href));
  expect(targets.filter((to) => /\.(exe|msi|msix|zip)$|microsoft\.com/.test(to))).toEqual([]);
  await expect(main.getByRole("link", { name: "GitHub pre-releases" })).toHaveAttribute("href", "https://github.com/niks0501/talaris/releases");
  await expect(main).toContainText("unsigned, installing it needs an administrator, and uninstalling it deletes its interviews");
  await main.getByRole("link", { name: "How to install an alpha" }).click();
  await expect(page.getByRole("heading", { name: "Try an alpha test build" })).toBeInViewport();
});

test("the privacy page stays at /privacy/ and answers what a person with recordings asks", async ({ page }) => {
  await page.goto("/privacy/");
  for (const name of ["What Talaris uses", "Where it is kept", "When something leaves your PC", "See it, copy it, delete it", "This website"])
    await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
  const main = page.getByRole("main");
  // Intent: students are told what is encrypted, what is not and what a Windows reset can cost.
  await expect(main).toContainText("Talaris encrypts your saved interviews");
  await expect(main).toContainText("Not everything is encrypted");
  await expect(main.getByRole("heading", { level: 2, name: "If Windows is reset" })).toBeVisible();
  // Intent: the page is true about uninstalling: interviews go without a question, and Import
  // brings back only the sound of a copy, while pasting the folder back brings the rest.
  await expect(main).toContainText("Removing Talaris then deletes every interview kept there, without asking you first.");
  await expect(main).toContainText("Import takes only the sound from such a copy.");
  await expect(main).toContainText("paste the whole copied folder into the jobs folder");
  // Intent: the user chose public GitHub issues as the only place reports go.
  await expect(main.getByRole("link", { name: "GitHub issues" })).toHaveAttribute("href", "https://github.com/niks0501/talaris/issues");
  await expect(main).toContainText("There is no private way to report to us.");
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
  expect(await page.locator(".find .icon > *").count()).toBeGreaterThan(0);

  await box.fill("sound file");
  await expect(shown).toHaveText(["Sound file missing"]);
  await expect(page.getByRole("status")).toHaveText("1 found");

  await box.fill("purple");
  await expect(shown).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText("No message matches. Try one word, such as sound or file.");
});

test("every message and button these pages name is one the app shows", async ({ page }) => {
  const named: string[] = [];
  for (const path of ["/get/", "/privacy/", "/support/", ...docsPages]) {
    await page.goto(path);
    named.push(...(await page.locator(".app").allTextContents()));
  }
  expect(named.length).toBeGreaterThan(100);
  expect([...new Set(named)].filter((words) => !inApp(words))).toEqual([]);
});

test("every key the docs show is one the app takes", async ({ page }) => {
  const combos = ["Ctrl+Shift+Space", "Ctrl+Shift+M", "Ctrl+Space"];
  expect(combos.filter((keys) => !inApp(keys))).toEqual([]);
  const known = new Set([...combos, ...HELP_KEYS.map(({ key }) => key), "Ctrl", "Alt", "1", "2"]);
  const shown: string[] = [];
  for (const path of docsPages) {
    await page.goto(path);
    shown.push(...(await page.locator("article kbd").allTextContents()));
  }
  expect(shown).toContain("Ctrl+Shift+Space");
  expect([...new Set(shown)].filter((key) => !known.has(key))).toEqual([]);
});
