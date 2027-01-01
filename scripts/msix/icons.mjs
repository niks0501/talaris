// The icons Windows draws at taskbar sizes, from the geometry of assets/brand/talaris-logo.svg
// and the colours of DESIGN.md. Run it to rewrite the program's icon.ico.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

export const TARGET_SIZES = [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256];
export const ICO_SIZES = [16, 20, 24, 32, 48, 64, 256];

export const LIGHT = { t: "#1D2939", wings: "#DA7A0A" };
export const DARK = { t: "#F4F3EF", wings: "#F08C1C" };
const PAPER = "#F4F3EF";
const PAPER_EDGE = "#D4D0C6";

// WHY: Windows takes the unqualified target size where it does not say which theme it draws on,
// so that one keeps the paper tile, which reads on both.
const VARIANTS = [
  ["", (size) => tileIcon(size)],
  ["_altform-unplated", (size) => markIcon(size, DARK)],
  ["_altform-lightunplated", (size) => markIcon(size, LIGHT)],
];

export const iconName = (size, form) => `Square44x44Logo.targetsize-${size}${form}.png`;

const polygon = (color, points) => ({
  color,
  box: [0, 1].flatMap((axis) => [Math.min(...points.map((p) => p[axis])), Math.max(...points.map((p) => p[axis]))]),
  inside(x, y) {
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [ax, ay] = points[i];
      const [bx, by] = points[j];
      if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
    }
    return inside;
  },
});

const rect = (color, left, top, right, bottom) =>
  polygon(color, [[left, top], [right, top], [right, bottom], [left, bottom]]);

const rounded = (color, size, inset, radius) => ({
  color,
  box: [inset, size - inset, inset, size - inset],
  inside(x, y) {
    if (x < inset || y < inset || x > size - inset || y > size - inset) return false;
    const dx = Math.max(inset + radius - x, 0, x - (size - inset - radius));
    const dy = Math.max(inset + radius - y, 0, y - (size - inset - radius));
    return dx * dx + dy * dy <= radius * radius;
  },
});

const mirrored = (color, centre, points) =>
  [-1, 1].map((side) => polygon(color, points.map(([d, y]) => [centre + side * d, y])));

// WHY: Slanted strokes this short blur into one another, so they are laid out as whole pixels.
const steps = (color, centre, inner, top, length) =>
  Array.from({ length }, (_, i) => {
    const y = top - Math.round((i * 2) / 3);
    return mirrored(color, centre, [[inner + i, y], [inner + i + 1, y], [inner + i + 1, y + 2], [inner + i, y + 2]]);
  }).flat();

/** The winged T with its upright edges on whole pixels. `half` is half its width. */
function fullMark(size, half, colors) {
  const centre = size / 2;
  const scale = (2 * half) / 1424;
  const top = Math.round((size - 1026 * scale) / 2);
  const y = (unit) => top + Math.round((unit - 511) * scale);
  // WHY: Every icon size is even, so an even stem sits on whole pixels and the wings mirror.
  const stem = Math.max(1, Math.round((85 * scale) / 2));
  const gap = Math.max(1, Math.round(45 * scale));
  const stroke = Math.max(1, Math.round(85 * scale));
  const near = stem + gap;
  const inner = Math.max(218 * scale, near + stroke + 1);
  const bar = Math.round(332 * scale);
  const barBottom = y(647) + stroke;
  const sideTop = Math.max(y(850), barBottom + 1);
  const wings = [
    [[712, 511], [218, 848], [218, 950], [662, 650]],
    [[624, 740], [218, 996], [218, 1095], [578, 870]],
    [[508, 976], [218, 1139], [218, 1235], [465, 1096]],
  ];
  return [
    rect(colors.t, centre - bar, y(647), centre + bar, barBottom),
    rect(colors.t, centre - stem, y(647), centre + stem, y(1537)),
    ...mirrored(colors.t, centre, [[near, sideTop], [near + stroke, sideTop], [near + stroke, y(1395)], [near, y(1395)]]),
    ...(half < 12 ? [1, 0.86, 0.6].flatMap((part, i) =>
      steps(colors.wings, centre, 4, top + 5 + i * 3, Math.round((half - 4) * part))) : wings.flatMap((points) => mirrored(colors.wings, centre, points.map(([d, unit]) => [
      inner + ((d - 218) * (half - inner)) / (712 - 218),
      top + (unit - 511) * scale,
    ])))),
  ];
}

