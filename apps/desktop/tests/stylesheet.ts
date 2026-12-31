import { readFileSync } from "node:fs";

// The app's component styles as one sheet: components.css with its own parts written in where it
// imports them. tokens.css is left to the caller.
export function componentStyles() {
  const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
  // The `\s+` also keeps affected.mjs from reading this pattern as an import of the file.
  return read("components.css").replace(/@import\s+"\.\/([^"]+)";/g, (_, part) => part === "tokens.css" ? "" : read(part));
}
