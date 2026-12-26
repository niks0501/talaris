// Every intent here is the brief for the docs: "A student finds how to do any Talaris task in the
// docs and can try the hard parts there", with "a contents list that marks the open page, search on
// the / key ... On this page, Before and Next, and a Contents and search button on phones", done
// "when every page opens from the list, from search and by keyboard, and the accessibility scan is
// clean in both themes".
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { messages } from "../src/messages";
import { expect, test } from "./test";

const contents: Record<string, [slug: string, title: string][]> = {
  Begin: [["start", "Start here"], ["install", "Install and first open"], ["practice", "Practice first"]],
  Interview: [["record", "Record an interview"], ["mark", "Mark a moment"], ["import", "Bring in audio files"], ["voice-notes", "Join voice notes"]],
  Text: [["listening", "Fast or More accurate"], ["my-words", "My words"], ["second-listen", "The second listen"], ["speakers", "Who is speaking"]],
  Check: [["check", "Check a quote"], ["fix", "Fix a word or a speaker change"], ["labels", "Labels, notes and names"]],
  Use: [["theme-table", "The theme table"], ["save", "Save as Word, Excel and more"], ["proof", "The defense proof pack"], ["ai-chat", "Ask AI about an interview"]],
  Help: [["keys", "Keys and shortcuts"], ["files", "Files and storage"], ["trouble", "When something goes wrong"], ["licences", "Licences"]],
};
const all = Object.values(contents).flat();

const toc = (page: Page) => page.getByRole("navigation", { name: "Docs" });
const searchBox = (page: Page) => page.getByRole("searchbox", { name: "Search the docs" });
const title = (page: Page) => page.getByRole("heading", { level: 1 });

test("every page opens from the contents list by keyboard, which marks it as open", async ({ page }) => {
  await page.goto("/docs/start/");
  for (const [group, pages] of Object.entries(contents))
    await expect(toc(page).getByRole("list", { name: group }).getByRole("link")).toHaveText(pages.map(([, name]) => name));
  for (const [slug, name] of all) {
    await toc(page).getByRole("link", { name, exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`/docs/${slug}/`);
    await expect(title(page)).toHaveText(name);
    await expect(toc(page).locator("[aria-current=page]")).toHaveText(name);
  }
});

test("every page opens from search, reached with the / key and the keyboard alone", async ({ page }) => {
  for (const [slug, name] of all) {
    await page.goto(slug === "start" ? "/docs/licences/" : "/docs/start/");
    await page.keyboard.press("/");
    await expect(searchBox(page)).toBeFocused();
    // One input, so one search: typed letter by letter, a later list replaces the result just focused.
    await page.keyboard.insertText(name);
    const hit = toc(page).getByRole("link").filter({ has: page.locator("b", { hasText: new RegExp(`^${name}$`) }) });
    await hit.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`/docs/${slug}/`);
  }
});

test("the words of a message on screen find its page, with the words marked", async ({ page }) => {
  await page.goto("/docs/start/");
  await searchBox(page).fill("Windows did not accept the copy");
  const first = toc(page).getByRole("link").first();
  await expect(first).toContainText("When something goes wrong");
  await expect(first.locator("mark", { hasText: "accept" })).toBeVisible();
  await expect(toc(page).getByRole("link", { name: "Start here", exact: true })).toBeHidden();

  await searchBox(page).fill("zzzz");
  await expect(toc(page).getByRole("status")).toHaveText("No page matches. Try one word, such as record or lock.");
  await page.keyboard.press("Escape");
  await expect(searchBox(page)).toHaveValue("");
  await expect(toc(page).getByRole("link", { name: "Start here", exact: true })).toBeVisible();
});

