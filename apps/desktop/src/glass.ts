// Glass over the app's own pages: the rim bends what is under it through an SVG displacement map,
// drawn once for each size and used through backdrop-filter. Chromium (WebView2) only.

const RIM = 26;
const MAX_BEND = 46;
const SVG_NS = "http://www.w3.org/2000/svg";

export interface Lens {
  width: number;
  height: number;
  radius: number;
  blur: number;
  /** Words pass underneath: bend only half the rim's width so they never fold or mirror. */
  overText: boolean;
}

export function lensShape({ width, height, overText }: Lens): { rim: number; bend: number } {
  const rim = Math.min(RIM, (Math.min(width, height) / 2) * 0.62);
  const bend = overText ? rim / 2 : Math.min(MAX_BEND, Math.min(width, height) * 0.95);
  return { rim, bend };
}

// Red and green hold the x and y shift around a neutral 128; blue is where the sharp, bent copy shows.
function drawMap(lens: Lens): string {
  const scale = 2; // half resolution is indistinguishable and a quarter of the work
  const w = Math.max(1, Math.ceil(lens.width / scale));
  const h = Math.max(1, Math.ceil(lens.height / scale));
  const rim = lensShape(lens).rim / scale;
  const radius = Math.min(lens.radius, lens.width / 2, lens.height / 2) / scale;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext("2d")!;
  const image = context.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = x + 0.5 - w / 2;
      const py = y + 0.5 - h / 2;
      const qx = Math.abs(px) - (w / 2 - radius);
      const qy = Math.abs(py) - (h / 2 - radius);
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const length = Math.hypot(ox, oy);
      const distance = length + Math.min(Math.max(qx, qy), 0) - radius;
      const t = 1 - Math.min(1, Math.max(0, -distance / rim));
      const strength = t * t;
      const nx = length > 0 ? ox / length : qx > qy ? 1 : 0;
      const ny = length > 0 ? oy / length : qx > qy ? 0 : 1;
      const i = (y * w + x) * 4;
      image.data[i] = 128 - Math.sign(px) * nx * strength * 127;
      image.data[i + 1] = 128 - Math.sign(py) * ny * strength * 127;
      image.data[i + 2] = 255 * Math.min(1, t * 1.7);
      image.data[i + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

const filters = new Map<string, string>();
let defs: SVGSVGElement | null = null;

function filterNode(name: string, attributes: Record<string, string | number>): SVGElement {
  const node = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

/** The id of the filter for this size; one map is drawn per size. */
export function lensFilter(lens: Lens): string {
  const key = [lens.width, lens.height, lens.radius, lens.blur, lens.overText].join("-");
  const cached = filters.get(key);
  if (cached) return cached;
  // A filter an element still names must stay, or that glass loses its bend until it next resizes.
  if (filters.size >= 60) {
    for (const [old, oldId] of filters) {
      if (document.querySelector(`[style*='#${oldId}"']`)) continue;
      document.getElementById(oldId)?.remove();
      filters.delete(old);
    }
  }
  if (!defs) {
    defs = document.createElementNS(SVG_NS, "svg");
    defs.setAttribute("width", "0");
    defs.setAttribute("height", "0");
    defs.setAttribute("aria-hidden", "true");
    defs.style.position = "absolute";
    document.body.append(defs);
  }
  const id = `lens-${key}`;
  const { width, height, blur } = lens;
  const region = { x: 0, y: 0, width, height };
  const filter = filterNode("filter", { id, ...region, filterUnits: "userSpaceOnUse", "color-interpolation-filters": "sRGB" });
  filter.append(
    filterNode("feImage", { href: drawMap(lens), ...region, result: "m", preserveAspectRatio: "none" }),
    filterNode("feGaussianBlur", { in: "SourceGraphic", stdDeviation: 0.7, result: "s" }),
    filterNode("feDisplacementMap", { in: "s", in2: "m", scale: 2 * lensShape(lens).bend, xChannelSelector: "R", yChannelSelector: "G", result: "e" }),
    filterNode("feGaussianBlur", { in: "SourceGraphic", stdDeviation: blur, result: "c" }),
    filterNode("feColorMatrix", { in: "m", type: "matrix", values: "0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0", result: "k" }),
    filterNode("feComposite", { in: "e", in2: "k", operator: "in", result: "r" }),
  );
  const merge = filterNode("feMerge", {});
  merge.append(filterNode("feMergeNode", { in: "c" }), filterNode("feMergeNode", { in: "r" }));
  filter.append(merge);
  defs.append(filter);
  filters.set(key, id);
  return id;
}

const softer = ".sheet, .notice, .modal-card, .bubble";

/** Bends every `.glass` element inside `root`, and again whenever its size changes. */
export function bendGlass(root: ParentNode, options: { overText: boolean }): void {
  const observer = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const el = target as HTMLElement;
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      if (!width || !height) continue;
      const style = getComputedStyle(el);
      const blur = parseFloat(style.getPropertyValue(el.matches(softer) ? "--blur-sheet" : "--blur-control"));
      const radius = parseFloat(style.borderTopLeftRadius) || 0;
      const id = lensFilter({ width, height, radius, blur, overText: options.overText });
      el.style.backdropFilter = `url(#${id}) saturate(${style.getPropertyValue("--saturation").trim()})`;
    }
  });
  if (root instanceof Element && root.matches(".glass")) observer.observe(root, { box: "border-box" });
  for (const el of root.querySelectorAll(".glass")) observer.observe(el, { box: "border-box" });
}
