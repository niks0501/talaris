// Intent: Windows must never put its own square behind the taskbar icon, which it
// does when the package lacks an unplated image for each size and theme, and no
// icon may paint its corners.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { fillManifest, TEST_PUBLISHER } from "../../../scripts/msix/checks.mjs";
import { DARK, iconName, ICO_SIZES, indexIcons, LIGHT, markIcon, TARGET_SIZES, tileIcon, writeTargetSizes } from "../../../scripts/msix/icons.mjs";

const repo = resolve(import.meta.dirname, "..", "..", "..");
const FORMS = ["", "_altform-unplated", "_altform-lightunplated"];

const alpha = (pixels: Buffer, size: number, x: number, y: number) => pixels[(y * size + x) * 4 + 3];
const corners = (pixels: Buffer, size: number) =>
  [[0, 0], [size - 1, 0], [0, size - 1], [size - 1, size - 1]].map(([x, y]) => alpha(pixels, size, x, y));

function contrast(a: string, b: string): number {
  const light = (hex: string) =>
    [1, 3, 5].reduce((sum, at, i) => {
      const v = parseInt(hex.slice(at, at + 2), 16) / 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    }, 0.05);
  const [low, high] = [light(a), light(b)].sort((x, y) => x - y);
  return high / low;
}

test("no icon paints a corner, and the themed ones draw no box", () => {
  for (const size of TARGET_SIZES) {
    assert.deepEqual(corners(tileIcon(size), size), [0, 0, 0, 0], `tile ${size}`);
    for (const colors of [LIGHT, DARK]) {
      const pixels = markIcon(size, colors);
      for (let i = 0; i < size; i++) {
        const edge = [[i, 0], [i, size - 1], [0, i], [size - 1, i]].map(([x, y]) => alpha(pixels, size, x, y));
        assert.deepEqual(edge, [0, 0, 0, 0], `mark ${size} has paint on its edge`);
      }
    }
  }
});

test("at every size the T keeps three separate upright strokes in mirrored wings", () => {
  for (const size of TARGET_SIZES) {
    const pixels = markIcon(size, LIGHT);
    const runs = Array.from({ length: size }, (_, y) => {
      const row = Array.from({ length: size }, (__, x) => {
        const [r, g, b, a] = pixels.subarray((y * size + x) * 4);
        return a === 255 && r === 0x1d && g === 0x29 && b === 0x39 ? "#" : " ";
      }).join("");
      return row.split(/ +/).filter(Boolean).length;
    });
    assert.ok(runs.includes(3), `${size} px does not show three strokes`);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size / 2; x++) {
        assert.ok(Math.abs(alpha(pixels, size, x, y) - alpha(pixels, size, size - 1 - x, y)) <= 8, `${size} px is lopsided`);
      }
    }
  }
});

test("the T reads at 3:1 or better on each taskbar", () => {
  assert.ok(contrast(LIGHT.t, "#F3F3F3") >= 3);
  assert.ok(contrast(DARK.t, "#202020") >= 3);
});

/** The RGBA pixels of a square 32-bit PNG. */
function decode(png: Buffer, size: number): Buffer {
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const rows = inflateSync(Buffer.concat(data));
  const stride = size * 4;
  const out = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y++) {
    const filter = rows[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? out[y * stride + x - 4] : 0;
      const up = y ? out[(y - 1) * stride + x] : 0;
      const corner = x >= 4 && y ? out[(y - 1) * stride + x - 4] : 0;
      const guess = left + up - corner;
      const paeth = [left, up, corner].reduce((a, b) => (Math.abs(guess - b) < Math.abs(guess - a) ? b : a));
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter];
      out[y * stride + x] = (rows[y * (stride + 1) + 1 + x] + predicted) & 255;
    }
  }
  return out;
}

test("the program's icon.ico holds the seven sizes, each with clear corners", () => {
  const ico = readFileSync(join(repo, "apps", "desktop", "src-tauri", "icons", "icon.ico"));
  const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => {
    const at = 6 + i * 16;
    const size = ico[at] || 256;
    assert.equal(ico.readUInt16LE(at + 6), 32);
    const offset = ico.readUInt32LE(at + 12);
    const frame = ico.subarray(offset, offset + ico.readUInt32LE(at + 8));
    const pixels = decode(frame, size);
    assert.deepEqual(corners(pixels, size), [0, 0, 0, 0], `${size} px frame`);
    assert.ok(pixels.equals(tileIcon(size)), `${size} px frame is stale: run node scripts/msix/icons.mjs`);
    return size;
  });
  assert.deepEqual(sizes, ICO_SIZES);
});

const iconNames = TARGET_SIZES.flatMap((size: number) => FORMS.map((form) => iconName(size, form)));

test("the package inventory names every target size, each theme and the index", () => {
  const inputs = JSON.parse(readFileSync(join(repo, "scripts", "release-inputs.json"), "utf8"));
  const listed = inputs.components.flatMap((c: { files: string[] }) => c.files);
  assert.deepEqual(
    listed.filter((f: string) => f === "resources.pri" || f.includes(".targetsize-")).sort(),
    [...iconNames.map((name: string) => `Assets/${name}`), "resources.pri"].sort(),
  );
});

const kits = join(process.env["ProgramFiles(x86)"] ?? "", "Windows Kits", "10", "bin");
const makepri = existsSync(kits)
  ? readdirSync(kits).sort().reverse().map((v) => join(kits, v, "x64", "makepri.exe")).find((path) => existsSync(path))
  : undefined;

test("Windows' resource index offers every size for each theme", { skip: !makepri && "needs the Windows SDK" }, (t) => {
  const work = mkdtempSync(join(tmpdir(), "talaris-pri-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const layout = join(work, "layout");
  mkdirSync(layout);
  writeTargetSizes(join(layout, "Assets"));
  writeFileSync(join(layout, "Assets", "Square44x44Logo.png"), "base");
  writeFileSync(join(layout, "AppxManifest.xml"), fillManifest(readFileSync(join(repo, "scripts", "msix", "AppxManifest.xml"), "utf8"), {
    identityName: "Talaris.LocalTest", publisher: TEST_PUBLISHER, publisherDisplayName: "Talaris Local Test", version: "1.0.0.0",
  }));
  indexIcons(makepri, layout, work);
  const dump = join(work, "dump.xml");
  execFileSync(makepri!, ["dump", "/if", join(layout, "resources.pri"), "/of", dump, "/dt", "detailed"], { stdio: "ignore" });
  const xml = readFileSync(dump, "utf8");

  assert.match(xml, /<ResourceMap name="Talaris\.LocalTest"/);
  const candidates = [...xml.matchAll(/<Candidate [^>]*>([\s\S]*?)<\/Candidate>/g)].map(([, body]) => ({
    file: /<Value>Assets\\([^<]*)<\/Value>/.exec(body)?.[1],
    qualifiers: new Map([...body.matchAll(/<Qualifier name="(\w+)" value="(\w+)"/g)].map(([, name, value]) => [name, value])),
  }));
  const found = new Map(candidates.map((c) => [c.file, c.qualifiers]));
  assert.deepEqual([...found.keys()].sort(), ["Square44x44Logo.png", ...iconNames].sort());
  for (const size of TARGET_SIZES) {
    for (const form of FORMS) {
      const qualifiers = found.get(iconName(size, form));
      assert.equal(qualifiers?.get("TargetSize"), String(size), iconName(size, form));
      assert.equal(qualifiers.get("AlternateForm") ?? "", form.replace("_altform-", "").toUpperCase(), iconName(size, form));
    }
  }
});
