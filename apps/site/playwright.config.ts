import { defineConfig } from "@playwright/test";

const port = 4329;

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
  webServer: {
    command: `npm run preview -- --port ${port}`,
    url: `http://localhost:${port}`,
    reuseExistingServer: false,
  },
});