/** The tray icon's fewer strokes, for a mark under 20 px wide. */
function smallMark(size, half, colors) {
  const centre = size / 2;
  const height = Math.round(half * 1.5);
  const top = Math.round((size - height) / 2);
  return [
    rect(colors.t, centre - 3, top, centre + 3, top + 1),
    rect(colors.t, centre - 1, top, centre + 1, top + height),
    ...mirrored(colors.t, centre, [[2, top + 2], [3, top + 2], [3, top + height - 1], [2, top + height - 1]]),
    ...[0.3, 0.65].flatMap((part) => steps(colors.wings, centre, 4, top + Math.round(height * part), half - 4)),
  ];
}

const mark = (size, half, colors) => (half < 10 ? smallMark : fullMark)(size, half, colors);

/** RGBA pixels, each the average of 8 by 8 samples of the topmost shape. */
function draw(size, shapes) {
  const samples = 8;
  const pixels = Buffer.alloc(size * size * 4);
  const front = shapes.map((s) => ({ ...s, rgb: [1, 3, 5].map((at) => parseInt(s.color.slice(at, at + 2), 16)) })).reverse();
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      // WHY: Asking only the shapes that reach this pixel keeps 256 px from taking half a minute.
      const near = front.filter(({ box: [left, right, up, down] }) => left < px + 1 && right > px && up < py + 1 && down > py);
      if (!near.length) continue;
      const sum = [0, 0, 0];
      let covered = 0;
      for (let i = 0; i < samples * samples; i++) {
        const x = px + ((i % samples) + 0.5) / samples;
        const y = py + (Math.floor(i / samples) + 0.5) / samples;
        const hit = near.find((s) => s.inside(x, y));
        if (!hit) continue;
        covered++;
        hit.rgb.forEach((value, c) => (sum[c] += value));
      }
      if (!covered) continue;
      const at = (py * size + px) * 4;
      sum.forEach((value, c) => (pixels[at + c] = Math.round(value / covered)));
      pixels[at + 3] = Math.round((covered * 255) / (samples * samples));
    }
  }
  return pixels;
}

// WHY: One clear pixel at the least below 30 px, and from there about the width of the stem.
export const markIcon = (size, colors) =>
  draw(size, mark(size, size / 2 - (size < 30 ? 1 : Math.max(2, Math.round(size * 0.03))), colors));

export function tileIcon(size) {
  // WHY: A radius under 4 px leaves the 16 px corner pixels partly painted.
  const radius = Math.max(4, Math.round(size * 0.2));
  const edge = Math.max(1, Math.round(size * 0.02));
  return draw(size, [
    rounded(PAPER_EDGE, size, 0, radius),
    rounded(PAPER, size, edge, radius - edge),
    ...mark(size, Math.floor(size * 0.4), LIGHT),
  ]);
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

export function png(size, pixels) {
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 6, 0, 0, 0]);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) pixels.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export function ico() {
  const frames = ICO_SIZES.map((size) => png(size, tileIcon(size)));
  const head = Buffer.alloc(6 + frames.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(frames.length, 4);
  let offset = head.length;
  frames.forEach((frame, i) => {
    const at = 6 + i * 16;
    head[at] = head[at + 1] = ICO_SIZES[i] % 256;
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(frame.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += frame.length;
  });
  return Buffer.concat([head, ...frames]);
}

export function writeTargetSizes(assets) {
  mkdirSync(assets, { recursive: true });
  for (const size of TARGET_SIZES) {
    for (const [form, render] of VARIANTS) writeFileSync(join(assets, iconName(size, form)), png(size, render(size)));
  }
}

/**
 * Writes the layout's resources.pri, without which Windows never looks past the
 * unqualified image. `makepri` is the Windows SDK's program; `work` is a folder
 * outside the layout, so that nothing it needs is packed.
 */
export function indexIcons(makepri, layout, work) {
  const root = mkdtempSync(join(work, "pri-"));
  try {
    cpSync(join(layout, "Assets"), join(root, "Assets"), { recursive: true });
    const config = join(work, "priconfig.xml");
    writeFileSync(config, `<?xml version="1.0" encoding="UTF-8"?>
<resources targetOsVersion="10.0.0" majorVersion="1">
  <index root="\\" startIndexAt="\\">
    <default>
      <qualifier name="Language" value="en-US" />
      <qualifier name="Contrast" value="standard" />
      <qualifier name="Scale" value="100" />
    </default>
    <indexer-config type="folder" foldernameAsQualifier="true" filenameAsQualifier="true" qualifierDelimiter="." />
  </index>
</resources>
`);
    const output = join(layout, "resources.pri");
    execFileSync(makepri, ["new", "/o", "/pr", root, "/cf", config, "/mn", join(layout, "AppxManifest.xml"), "/of", output], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  writeFileSync(join(root, "apps", "desktop", "src-tauri", "icons", "icon.ico"), ico());
}
