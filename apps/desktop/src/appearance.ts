// Which surfaces this window draws. Colour, motion and Windows transparency are followed live by
// CSS media queries; only what CSS cannot see is set here.

declare global {
  interface Window {
    /** Set by the app before the page loads when Windows frosts this window. */
    __TALARIS_FROSTED__?: boolean;
  }
}

function hasGraphicsAcceleration(): boolean {
  const gl = document.createElement("canvas").getContext("webgl", { failIfMajorPerformanceCaveat: true });
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return gl !== null;
}

export function applyAppearance(): void {
  const root = document.documentElement;
  if (window.__TALARIS_FROSTED__) root.classList.add("frosted");
  if (!hasGraphicsAcceleration()) root.classList.add("solid");
}
