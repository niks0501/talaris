import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { headlines, settings } from "../src/settings.ts";

// WHY: Browser rasterisation varies by platform. Track the inputs and the actual files saved
// together by the generator, ignoring checkout line endings in text files.
export function pictureHashes() {
  const text = (file: string) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  const home = text("src/pages/index.astro");
  return {
    light: hash(text("../../assets/brand/talaris-logo.svg")),
    dark: hash(text("../../assets/brand/talaris-logo-dark.svg")),
    hero: hash(JSON.stringify([
      headlines[settings.headline], home.slice(0, home.indexOf("</section>")),
      text("src/components/Tape.astro"), text("src/layouts/Page.astro"),
      text("src/lib/voice.ts"), text("src/data/voice.json"),
      text("src/styles/site.css"), text("../desktop/src/tokens.css"),
    ])),
    svg: hash(text("public/favicon.svg")),
    ico: hash(readFileSync("public/favicon.ico")),
    apple: hash(readFileSync("public/apple-touch-icon.png")),
    social: hash(readFileSync("public/social.png")),
  };
}
