import { defineConfig } from "vite";
import { resolve } from "path";

export default defineConfig(({ mode }) => ({
  clearScreen: false,
  server: {
    port: 1420,
    // Tauri needs a fixed port, but parallel Node tests use Vite's resolved URL.
    strictPort: !process.env.NODE_TEST_CONTEXT,
    // The logo files live at the repository root.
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
        // `vite build --mode components` also builds the component page; the app does not ship it.
        ...(mode === "components" ? { components: resolve(__dirname, "components.html") } : {}),
      },
    },
  },
}));
