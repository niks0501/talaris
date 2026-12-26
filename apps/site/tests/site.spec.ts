// Every intent here is the website's launch brief: "a home page that works like Talaris: a voice
// slides under glass and becomes words, the page can play itself, and a list says what works and
// what does not yet", usable in both themes, by keyboard, at 320 px, with less motion and without
// scripts.
import AxeBuilder from "@axe-core/playwright";
import { readdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { messages } from "../src/messages";
import { expect, test } from "./test";

const docsPages = readdirSync("src/content/docs").map((file) => `/docs/${file.replace(/\.md$/, "")}/`);
const everyPage = ["/", "/get/", "/privacy/", "/support/", "/no-such-page", ...docsPages];

const scene = (page: Page, name: string) => page.locator(`[data-scene="${name}"]`);
const tape = (page: Page) => page.getByRole("slider", { name: "Move through the practice interview" });
const clip = /sample\.(webm|m4a)$/;

test("the lock stays closed until the line has been heard", async ({ page }) => {
  await page.goto("/");
  const check = scene(page, "Check");
  await check.scrollIntoViewIfNeeded();
  const lock = check.getByRole("button", { name: "Lock" });
  await expect(lock).toBeDisabled();

  await check.getByRole("button", { name: "Hear", exact: true }).click();
  await expect(check.locator("[data-words] .now")).toHaveCount(1);
  await expect(lock).toBeDisabled();

  await check.getByRole("button", { name: "five" }).click();
  await expect(check.locator("[data-words]")).toHaveText("“It closes at five.”");
  await expect(lock).toBeDisabled();

  await check.getByRole("button", { name: "Hear again" }).click();
  await expect(lock).toBeEnabled();
  await expect(lock).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(check.getByRole("status")).toContainText("Locked by ear");
});

test("the voice can be moved through word by word with the keyboard and by dragging", async ({ page }) => {
  await page.goto("/");
  const slider = tape(page);
  await expect(slider).toHaveAttribute("aria-valuetext", "P00: fine.");

  await slider.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveAttribute("aria-valuetext", "P00: at");
  await page.keyboard.press("Home");
  await expect(slider).toHaveAttribute("aria-valuetext", "Interviewer: What");

  const box = (await slider.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect(slider).not.toHaveAttribute("aria-valuetext", "Interviewer: What");
});

test("sound is fetched and played only after a press, and ends on what the ear found", async ({ page }) => {
  const fetched: string[] = [];
  page.on("request", (request) => clip.test(request.url()) && fetched.push(request.url()));
  await page.goto("/");
  await expect(tape(page)).toHaveAttribute("aria-valuetext", "P00: fine.");
  expect(fetched).toEqual([]);

  await page.getByRole("button", { name: "Hear this line" }).click();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  // The clip has to play to its end first.
  await expect(page.getByText("The voice says five. The text says fine.")).toBeVisible({ timeout: 20_000 });
  expect(fetched).toHaveLength(1);
});

test("the page plays itself through every scene, and stops when the person wants it back", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    const seen: string[] = ((window as unknown as { seen: string[] }).seen = []);
    new MutationObserver(() => {
      const on = document.querySelector<HTMLElement>(".scene.on")?.dataset.scene;
      if (on && seen.at(-1) !== on) seen.push(on);
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["class"] });
  });
  const play = page.getByRole("button", { name: "Play this page" });
  const stop = page.getByRole("button", { name: "Stop playing this page" });

  await play.click();
  await expect(stop).toBeVisible();
  await expect(play).toBeVisible({ timeout: 75_000 });
  expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual([
    "Listen", "Record", "Check", "Fieldwork", "Themes", "Defend", "Private", "Proof", "Get it",
  ]);

  await play.click();
  await page.keyboard.press("Escape");
  await expect(play).toBeVisible();

  await play.click();
  await expect(stop).toBeVisible();
  await page.mouse.move(600, 400);
  await page.mouse.wheel(0, 200);
  await expect(play).toBeVisible();
});

