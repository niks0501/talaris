// DESIGN.md is the only source of design truth. Expected values here are read from it, so
// a stylesheet that drifts fails, and so does a design change that no stylesheet follows.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import postcss, { type Root, type AtRule } from "postcss";
import { icon, iconNames } from "../src/icons.ts";
import { lensShape } from "../src/glass.ts";
import { componentStyles } from "./stylesheet.ts";

type Tree = { [key: string]: string | Tree };

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const tokensCss = read("../src/tokens.css");
const rules = (path: string) => read(path).replace(/\/\*[\s\S]*?\*\//g, "");
const componentsCss = componentStyles().replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
const siteCss = rules("../../site/src/styles/site.css");

// The front matter is nested maps of scalars, so indentation is all there is to parse.
function frontMatter(markdown: string): Tree {
  const root: Tree = {};
  const open: { indent: number; map: Tree }[] = [{ indent: -1, map: root }];
  for (const line of markdown.split("\n---\n")[0].split("\n").slice(1)) {
    const match = /^( *)([\w-]+):(?: +(.*))?$/.exec(line);
    if (!match) continue;
    const [, spaces, key, raw] = match;
    while (open[open.length - 1].indent >= spaces.length) open.pop();
    const map = open[open.length - 1].map;
    if (raw === undefined) {
      const child: Tree = {};
      map[key] = child;
      open.push({ indent: spaces.length, map: child });
    } else {
      map[key] = raw.replace(/^(["'])(.*)\1$/, "$2");
    }
  }
  return root;
}

function section(value: string | Tree): Tree {
  if (!value || typeof value === "string") throw new Error("Expected a DESIGN.md section");
  return value;
}

function scalar(value: string | Tree): string {
  if (typeof value !== "string") throw new Error("Expected a DESIGN.md token value");
  return value;
}

function entries<T>(value: string | Tree, parse: (item: string | Tree) => T): Record<string, T> {
  return Object.fromEntries(Object.entries(section(value)).map(([key, item]) => [key, parse(item)]));
}

const values = (value: string | Tree) => entries(value, scalar);
const data = frontMatter(read("../../../DESIGN.md"));
const palette = section(data.colors);
const site = section(data.website);
const design = {
  colors: { light: values(palette.light), dark: values(palette.dark), brand: values(palette.brand) },
  components: entries(data.components, values),
  glass: values(data.glass),
  motion: entries(data.motion, values),
  panel: values(data.panel),
  rounded: values(data.rounded),
  spacing: values(data.spacing),
  typography: entries(data.typography, values),
  website: {
    "display-face": scalar(site["display-face"]), "scene-tone": scalar(site["scene-tone"]),
    type: values(site.type), wash: values(site.wash),
  },
};

const rootBlock = /:root \{([\s\S]*?)\n\}/.exec(tokensCss)![1];
const tokens = new Map(
  [...rootBlock.matchAll(/^ {2}--([\w-]+):\s*(.*);$/gm)].map((m) => [m[1], m[2]]),
);
const token = (name: string) => tokens.get(name) ?? assert.fail(`tokens.css has no --${name}`);

type Rgba = [number, number, number, number];
type Theme = "light" | "dark";

function rgba(colour: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(colour);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [n >> 16, (n >> 8) & 255, n & 255, 1];
  }
  const [r, g, b, a = 1] = colour.match(/[\d.]+/g)!.map(Number);
  return [r, g, b, a];
}

const over = (top: Rgba, under: Rgba): Rgba => [
  ...([0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])) as [number, number, number]),
  1,
];

function contrast(one: Rgba, two: Rgba): number {
  const luminance = ([r, g, b]: Rgba) => {
    const linear = [r, g, b].map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const [low, high] = [luminance(one), luminance(two)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

test("every colour token is the colour DESIGN.md gives that theme", () => {
  const colors = design.colors;
  const expected = new Map<string, string>();
  for (const [name, light] of Object.entries(colors.light)) {
    expected.set(name, `light-dark(${light}, ${colors.dark[name]})`);
  }
  // The wing is the logo's own orange.
  expected.set("wing", `light-dark(${colors.brand.orange}, ${colors.brand["orange-dark"]})`);

  const actual = [...tokens].filter(
    ([name, value]) => value.startsWith("light-dark(") && !/^glass-(sheet|clearest|notice|thick)$/.test(name),
  );
  const lower = (map: Iterable<[string, string]>) =>
    Object.fromEntries([...map].map(([k, v]) => [k, v.toLowerCase()]).sort());
  assert.deepEqual(lower(actual), lower(expected));
});

test("native glass optics and panel placement match DESIGN.md", () => {
  function check(file: string, expected: Record<string, string>) {
    const source = read(`../src-tauri/src/${file}`);
    const constants = new Map(
      [...source.matchAll(/^(?:pub )?const (\w+): f(?:32|64) = (\d+(?:\.\d+)?);/gm)].map((m) => [m[1], Number(m[2])]),
    );
    for (const [name, value] of Object.entries(expected)) {
      const actual = constants.get(name);
      assert.notEqual(actual, undefined, `${file}: missing numeric constant ${name}`);
      const unit = name === "SATURATION" ? "" : "px";
      assert.equal(`${actual}${unit}`, value, `${file}: set ${name} to DESIGN.md's ${value}`);
    }
  }

  check("desktop_glass.rs", {
    BEND_PX: design.glass.bend,
    RIM_PX: design.glass.rim,
    BLUR_SHEET_PX: design.glass["blur-sheet"],
    BLUR_CONTROL_PX: design.glass["blur-control"],
    SATURATION: design.glass.saturation,
  });
  check("panel_place.rs", {
    WIDTH: design.components["glass-sheet"].width,
    RIGHT_GAP: design.panel["right-gap"],
  });
});

test("the glass tokens are the glass colour at DESIGN.md's tints", () => {
  const glass = design.glass;
  const tinted = (theme: Theme, alpha: string) => {
    const [r, g, b] = rgba(design.colors[theme].glass);
    return [r, g, b, Number(alpha)];
  };
  const tints = {
    "glass-sheet": [glass["tint-light"], glass["tint-dark"]],
    "glass-clearest": [glass["tint-light-clearest"], glass["tint-dark-clearest"]],
    "glass-notice": [glass["tint-notice"], glass["tint-notice"]],
    "glass-thick": [glass["tint-thick-light"], glass["tint-thick-dark"]],
  };
  for (const [name, [light, dark]] of Object.entries(tints)) {
    const written = token(name).match(/rgb\([^)]*\)/g)!.map((value) => rgba(value));
    assert.deepEqual(written, [tinted("light", light), tinted("dark", dark)], `--${name}`);
  }
});

test("sizes, type, blur and motion tokens are the ones DESIGN.md states", () => {
  for (const [name, value] of Object.entries(design.rounded)) assert.equal(token(`radius-${name}`), value, name);
  for (const [name, value] of Object.entries(design.spacing)) assert.equal(token(`space-${name}`), value, name);
  for (const [name, type] of Object.entries(design.typography)) {
    assert.equal(token(`type-${name}`), `${type.fontWeight} ${type.fontSize}/${type.lineHeight} var(--font)`, name);
    assert.equal(token("font").replaceAll('"', ""), type.fontFamily, name);
  }
  for (const name of ["blur-sheet", "blur-control", "blur-frost", "saturation"]) {
    assert.equal(token(name), design.glass[name], name);
  }
  for (const [name, motion] of Object.entries(design.motion)) {
    assert.equal(token(name), motion.duration, name);
    assert.equal(token(`ease-${name}`), motion.timingFunction, name);
  }
});

test("a sheet bends by DESIGN.md's rim, and over text by half the rim width", () => {
  const sheet = { width: 372, height: 600, radius: 32, blur: 9 };
  const rim = parseFloat(design.glass.rim);
  assert.deepEqual(lensShape({ ...sheet, overText: false }), { rim, bend: parseFloat(design.glass.bend) });
  assert.deepEqual(lensShape({ ...sheet, overText: true }), { rim, bend: rim / 2 });
});

// A value typed into a stylesheet, where DESIGN.md gives a token.
function literals(css: string): string[] {
  const declarations = [...css.matchAll(/(?<=[{;]\s*)([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)];
  return declarations
    .filter(([, property, value]) => {
      if (/#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|oklch|oklab)\(|(?<![\w-])(white|black)(?![\w-])/i.test(value)) return true;
      if (/blur\(\s*[\d.]/.test(value)) return true;
      if (property === "box-shadow") return !/^(none|var\(--shadow-[\w-]+\))$/.test(value.trim());
      if (property === "font" || property === "font-size") return !/^(inherit|var\(--type-[\w-]+\))$/.test(value.trim());
      return false;
    })
    .map(([, property, value]) => `${property}: ${value.trim()}`);
}

test("components.css takes every colour, shadow, blur and type size from the tokens", () => {
  assert.ok(componentsCss.length > 10_000, "the stylesheet was read");
  assert.deepEqual(literals(componentsCss), []);
});

// DESIGN.md, Website: the site adds nothing to the app's colours, shadows, blurs or type.
test("the website's stylesheet takes every colour, shadow, blur and type size from the tokens", () => {
  assert.ok(siteCss.length > 5_000, "the stylesheet was read");
  assert.deepEqual(literals(siteCss), []);
});

// DESIGN.md, website: front matter.
test("the website's type, light and lens tokens are the ones DESIGN.md states", () => {
  const website = design.website;
  assert.equal(token("display-face"), website["display-face"]);
  for (const [name, type] of Object.entries(website.type)) assert.equal(token(`type-${name}`), `${type} var(--display-face)`, name);
  for (const [name, share] of Object.entries(website.wash)) assert.equal(token(`wash-${name}`), share, name);
  assert.equal(token("scene-tone"), website["scene-tone"]);
  assert.equal(token("lens-tint"), design.glass["lens-tint"]);
  assert.equal(token("blur-lens"), design.glass["blur-lens"]);
});

// DESIGN.md, Website: words stay readable on the page, on its light and on the listening glass.
test("website text keeps 4.5 to 1 on the page, its light and its thick glass", () => {
  const failures: string[] = [];
  for (const theme of ["light", "dark"] as const) {
    const colour = (name: string) => rgba(design.colors[theme][name === "wing" ? "canvas" : name]);
    const canvas = colour("canvas");
    const wing = rgba(design.colors.brand[theme === "light" ? "orange" : "orange-dark"]);
    const lit = (source: Rgba, share: string) => over([source[0], source[1], source[2], parseFloat(share) / 100], canvas);
    const [r, g, b] = colour("glass");
    const surfaces: [string, Rgba][] = [
      ["canvas", canvas],
      ["wash of wing", lit(wing, design.website.wash.wing)],
      ["wash of speaker-1", lit(colour("speaker-1"), design.website.wash["speaker-1"])],
      ["wash of speaker-2", lit(colour("speaker-2"), design.website.wash["speaker-2"])],
      // Behind the listening glass lie the bars, in a speaker colour.
      ["listening glass", over([r, g, b, Number(design.glass[`tint-thick-${theme}`])], colour("speaker-1"))],
      ...["record", "speaker-1", "speaker-2"].map(
        (name): [string, Rgba] => [`scene tone of ${name}`, lit(colour(name), design.website["scene-tone"])],
      ),
    ];
    for (const [surface, ground] of surfaces) {
      for (const text of ["text", "text-secondary"]) {
        const ratio = contrast(colour(text), ground);
        if (ratio < 4.5) failures.push(`${theme} ${text} on ${surface}: ${ratio.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("DESIGN.md text keeps 4.5:1 and icons 3:1 on their backings over the worst background", () => {
  const failures: string[] = [];
  for (const theme of ["light", "dark"] as const) {
    const colour = (name: string) => rgba(design.colors[theme][name]);
    const tint = (alpha: string): Rgba => {
      const [r, g, b] = colour("glass");
      return [r, g, b, Number(alpha)];
    };
    // Black behind light glass and white behind dark glass take the most from its text.
    const behind = rgba(theme === "light" ? "#000000" : "#FFFFFF");
    const clearest = over(tint(design.glass[`tint-${theme}-clearest`]), behind);
    const surfaces: [string, Rgba, string[]][] = [
      ["glass", clearest, ["text"]],
      ["plate on glass", over(colour("plate"), clearest), ["text", "text-secondary"]],
      ["control on a glass plate", over(colour("plate"), over(colour("plate"), clearest)), ["text", "text-secondary"]],
      ["control on a solid plate", over(colour("fill"), over(colour("fill"), colour("canvas"))), ["text", "text-secondary"]],
      ["notice glass", over(tint(design.glass["tint-notice"]), behind), ["text", "text-secondary"]],
      [
        "thick glass",
        over(tint(design.glass[`tint-thick-${theme}`]), behind),
        ["text", "text-secondary", "danger"],
      ],
      ["solid page", colour("canvas"), ["text", "text-secondary", "selected", "danger"]],
      ["speaker code at rest", colour("canvas"), ["text-secondary", "speaker-1", "speaker-2"]],
      ["speaker code under the pointer", colour("glass"), ["text-secondary", "speaker-1", "speaker-2"]],
      ["primary button", colour("action"), ["on-action"]],
      ["selected fill", colour("selected"), ["on-selected"]],
      ["highlighted quote", colour("highlight"), ["text"]],
    ];
    // Bare glass needs the foreground role; status colours need a stronger backing.
    const status = ["ok", "warn", "selected", "danger"];
    const icons: [string, Rgba, string[]][] = [
      ["glass", clearest, ["text"]],
      ["plate on glass", over(colour("plate"), clearest), status],
      ["notice glass", over(tint(design.glass["tint-notice"]), behind), [...status, "record"]],
      ["thick glass", over(tint(design.glass[`tint-thick-${theme}`]), behind), [...status, "record"]],
      ["canvas", colour("canvas"), [...status, "record"]],
    ];
    for (const [surface, ground, roles] of icons) {
      for (const role of roles) {
        const ratio = contrast(colour(role), ground);
        if (ratio < 3) failures.push(`${theme} ${role} icon on ${surface}: ${ratio.toFixed(2)}`);
      }
    }
    for (const [surface, ground, texts] of surfaces) {
      for (const text of texts) {
        const ratio = contrast(colour(text), ground);
        if (ratio < 4.5) failures.push(`${theme} ${text} on ${surface}: ${ratio.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

const desktop = postcss.parse(componentsCss);
const website = postcss.parse(siteCss);

// Compare base rules, not the overrides for compact controls, media queries or states.
function base(css: Root | AtRule, selector: string): Record<string, string> {
  const values: Record<string, string> = {};
  if (!css.nodes) throw new Error(`Missing CSS block for ${selector}`);
  for (const rule of css.nodes) {
    if (rule.type !== "rule" || !rule.selectors.includes(selector)) continue;
    rule.walkDecls(({ prop, value }) => { values[prop] = value; });
  }
  return values;
}

test("DESIGN.md component geometry, type and colour references resolve to the desktop styles", () => {
  const c = design.components;
  const style = (selector: string) => base(desktop, selector);
  const variable = (ref: string) => {
    const [, family, name] = /^\{(colors\.(?:light|dark)|rounded|typography)\.([\w-]+)\}$/.exec(ref) ?? [];
    assert.ok(name, `Invalid component reference: ${ref}`);
    const key = (family === "rounded" ? "radius-" : family === "typography" ? "type-" : "") + name;
    token(key);
    return `var(--${key})`;
  };
  for (const [name, selector] of Object.entries({
    button: ".btn", "button-primary": ".btn-primary", "button-primary-dark": ".btn-primary",
    "record-button": ".record", "glass-sheet": ".sheet", dock: ".tabs", "dock-selected": ".tab",
    "recording-island": ".island", plate: ".plate", tile: ".tile", player: ".player",
    "checkbox-checked": 'input[type="checkbox"]',
  })) {
    const spec = c[name];
    const css = { ...(name === "dock" ? style(".glass") : {}), ...(selector === ".btn-primary" ? style(".btn") : {}), ...style(selector) };
    assert.equal(css["border-radius"], variable(spec.rounded), name);
    if (spec.height) assert.equal(css[name === "recording-island" ? "min-height" : "height"], spec.height, name);
    if (spec.size) for (const axis of ["width", "height"]) assert.equal(css[axis], spec.size, `${name} ${axis}`);
    if (spec.padding) {
      const padding = name === "glass-sheet" ? style(".sheet-inner").padding : css.padding;
      assert.equal(padding.replace(/var\(--(space-\w+)\)/g, (_, key) => token(key)), spec.padding, name);
    }
  }
  for (const button of [c["button-primary"], c["button-primary-dark"]]) {
    assert.equal(style(".btn-primary").background, variable(button.backgroundColor));
    assert.equal(style(".btn-primary").color, variable(button.textColor));
    assert.equal(style(".btn").font, variable(button.typography));
  }
  assert.equal(style("body").color, variable(c.button.textColor));
  assert.equal(style("body").font, variable(c["glass-sheet"].typography));
  assert.equal(style(".btn").font, variable(c.button.typography));
  assert.equal(style(".tab").font, variable(c.dock.typography));
  assert.equal(style('.tab[aria-selected="true"]').color, variable(c["dock-selected"].textColor));
  assert.equal(style(".island .timer").font, variable(c["recording-island"].typography));
  assert.ok(style(".record > i").background.endsWith(variable(c["record-button"].backgroundColor)));
  assert.ok(style("mark").background.includes(variable(c["quote-highlight"].backgroundColor)));
  assert.equal(style(".rev-side").width, c["glass-sheet"].width);
  const check = c["checkbox-checked"];
  assert.equal(style('input[type="checkbox"]:checked').background, variable(check.backgroundColor));
  assert.equal(style('input[type="checkbox"]:checked::after').background, variable(check.textColor));
});

test("DESIGN.md assets use system fonts and reference rather than copy the master wings", () => {
  const wing = /<polygon points="([^"]+)"/.exec(read("../../../assets/brand/talaris-logo.svg"))![1];
  const roots = ["../src", "../public", "../../site/src", "../../site/public", "../../../assets"];
  for (const root of roots) {
    const cwd = new URL(`${root}/`, import.meta.url);
    for (const file of globSync("**/*", { cwd })) {
      assert.doesNotMatch(file, /\.(?:woff2?|tt[fc]|otf|eot)$/i, `Use the system face instead of shipping ${file}`);
      if (/\.(?:css|html|astro|tsx?|jsx?|svg)$/i.test(file)) {
        const source = read(`${root}/${file}`);
        if (!file.endsWith(".svg")) assert.ok(!source.includes(wing), `${file}: import the master logo instead of copying its wings`);
        assert.doesNotMatch(source, /San Francisco|SF Pro|-apple-system|BlinkMacSystemFont|@font-face/i, `${file}: use --font`);
      }
    }
  }
});

test("DESIGN.md type scale reserves 11px for dock tabs and the timer face for clocks", () => {
  for (const [name, value] of tokens) {
    if (!name.startsWith("type-")) continue;
    assert.match(value, /^(400|600|700) /, name);
    const size = /^(?:\d+) (?:clamp\()?(\d+(?:\.\d+)?)px/.exec(value);
    assert.ok(size && (name === "type-tab" ? Number(size[1]) === 11 : Number(size[1]) > 11), name);
  }
  assert.ok(parseFloat(design.typography.answer.fontSize) > parseFloat(design.typography.question.fontSize));
  for (const css of [desktop, website]) {
    css.walkRules((rule) => {
      rule.walkDecls(({ prop, value }) => {
        if (prop === "font-weight") assert.match(value, /^(400|600|700)$/, rule.selector);
        if (value.includes("--type-tab")) assert.equal(rule.selector, ".tab");
        if (value.includes("--type-timer")) assert.equal(rule.selector, css === desktop ? ".island .timer" : ".timer");
      });
    });
    const selectors = css === desktop
      ? [".mono", ".island .timer", ".player time", ".rev-who time", ".rev-lib-state", ".rev-queue .rev-cap-btn"]
      : [".num", ".timer"];
    for (const selector of selectors) assert.equal(base(css, selector)["font-variant-numeric"], "tabular-nums", selector);
  }
});

test("DESIGN.md motion keeps blur and backdrop distortion out of transitions and keyframes", () => {
  for (const css of [desktop, website]) {
    css.walkDecls(({ prop, value, parent }) => {
      if (/^transition(-property)?$/.test(prop)) {
        for (const part of postcss.list.comma(value)) {
          assert.match(part, /^(?:none|transform|opacity|width|height|background|filter)(?:\s|$)/, `Name the moving property: ${part}`);
        }
      }
      // Buttons transition brightness, so a blur on their filter would move too.
      if (prop === "filter") assert.doesNotMatch(value, /blur\s*\(/i);
      if (parent?.parent?.type === "atrule" && parent.parent.name.endsWith("keyframes")) {
        assert.doesNotMatch(prop, /backdrop-filter|^--(?:blur|bend)/);
      }
    });
  }
});

test("DESIGN.md wing orange is a wash, not text or a solid text backing", () => {
  for (const css of [desktop, website]) {
    css.walkDecls(({ prop, value }) => {
      if (!value.includes("var(--wing)")) return;
      assert.ok(prop.startsWith("--") || (prop === "background" && value.includes("color-mix(")), `${prop}: ${value}: use --selected instead`);
    });
  }
});

test("DESIGN.md Lucide icons use the 24-unit grid and round strokes at 18px on desktop and web", () => {
  for (const name of iconNames) assert.match(icon(name), /<svg [^>]*viewBox="0 0 24 24"/, name);
  for (const css of [desktop, website]) {
    const style = base(css, ".icon");
    assert.equal(style.width, "18px");
    assert.equal(style.height, "18px");
    assert.equal(style["stroke-width"], "1.8");
    assert.equal(style["stroke-linecap"], "round");
    assert.equal(style["stroke-linejoin"], "round");
  }
});

test("DESIGN.md logo masters keep their colours, geometry and unmodified presentation", () => {
  const light = read("../../../assets/brand/talaris-logo.svg");
  const dark = read("../../../assets/brand/talaris-logo-dark.svg");
  const geometry = (svg: string) => svg.replace(/#[0-9A-F]{6}|<title[^>]*>[^<]*/gi, "");
  assert.equal(geometry(light), geometry(dark));
  for (const [svg, colours] of [[light, ["#DA7A0C", "#1D2939"]], [dark, ["#F08A1A", "#F1F5F9"]]] as const) {
    assert.deepEqual([...svg.matchAll(/fill="([^"]+)"/g)].map(m => m[1]), colours);
    assert.doesNotMatch(svg, /<animate|<style|\b(?:stroke|filter|transform|style)=/i);
  }
  for (const css of [desktop, website]) {
    css.walkRules(/logo|\.brand\b|\.mk\b/, rule => {
      rule.walkDecls(decl => {
        assert.doesNotMatch(decl.prop, /transform|rotate|scale|translate|animation|filter|stroke|outline|mask|fill/, rule.selector);
      });
    });
  }
  assert.equal(base(desktop, ".welcome-logo").width, "112px");
  assert.equal(base(desktop, ".rev-logo").width, "26px");
});

test("DESIGN.md backs selected tabs and destructive buttons with canvas, not clear glass", () => {
  for (const selector of ['.tab[aria-selected="true"]', '.btn-danger', '.btn-danger-ghost']) {
    assert.equal(base(desktop, selector).background, "var(--canvas)", selector);
  }
  assert.equal(base(desktop, ".glass:not(.thick) :is(.btn-danger, .btn-danger-ghost)").color, "var(--text)");
  assert.equal(base(desktop, ".glass")["--control"], "var(--plate)");
  assert.equal(base(desktop, ".plate")["--control"], "var(--fill)");
});

test("DESIGN.md press and listening states survive reduced motion without waiting", () => {
  assert.equal(base(desktop, ".btn.is-pressed").transform, "scale(0.95)");
  assert.equal(base(desktop, ".is-listening .rev-turn:not(.is-now)").opacity, "0.3");
  const media = postcss.parse(tokensCss).nodes.find(node => node.type === "atrule" && node.params === "(prefers-reduced-motion: reduce)");
  assert.ok(media?.type === "atrule");
  const reduced = base(media, ":root");
  for (const name of Object.keys(design.motion)) assert.equal(reduced[`--${name}`], "0s", name);
});
