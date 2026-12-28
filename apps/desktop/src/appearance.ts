// Which surfaces this window draws. Colour, motion and Windows transparency are followed live by
// CSS media queries; only what CSS cannot see is set here.

declare global {
  interface Window {
    /** Set by the app before the page loads when Windows frosts this window. */
    __TALARIS_FROSTED__?: boolean;
    /** Set by the app before the page loads when the native D3D11 glass layer backs this window. */
    __TALARIS_DESKTOP_GLASS__?: boolean;
    /** Set by the app before the page loads when the PC has no graphics acceleration. */
    __TALARIS_SOLID__?: boolean;
  }
}

function hasGraphicsAcceleration(): boolean {
  const gl = document.createElement("canvas").getContext("webgl", { failIfMajorPerformanceCaveat: true });
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return gl !== null;
}

export function applyAppearance(): void {
  const root = document.documentElement;
  if (window.__TALARIS_DESKTOP_GLASS__) root.classList.add("desktop-glass");
  if (window.__TALARIS_FROSTED__) root.classList.add("frosted");
  if (window.__TALARIS_SOLID__ || !hasGraphicsAcceleration()) root.classList.add("solid");
}
