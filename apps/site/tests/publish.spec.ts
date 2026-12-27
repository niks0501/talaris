// Every intent here is the publishing brief: "the sitemap, page descriptions, the social picture
// made from the real home page, and favicons from the Talaris logo", the address "in one settings
// file", and "a preview for pull requests that touch the site".
import { pictureHashes } from "../scripts/picture-inputs.ts";
import { readFileSync, readdirSync } from "node:fs";
import { sitePaths, touchesSite } from "../scripts/skip-preview.ts";
import { settings } from "../src/settings";
import { expect, test } from "./test";

const docs = readdirSync("src/content/docs").map((file) => `/docs/${file.replace(/\.md$/, "")}/`);
const listed = ["/", "/get/", "/privacy/", "/support/", ...docs].sort();

test("the sitemap lists every page at the public address, and robots.txt points to it", async ({ request }) => {
  const sitemap = await (await request.get("/sitemap.xml")).text();
  const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]).sort();
  expect(urls).toEqual(listed.map((path) => settings.siteUrl + path));
  const robots = await (await request.get("/robots.txt")).text();
  expect(robots).toContain(`Sitemap: ${settings.siteUrl}/sitemap.xml`);
});

test("each page has its own description and names its one public address", async ({ page }) => {
  const descriptions: string[] = [];
  for (const path of listed) {
    await page.goto(path);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", settings.siteUrl + path);
    const description = (await page.locator('meta[name="description"]').getAttribute("content"))!;
    expect(description.length, path).toBeGreaterThan(20);
    descriptions.push(description);
  }
  expect(new Set(descriptions).size).toBe(listed.length);
  await page.goto("/no-such-page");
  await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex");
});

test("the published pictures match the logo and home page used to generate them", () => {
  const generated = JSON.parse(readFileSync("scripts/pictures.json", "utf8"));
  expect(pictureHashes(), "Run npm run pictures in apps/site and commit the pictures and scripts/pictures.json").toEqual(generated);
});

test("a shared link shows a 1200 by 630 picture, and the tab has its icons", async ({ page, request }) => {
  await page.goto("/");
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content", `${settings.siteUrl}/social.png`);
  const picture = await (await request.get("/social.png")).body();
  // A PNG states its width and height in bytes 16 to 23.
  expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([1200, 630]);
  const icons = await page.locator('link[rel*="icon"]').evaluateAll((links) => links.map((link) => link.getAttribute("href")!));
  expect(icons).toEqual(["/favicon.ico", "/favicon.svg", "/apple-touch-icon.png"]);
  for (const icon of icons) expect((await request.get(icon)).status(), icon).toBe(200);
  expect(await (await request.get("/favicon.svg")).text()).toContain("prefers-color-scheme:dark");
});

test("a preview is built for a branch that touches the site, and not for one that only touches the engine", () => {
  expect(sitePaths().length).toBeGreaterThan(3);
  // The files of two real changes: the docs pages, and work on the recording engine.
  expect(touchesSite(["README.md", "apps/site/src/content/docs/check.md"])).toBe(true);
  expect(touchesSite(["apps/desktop/src/tokens.css"])).toBe(true);
  expect(touchesSite(["crates/core/src/recording.rs", "Cargo.lock"])).toBe(false);
});