test("a page leads to its sections, to the pages beside it and to its file on GitHub", async ({ page }) => {
  await page.goto("/docs/record/");
  await page.getByRole("navigation", { name: "On this page" }).getByRole("link", { name: "If the PC turns off" }).click();
  await expect(page.getByRole("heading", { name: "If the PC turns off" })).toBeInViewport();
  await expect(page.getByRole("link", { name: "Suggest a fix" })).toHaveAttribute(
    "href",
    "https://github.com/niks0501/talaris/edit/main/apps/site/src/content/docs/record.md",
  );
  const beside = page.getByRole("navigation", { name: "Before and next" });
  await expect(beside.getByRole("link")).toHaveText([/Before\s*Practice first/, /Next\s*Mark a moment/]);
  await beside.getByRole("link", { name: /Mark a moment/ }).click();
  await expect(title(page)).toHaveText("Mark a moment");
  await expect(page.getByRole("navigation", { name: "Main" }).locator("[aria-current=page]")).toHaveText("Docs");
});

test("a pressed key lights its row, and the finder lists every message before typing", async ({ page }) => {
  await page.goto("/docs/keys/");
  const lit = page.locator(".keys .hit");
  await expect(lit).toHaveCount(0);
  await page.keyboard.press("q");
  await expect(lit).toContainText("Quote it");
  await page.keyboard.press("Control+Shift+M");
  await expect(lit).toContainText("Mark a moment");
  await page.keyboard.press("Shift+ArrowLeft");
  await expect(lit).toContainText("Shorter or longer quote");
  // Typing in the search field is not a shortcut.
  await searchBox(page).press("q");
  await expect(lit).toContainText("Shorter or longer quote");

  await page.goto("/docs/trouble/");
  await expect(page.getByRole("main").getByRole("heading", { level: 3 }).filter({ visible: true })).toHaveCount(messages.length);
});

test("the hard parts can be tried on their pages", async ({ page }) => {
  await page.goto("/docs/check/");
  const lock = page.getByRole("button", { name: "Lock" });
  await expect(lock).toBeDisabled();
  await page.getByRole("button", { name: "Hear", exact: true }).click();
  await expect(page.locator("[data-words] .now")).toHaveCount(1);
  await expect(lock).toBeDisabled();

  await page.goto("/docs/record/");
  await page.getByRole("button", { name: /Start recording, a picture/ }).click();
  await page.getByRole("button", { name: /^Mark/ }).click();
  await page.getByRole("button", { name: "Stop recording" }).click();
  await expect(page.locator("[data-record]").getByRole("status")).toHaveText("Text is ready, 1 key moment first");

  await page.goto("/docs/theme-table/");
  await page.locator(".q").first().click();
  await page.getByRole("button", { name: "Put it in Place to focus" }).click();
  await expect(page.locator("[data-table]").getByRole("status")).toHaveText("Moved P01’s quote to Place to focus.");
});

test("on a phone the contents and search wait behind one button", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/docs/record/");
  const button = page.getByRole("button", { name: "Contents and search" });
  await expect(searchBox(page)).toBeHidden();
  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(searchBox(page)).toBeFocused();
  await toc(page).getByRole("link", { name: "My words", exact: true }).click();
  await expect(title(page)).toHaveText("My words");
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`search results, a lit key and the phone list pass the WCAG 2.2 AA checks in the ${colorScheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const scan = async () => {
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
      expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
    };
    await page.goto("/docs/keys/");
    await page.keyboard.press("q");
    await searchBox(page).fill("lock");
    await expect(toc(page).locator("mark").first()).toBeVisible();
    await scan();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/docs/record/");
    await page.getByRole("button", { name: "Contents and search" }).click();
    await scan();
  });
}

test.describe("with JavaScript off", () => {
  test.use({ javaScriptEnabled: false });

  test("a docs page still has its words and the whole list, on a phone too", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/docs/check/");
    await expect(title(page)).toHaveText("Check a quote");
    await expect(toc(page).getByRole("link")).toHaveCount(22);
    await expect(toc(page).getByRole("link", { name: "Licences" })).toBeVisible();
    await expect(searchBox(page)).toBeHidden();
    await expect(page.getByRole("button").filter({ visible: true })).toHaveCount(0);
  });
});
