import { defineConfig } from "@playwright/test";

const unavailable = /the Get page says Talaris is not released/;

export default defineConfig({
  globalSetup: "./scripts/site-servers.ts",
  testDir: "tests",
  forbidOnly: true,
  timeout: 90_000,
  use: {
    baseURL: process.env.TALARIS_PREVIEW,
    // WHY: Windows ships Edge, so no browser is downloaded there.
    channel: process.platform === "win32" ? "msedge" : undefined,
    viewport: { width: 1280, height: 860 },
    launchOptions: { args: ["--mute-audio"] },
  },
  projects: [
    { name: "published", grepInvert: unavailable },
    { name: "unavailable", grep: unavailable, use: { baseURL: process.env.TALARIS_UNAVAILABLE } },
  ],
});
