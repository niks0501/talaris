import { defineConfig } from "astro/config";
import { settings } from "./src/settings.ts";

export default defineConfig({
  output: "static",
  base: settings.base,
  trailingSlash: "ignore",
  devToolbar: { enabled: false },
  // The app's tokens, icons, glass and logo are imported from where they live.
  vite: { server: { fs: { allow: ["../.."] } } },
});
