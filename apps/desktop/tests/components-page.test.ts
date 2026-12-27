import assert from "node:assert/strict";
import { test } from "node:test";
import type { Locator } from "playwright-core";
import { createServer } from "vite";
import { assertGlassLayers, assertWarningBanners, desktopPage, lowContrast } from "./rendered-page.ts";

// DESIGN.md: a group can contain several variants, each needing its own state row.
const groups = {
  Logo: 0, Buttons: 5, "Icon buttons": 3, "Split button": 1, "Record button": 1,
  "Recording island": 1, Dock: 2, "Segmented control": 1, "Glass sheet, plates and rows": 1,
  "Settings rows in a narrow panel": 0, "Latest interview chip": 0, Tiles: 1, "Fields, checks and tags": 6,
  "Text leaving the PC, speech model memory": 0, "Notice, toast and alert": 0, "Banners and badges": 0,
  Menu: 0, "Recovery key reminder": 0, "Encryption status": 0, "Recovery key page": 0,
  "Preparing sheet and locked screen": 0, "Copy interview sheet": 0, "Panel menu longer than its room": 0,
  "Drop target": 0, "Sheet heading": 0, "Voice notes sheet": 0, "Progress ring": 0, "Voice ribbon": 0,
  Player: 2, "Transcript, speaker code and passage bubble": 3, Empty: 0, "Tip and help": 0,
  "Check quotes": 0, "Second listen": 2, "Listening choice": 1, "My words": 0, "Word match aside": 0,
  "Theme table": 1, "Theme table saving and defense proof pack": 0, "Study cues": 0, "Screen guide": 0,
  "Screen guide tip": 0, "Ask AI": 0, "Ask AI status": 0, Icons: 0,
};

// Probes the clickable area: these controls extend it past their box, and pins are rotated.
function shortTargets(column: Locator) {
  // A pressed sample is scaled down only after the pointer has already landed.
  return column.locator(":is(.seg-btn, input[type=checkbox], .pin, .who):not(.is-pressed)").evaluateAll(controls => {
    const short: string[] = [];
    for (const control of controls) {
      // A checkbox's label takes its click too.
      const target = control.closest("label") ?? control;
      // DESIGN.md: 32px in the panel; pins, speaker codes and passage ticks belong to Review, at 28px.
      const reach = (target.matches(".pin, .who, .ask-pick") ? 28 : 32) / 2 - 0.5;
      target.scrollIntoView({ block: "center" });
      const box = target.getBoundingClientRect();
      const { a, b } = new DOMMatrix(getComputedStyle(target).transform);
      const missed = [0, 1, 2, 3].some(side => {
        const turn = Math.atan2(b, a) + side * Math.PI / 2;
        return !target.contains(document.elementFromPoint(
          box.x + box.width / 2 + reach * Math.cos(turn), box.y + box.height / 2 + reach * Math.sin(turn)));
      });
      if (missed) short.push(`${control.closest(".group")!.querySelector("h2")!.textContent}: ${control.outerHTML.slice(0, 80)}`);
    }
    return short;
  });
}

