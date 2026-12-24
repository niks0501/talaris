import { bendGlass } from "../../../desktop/src/glass";

export const $ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => root.querySelector<T>(selector)!;
export const $$ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => [...root.querySelectorAll<T>(selector)];
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The app's bent glass. Only Chromium draws it; other browsers keep the frosted glass. */
export function bend(root: ParentNode, overText: boolean): void {
  if (/Chrome\//.test(navigator.userAgent)) bendGlass(root, { overText });
}

export type Alive = () => boolean;
/** What a scene does when the page plays itself, and how it is put back when stopped. */
export interface Scene {
  demo?: (alive: Alive) => Promise<void>;
  off?: () => void;
}
export const scenes = new Map<Element, Scene>();
export const register = (element: Element, scene: Scene) => scenes.set(element.closest(".scene")!, scene);
