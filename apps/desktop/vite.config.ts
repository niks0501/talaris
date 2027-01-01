import { defineConfig } from "vite";
import { resolve } from "path";
import manifest from "./package.json" with { type: "json" };

export default defineConfig(({ mode }) => ({
  clearScreen: false,
  define: { __APP_VERSION__: JSON.stringify(manifest.version) },
  server: {
    port: 1420,
    // WHY: Tauri needs a fixed port, but parallel Node tests use Vite's resolved URL.
    strictPort: !process.env.NODE_TEST_CONTEXT,
    fs: { allow: [resolve(__dirname, "../..")] },
  },
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        panel: resolve(__dirname, "index.html"),
        review: resolve(__dirname, "review.html"),
        ...(mode === "components" ? { components: resolve(__dirname, "components.html") } : {}),
      },
    },
  },
}));