test("DESIGN.md component gallery renders both themes, interaction states and separate glass layers", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const page = await desktopPage(t);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${server.resolvedUrls!.local[0]}components.html`);
  await assertGlassLayers(page, "Components");

  for (const theme of ["light", "dark"]) {
    const column = page.locator(`.column[data-theme="${theme}"]`);
    assert.equal(await column.count(), 1, `Render one ${theme} column`);
    const result = await column.evaluate(root => {
      const probe = document.createElement("span");
      probe.style.color = "var(--selected)";
      root.append(probe);
      const selected = getComputedStyle(probe).color;
      probe.remove();
      const problems: string[] = [];
      // Frozen press styles declare interactive samples, including controls added after this inventory.
      for (const sheet of document.styleSheets) {
        for (const rule of sheet.cssRules) {
          if (!(rule instanceof CSSStyleRule)) continue;
          for (const selector of rule.selectorText.split(", ")) {
            if (!selector.endsWith(".is-pressed") || selector === ".btn-icon.is-pressed") continue;
            if (!root.querySelector(selector)) problems.push(`Add a state row for ${selector}`);
          }
        }
      }
      const inventory: Record<string, number> = {};
      for (const group of root.querySelectorAll(".group")) {
        const title = group.querySelector(":scope > h2")!.textContent!;
        const samples = group.querySelectorAll(":scope > :not(h2)");
        if (![...samples].some(sample => sample.getBoundingClientRect().height > 0)) problems.push(`${title}: empty group`);
        const rows = group.querySelectorAll(".states:has(.state :is(.is-hover, .is-pressed, .is-focus, :disabled))");
        inventory[title] = rows.length;
        for (const row of rows) {
          const states = [...row.querySelectorAll(":scope > .state")];
          const labels = states.map(state => state.querySelector("small")?.textContent?.split(" ").at(-1));
          if (labels.join() !== "rest,hover,pressed,focus,disabled") problems.push(`${title}: restore all five states: ${labels}`);
          const selectors = [":not(.is-hover,.is-pressed,.is-focus,:disabled)", ".is-hover", ".is-pressed", ".is-focus", ":disabled"];
          // Quiet stays selected while Fast demonstrates the segmented control states.
          for (const [index, selector] of selectors.entries()) {
            const controls = states[index]?.querySelectorAll(":is(button,input,select,textarea):not(.seg-active)");
            if (!controls?.length || [...controls].some(control => !control.matches(selector))) {
              problems.push(`${title}: missing ${selector} control`);
            }
          }
          for (const control of row.querySelectorAll<HTMLElement>(".is-focus")) {
            const style = getComputedStyle(control);
            if (style.outline !== `2px solid ${selected}` || style.outlineOffset !== "2px") {
              problems.push(`${title}: use 2px solid --selected with 2px offset, got ${style.outline} at ${style.outlineOffset}`);
            }
            // These draw smaller than they can be clicked, so hit testing measures them instead.
            if (control.matches(".seg-btn, input[type=checkbox], .pin, .who")) continue;
            const min = control.matches(".play, .rev-pair button, .sl-opt, .tt-handle") ? 28 : 32;
            if (Math.min(control.offsetWidth, control.offsetHeight) < min) {
              problems.push(`${title}: enlarge ${control.className} from ${control.offsetWidth}×${control.offsetHeight} to at least ${min}px`);
            }
          }
        }
      }
      return { inventory, problems, scheme: getComputedStyle(root).colorScheme, selected };
    });
    // DESIGN.md: the Record button is a lens in a glass ring, drawn without a second glass piece.
    const ring = await column.locator("button.record").first().evaluate(button => ({
      rim: getComputedStyle(button, "::before").backgroundImage.startsWith("linear-gradient"),
      glow: getComputedStyle(button, "::after").boxShadow !== "none",
      edge: getComputedStyle(button).boxShadow !== "none",
      surface: getComputedStyle(button).backgroundColor,
    }));
    assert.deepEqual(ring, { rim: true, glow: true, edge: true, surface: "rgba(0, 0, 0, 0)" }, `${theme}: keep the Record ring`);
    assert.deepEqual(await shortTargets(column), [], `${theme}: enlarge these hit areas`);
    assert.equal(result.scheme, theme);
    assert.deepEqual(result.inventory, groups, `${theme}: restore missing demos or register new groups and state rows`);
    assert.deepEqual(result.problems, [], theme);
    t.diagnostic(`${theme}: ${Object.keys(result.inventory).length} groups, ${Object.values(result.inventory).reduce((a, b) => a + b)} state rows, focus ${result.selected}`);
  }
  await page.focus("#reduced");
  await page.keyboard.press("Tab");
  const focus = await page.evaluate(() => {
    const control = document.querySelector(".column :focus-visible")!;
    const style = getComputedStyle(control);
    const sample = getComputedStyle(document.querySelector(".column .is-focus")!);
    return [style.outline, style.outlineOffset, sample.outline, sample.outlineOffset];
  });
  assert.deepEqual(focus.slice(0, 2), focus.slice(2), "Keyboard focus must match the focus sample");
  const durations = () => page.locator(".column").evaluateAll(columns => columns.map(column =>
    getComputedStyle(column.querySelector(".states .btn")!).transitionDuration));
  for (const duration of await durations()) assert.ok(parseFloat(duration) > 0, duration);
  await page.check("#reduced");
  for (const duration of await durations()) assert.ok(duration.split(",").every(time => parseFloat(time) === 0), `Reduce motion: ${duration}`);

  await assertWarningBanners(page, "Components");
  await page.selectOption("#wall", "worst");
  await page.check("#clearest");
  for (const theme of ["light", "dark"] as const) {
    assert.deepEqual(await lowContrast(page, theme, `.column[data-theme="${theme}"]`), [], `${theme}: icons need 3:1 and words 4.5:1 on their backing`);
  }
  assert.deepEqual(errors, []);
});
