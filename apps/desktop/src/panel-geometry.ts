import { invoke } from "@tauri-apps/api/core";

// Reports the bounding box and corner radius of every visible floating glass piece so a
// native desktop-glass layer can align beneath each piece.

export type GlassPieceKind =
  | "notice"
  | "toast"
  | "sheet"
  | "chip"
  | "dock"
  | "button"
  | "island"
  | "drop"
  | "menu";

export interface GlassPieceRect {
  id: string;
  kind: GlassPieceKind;
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
}

declare global {
  interface Window {
    __TALARIS_GLASS_PIECES__?: GlassPieceRect[];
    __TALARIS_PANEL_STATE__?: string;
  }
}

export function clampCornerRadius(rawRadius: number, width: number, height: number): number {
  if (!Number.isFinite(rawRadius) || rawRadius <= 0) return 0;
  return Math.min(rawRadius, Math.max(0, Math.min(width, height) / 2));
}

export function collectGlassPieces(root: ParentNode): GlassPieceRect[] {
  const pieces: GlassPieceRect[] = [];
  const elements = root.querySelectorAll<HTMLElement>("[data-glass-piece]");
  for (const el of elements) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      continue;
    }
    const rawRadius = parseFloat(style.borderTopLeftRadius) || 0;
    const kind = (el.dataset.glassKind ?? "sheet") as GlassPieceKind;
    pieces.push({
      id: el.dataset.glassPiece || el.id || kind,
      kind,
      x: Math.round(rect.left * 100) / 100,
      y: Math.round(rect.top * 100) / 100,
      width: Math.round(rect.width * 100) / 100,
      height: Math.round(rect.height * 100) / 100,
      radius: Math.round(clampCornerRadius(rawRadius, rect.width, rect.height) * 100) / 100,
    });
  }
  return pieces;
}

export function observeGlassPieces(root: HTMLElement): () => void {
  let frame = 0;

  const publish = () => {
    frame = 0;
    const pieces = collectGlassPieces(root);
    window.__TALARIS_GLASS_PIECES__ = pieces;
    window.dispatchEvent(new CustomEvent<GlassPieceRect[]>("talaris:glass-pieces", { detail: pieces }));
    if (window.__TALARIS_DESKTOP_GLASS__) {
      invoke("set_glass_pieces", { pieces }).catch(() => {});
    }
  };

  const schedule = () => {
    if (frame !== 0) return;
    frame = requestAnimationFrame(publish);
  };

  const resizeObserver = new ResizeObserver(schedule);
  const mutationObserver = new MutationObserver(() => {
    resizeObserver.disconnect();
    resizeObserver.observe(root);
    for (const el of root.querySelectorAll("[data-glass-piece]")) {
      resizeObserver.observe(el);
    }
    schedule();
  });

  resizeObserver.observe(root);
  for (const el of root.querySelectorAll("[data-glass-piece]")) {
    resizeObserver.observe(el);
  }
  mutationObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "data-glass-piece"] });
  window.addEventListener("resize", schedule);

  schedule();

  return () => {
    if (frame !== 0) cancelAnimationFrame(frame);
    resizeObserver.disconnect();
    mutationObserver.disconnect();
    window.removeEventListener("resize", schedule);
  };
}
