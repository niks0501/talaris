import { defineConfig } from "@playwright/test";

const port = 4329;
const unavailable = /the Get page says Talaris is not released/;
const alternate = "http://localhost:4330";

export default defineConfig({
  testDir: "tests",
  forbidOnly: true,
  // The page playing itself takes about a minute.
  timeout: 90_000,
  use: {
    baseURL: `http://localhost:${port}`,
    // Windows ships Edge, so no browser is downloaded there.
    channel: process.platform === "win32" ? "msedge" : undefined,
    viewport: { width: 1280, height: 860 },
    launchOptions: { args: ["--mute-audio"] },
  },
  // Exercise the pre-release journey against the same pages with no listing configured.
  projects: [
    { name: "published", grepInvert: unavailable },
    { name: "unavailable", grep: unavailable, use: { baseURL: alternate } },
  ],
  webServer: [
    { command: `npm run preview -- --port ${port}`, url: `http://localhost:${port}` },
    { command: "npm run dev -- --port 4330", url: alternate, env: { TALARIS_NO_STORE: "1" } },
  ],
});
