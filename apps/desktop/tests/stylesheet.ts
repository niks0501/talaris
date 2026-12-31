import { readFileSync } from "node:fs";

export function componentStyles() {
  const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
  // WHY: The `\s+` also keeps affected.mjs from reading this pattern as an import of the file.
  return read("components.css").replace(/@import\s+"\.\/([^"]+)";/g, (_, part) => part === "tokens.css" ? "" : read(part));
}
