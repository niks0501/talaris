// Makes the site's pictures from their sources: the tab icons from the Talaris logo, and the
// social picture from the real home page. Run it with `npm run pictures` after either changes.
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const brand = "../../assets/brand/";
const light = readFileSync(`${brand}talaris-logo.svg`, "utf8");
const dark = readFileSync(`${brand}talaris-logo-dark.svg`, "utf8");

const groups = /<g fill="(#\w+)">([\s\S]*?)<\/g>/g;
const colours = (svg: string) => [...svg.matchAll(groups)].map((m, i) => `.c${i}{fill:${m[1]}}`).join("");
const shapes = [...light.matchAll(groups)].map((m, i) => `<g class="c${i}">${m[2]}</g>`).join("");
const [x, y, width, height] = light.match(/viewBox="([^"]+)"/)![1].split(" ").map(Number);
// A square around the logo, which every tab expects.
writeFileSync(
  "public/favicon.svg",
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y - (width - height) / 2} ${width} ${width}">
<style>${colours(light)}@media (prefers-color-scheme:dark){${colours(dark)}}</style>
${shapes}
</svg>
`,
);

const port = 4331;
const server = spawn(process.execPath, ["node_modules/astro/bin/astro.mjs", "preview", "--port", String(port)]);
const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined });
try {
  // The small icon and the home-screen icon cannot follow the theme, so they sit on a light ground.
  const tile = async (size: number, inset: number) => {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    const logo = `data:image/svg+xml;base64,${Buffer.from(light).toString("base64")}`;
    await page.setContent(
      `<body style="margin:0;width:${size}px;height:${size}px;display:grid;place-items:center;background:#fff"><img src="${logo}" width="${size - 2 * inset}">`,
    );
    const png = await page.screenshot();
    await page.close();
    return png;
  };
  writeFileSync("public/apple-touch-icon.png", await tile(180, 22));
  const small = await tile(32, 1);
  // An .ico file is a six-byte header and one sixteen-byte entry in front of a PNG.
  const head = Buffer.alloc(22);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(1, 4);
  head.set([32, 32], 6);
  head.writeUInt16LE(1, 10);
  head.writeUInt16LE(32, 12);
  head.writeUInt32LE(small.length, 14);
  head.writeUInt32LE(22, 18);
  writeFileSync("public/favicon.ico", Buffer.concat([head, small]));

  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, reducedMotion: "reduce" });
  for (let tries = 0; ; tries++) {
    try {
      await page.goto(`http://localhost:${port}/`, { waitUntil: "networkidle" });
      break;
    } catch (error) {
      if (tries > 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  // The player, the buttons and the note under them are for pressing, which a picture cannot be.
  // Without them the headline and the tape settle in the middle. The tape lets its glass cast a
  // whole shadow, which its own edge would cut in a still.
  await page.addStyleTag({ content: ".player, .top .btn, .nav, .hero .acts, .hero .under { display: none } .tape { overflow: visible }" });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: "public/social.png" });
} finally {
  await browser.close();
  server.kill();
}
