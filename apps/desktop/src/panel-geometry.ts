import { bestEffort } from "./best-effort.ts";
import { invoke } from "@tauri-apps/api/core";

// Windows clips both solid and desktop-glass panels to these pieces. The frosted
// fallback instead uses one continuous backdrop.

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

export function effectivePixelScale(): number {
  const ratio = window.devicePixelRatio;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}

export function observeGlassPieces(root: HTMLElement): () => void {
  let frame = 0;
  let resolutionQuery: MediaQueryList | null = null;

  const publish = () => {
    frame = 0;
    const pieces = collectGlassPieces(root);
    const pixelScale = effectivePixelScale();
    window.__TALARIS_GLASS_PIECES__ = pieces;
    window.dispatchEvent(new CustomEvent<GlassPieceRect[]>("talaris:glass-pieces", { detail: pieces }));
    if (window.__TALARIS_DESKTOP_GLASS__ || window.__TALARIS_SOLID__) {
      void bestEffort(invoke("set_glass_pieces", { pieces, pixelScale }), "The panel can close before Windows applies its shape.");
    }
  };

  const schedule = () => {
    if (frame !== 0) return;
    frame = requestAnimationFrame(publish);
  };

  const onResolutionChange = () => {
    watchResolution();
    schedule();
  };

  const watchResolution = () => {
    if (resolutionQuery) {
      resolutionQuery.removeEventListener("change", onResolutionChange);
      resolutionQuery = null;
    }
    if (typeof window.matchMedia !== "function") return;
    const dpr = effectivePixelScale();
    resolutionQuery = window.matchMedia(`(resolution: ${dpr}dppx)`);
    resolutionQuery.addEventListener("change", onResolutionChange);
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
  watchResolution();

  schedule();

  return () => {
    if (frame !== 0) cancelAnimationFrame(frame);
    resizeObserver.disconnect();
    mutationObserver.disconnect();
    window.removeEventListener("resize", schedule);
    if (resolutionQuery) {
      resolutionQuery.removeEventListener("change", onResolutionChange);
      resolutionQuery = null;
    }
  };
}

/** A menu shorter than this is no use beside its button, so it may cover the button instead. */
const MENU_MIN_HEIGHT = 132;
const MENU_GAP = 8;

/**
 * Where a panel menu goes, in the window's own pixels. It hangs from its button's right edge,
 * upward when the button sits low, unless only the other side has room for all of it.
 */
export function placeMenu(
  trigger: { top: number; bottom: number; right: number },
  menu: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number; maxHeight: number; opensUp: boolean } {
  const left = Math.max(MENU_GAP, Math.min(trigger.right - menu.width, view.width - MENU_GAP - menu.width));
  const above = trigger.top - 2 * MENU_GAP;
  const below = view.height - trigger.bottom - 2 * MENU_GAP;
  let opensUp = trigger.bottom > view.height - 260;
  const preferred = opensUp ? above : below;
  const other = opensUp ? below : above;
  if (menu.height > preferred && other > preferred) opensUp = !opensUp;
  const room = Math.max(opensUp ? above : below, Math.min(MENU_MIN_HEIGHT, menu.height));
  const maxHeight = Math.min(room, view.height - 2 * MENU_GAP);
  const height = Math.min(menu.height, maxHeight);
  const wanted = opensUp ? trigger.top - MENU_GAP - height : trigger.bottom + MENU_GAP;
  const top = Math.max(MENU_GAP, Math.min(wanted, view.height - MENU_GAP - height));
  return { left, top, maxHeight, opensUp };
}