test("with less motion the voice rests at once and a pin jumps without travelling", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  expect(await tape(page).getAttribute("aria-valuetext")).toBe("P00: fine.");

  // Read in the same task as the press: a glide would not have moved yet.
  const top = await page.evaluate(() => {
    document.querySelector<HTMLElement>('[aria-label="5. Themes"]')!.click();
    return Math.abs(document.querySelector('[data-scene="Themes"]')!.getBoundingClientRect().top);
  });
  expect(top).toBeLessThan(860 / 2);
});

test("a quote moves between themes by press or by drag, and can be put back and trimmed", async ({ page }) => {
  await page.goto("/");
  const themes = scene(page, "Themes");
  await themes.scrollIntoViewIfNeeded();
  const theme = (n: number) => themes.locator(".theme").nth(n);
  const quote = themes.locator(".q").first();
  await expect(theme(0)).toContainText("first jeep");

  await quote.click();
  await themes.getByRole("button", { name: "Put it in Place to focus" }).click();
  await expect(themes.getByRole("status")).toHaveText("Moved P01’s quote to Place to focus.");
  await expect(theme(0)).not.toContainText("first jeep");
  await themes.getByRole("button", { name: "Undo" }).click();
  await expect(theme(0)).toContainText("first jeep");

  await themes.locator(".q", { hasText: "first jeep" }).dragTo(themes.locator('.cell[data-r="2"][data-p="P01"]'));
  await expect(theme(2)).toContainText("first jeep");

  await expect(themes.locator("[data-themes]")).toContainText("um,");
  await themes.getByRole("button", { name: "Trimmed" }).click();
  await expect(themes.locator("[data-themes]")).not.toContainText("um,");
});

test("the recording picture marks a moment and lists it first, without using the microphone", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => {
      throw new Error("the website asked for the microphone");
    };
  });
  await page.goto("/");
  const record = scene(page, "Record");
  await record.getByRole("button", { name: /Start recording/ }).click();
  await record.getByRole("button", { name: /Mark/ }).click();
  await record.getByRole("button", { name: "Stop recording" }).click();
  await expect(record.getByRole("status")).toHaveText("Text is ready, 1 key moment first");
});

test("the list says which claims were checked and which are not ready", async ({ page }) => {
  await page.goto("/");
  const rows = scene(page, "Proof").getByRole("listitem");
  await expect(rows.filter({ hasText: /^\s*Checked/ })).toHaveCount(8);
  await expect(rows.filter({ hasText: /^\s*Not yet/ })).toHaveCount(2);
  // The app now counts a quote as heard only when its sound has ended.
  await expect(rows.filter({ hasText: "Waits for the sound to end" })).toContainText("Checked");
  // The app runs the second listen by itself, so neither the list nor its page may call it missing.
  const twice = rows.filter({ hasText: "key moments twice" });
  await expect(twice).toContainText("Checked");
  await twice.getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("The second listen");
  await expect(page.getByRole("main")).not.toContainText("Not yet available");
});

test("the keyboard starts at a skip link, on a page with one title and its place marked", async ({ page }) => {
  await page.goto("/");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to the page" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Quotes you can defend.");
  await expect(page.getByRole("navigation", { name: "Main" }).locator("[aria-current=page]")).toHaveText("Overview");
});

// The publishing brief's check in Windows high contrast, which paints every background the same.
test("in Windows high contrast the open page and the current scene keep a mark", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
  await page.goto("/");
  const outline = (name: string) => page.locator(name).evaluate((element) => getComputedStyle(element).outlineStyle);
  expect(await outline(".nav a[aria-current]")).toBe("solid");
  expect(await outline('.pin[aria-current]')).toBe("solid");
  expect(await outline(".nav a:not([aria-current]) >> nth=0")).toBe("none");
});

// Found by the publishing brief's screen reader pass, which read the words as one long one.
test("a screen reader hears the words Talaris learns one at a time", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".chips")).toHaveText("jeepney Brgy. San Roque GCash sari-sari store commute time");
});

