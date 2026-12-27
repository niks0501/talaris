import assert from "node:assert/strict";
import { icon } from "../src/icons.ts";

// DESIGN.md, Shapes: inspect rendered buttons, including those with nested decorative spans.
export function checkControls(html: string, logoAllowed = false) {
  if (!logoAllowed) {
    assert.doesNotMatch(html, /<(?:img|svg)[^>]*logo/i, "DESIGN.md: reserve the logo for setup and Interviews");
  }
  for (const [, attrs, body] of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    if (!body.includes('<svg class="icon') || body.replace(/<[^>]+>/g, "").trim()) continue;
    for (const name of ["title", "aria-label"]) {
      assert.match(attrs, new RegExp(String.raw`\s${name}="[^"\s][^"]*"`), `Add ${name} to ${attrs}`);
    }
  }
  for (const [, body] of html.matchAll(/<(?:div|p) class="(?:warning|study-warning)">([\s\S]*?)<\/(?:div|p)>/g)) {
    assert.ok(body.includes(icon("triangle-alert")), "Pair the warning with triangle-alert");
    assert.ok(body.replace(/<[^>]+>/g, "").trim(), "Explain the warning in words");
  }
}