test("an address that does not exist says so and leads home", async ({ page }) => {
  const response = await page.goto("/no-such-page");
  expect(response!.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("No sound here.");
  await page.getByRole("link", { name: "Go to the home page" }).click();
  await expect(tape(page)).toBeVisible();
});

test.describe("with JavaScript off", () => {
  test.use({ javaScriptEnabled: false });

  test("every line of text and every link is there, with no button that does nothing", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Quotes you can defend.");
    await expect(page.getByRole("heading", { level: 2 })).toHaveCount(8);
    for (const heading of await page.getByRole("heading", { level: 2 }).all()) await expect(heading).toBeVisible();
    await expect(page.getByText("The text says: “It closes at fine.”")).toBeAttached();
    await expect(page.getByText("first jeep")).toBeVisible();
    await expect(scene(page, "Proof").getByRole("listitem")).toHaveCount(10);
    await expect(page.getByRole("button").filter({ visible: true })).toHaveCount(0);
    for (const name of ["Read the docs", "How recording works", "Read the privacy policy", "Start with the docs"])
      await expect(page.getByRole("link", { name })).toBeVisible();

    await page.goto("/support/");
    await expect(page.getByRole("searchbox")).toBeHidden();
    await expect(page.getByRole("heading", { level: 3 }).filter({ visible: true })).toHaveCount(messages.length);
    await expect(page.getByRole("link", { name: "Open an issue on GitHub" })).toBeVisible();
  });
});

test("before the first press the page is small, stays still and asks no one else", async ({ page }) => {
  const elsewhere: string[] = [];
  page.on("request", (request) => !/^(data:|http:\/\/localhost:)/.test(request.url()) && elsewhere.push(request.url()));
  await page.goto("/", { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);
  const { bytes, shift } = await page.evaluate(
    () =>
      new Promise<{ bytes: number; shift: number }>((resolve) => {
        let shift = 0;
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[])
            if (!entry.hadRecentInput) shift += entry.value;
        }).observe({ type: "layout-shift", buffered: true });
        const entries = [...performance.getEntriesByType("navigation"), ...performance.getEntriesByType("resource")];
        // The unpacked size: a host that compresses can only send less.
        const bytes = (entries as PerformanceResourceTiming[]).reduce((sum, e) => sum + e.decodedBodySize, 0);
        setTimeout(() => resolve({ bytes, shift }), 500);
      }),
  );
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThan(150 * 1024);
  expect(shift).toBeLessThan(0.02);
  expect(elsewhere).toEqual([]);
  expect(await page.context().cookies()).toEqual([]);
});

for (const [width, height] of [[320, 700], [390, 860], [768, 1000], [1040, 820], [1600, 900]]) {
  test(`nothing scrolls sideways or overlaps the top bar at ${width} px`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height });
    for (const path of everyPage) {
      await page.goto(path);
      const faults = await page.evaluate(() => {
        const wide = [...document.querySelectorAll("h1, h2, h3, p, a, button, li")]
          .filter((e) => !e.closest(".tape, .sr, .skip"))
          .filter((e) => {
            const box = e.getBoundingClientRect();
            return box.width && (box.right > innerWidth + 1 || box.left < -1);
          })
          .map((e) => e.textContent!.trim().slice(0, 30));
        const top = [...document.querySelectorAll(".top > *")].map((e) => e.getBoundingClientRect());
        const overlap = top.some((a, i) => top.some((b, j) => j > i && a.right > b.left + 1 && b.right > a.left + 1));
        return { scrolls: document.documentElement.scrollWidth > innerWidth, wide, overlap };
      });
      expect(faults, path).toEqual({ scrolls: false, wide: [], overlap: false });
    }
  });
}

test("on the narrowest phone the voice notes settle inside their tile", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/");
  const lengths = page.locator(".notes .num");
  await lengths.first().scrollIntoViewIfNeeded();
  // A ratio below 1 means the tile is cutting the number off.
  for (const length of await lengths.all()) await expect(length).toBeInViewport({ ratio: 1 });
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`every page passes the WCAG 2.2 AA checks in the ${colorScheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    for (const path of everyPage) {
      await page.goto(path);
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
      expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), path).toEqual([]);
    }
  });
}
