// The page plays itself, and stops at the first sign that the person wants it back.
import { icon } from "../../../desktop/src/icons";
import { $, $$, bend, scenes, sleep, still } from "./dom";
import { edge, hush, unlock } from "./play";
import { clamp } from "./voice";

export function mountTour(): void {
  const player = $("[data-player]");
  const toggle = $<HTMLButtonElement>("[data-tour]", player);
  const pages = $$(".scene");
  const pins = $$<HTMLButtonElement>("[data-pin]", player);
  let tour = 0;
  let here = 0;

  // A scene taller than the window starts at its top; a shorter one sits in the middle.
  const topOf = (scene: HTMLElement) => scene.offsetTop + Math.min((scene.offsetHeight - innerHeight) / 2, 0);

  function spot() {
    const y = scrollY + innerHeight * 0.45;
    let i = 0;
    while (i < pages.length - 1 && pages[i + 1].offsetTop <= y) i++;
    here = i;
    const next = pages[i + 1];
    const k = next ? clamp((y - pages[i].offsetTop) / (next.offsetTop - pages[i].offsetTop), 0, 1) : 0;
    const share = ((i + (i === 0 ? clamp(scrollY / pages[0].offsetHeight, 0, 1) : k)) / (pages.length - 1)) * 100;
    $(".done", player).style.clipPath = `inset(0 ${clamp(100 - share, 0, 100)}% 0 0)`;
    pins.forEach((pin, j) => (j === i ? pin.setAttribute("aria-current", "true") : pin.removeAttribute("aria-current")));
    $(".where", player).textContent = pages[i].dataset.scene!;
  }

  function glide(y: number, ms: number, alive: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const from = scrollY;
      const started = performance.now();
      if (still()) {
        scrollTo(0, y);
        return resolve();
      }
      const frame = (now: number) => {
        if (!alive()) return resolve();
        const k = clamp((now - started) / ms, 0, 1);
        scrollTo(0, from + (y - from) * (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2));
        if (k < 1) requestAnimationFrame(frame);
        else resolve();
      };
      requestAnimationFrame(frame);
    });
  }

  function label(on: boolean) {
    toggle.innerHTML = icon(on ? "pause" : "play");
    toggle.setAttribute("aria-label", on ? "Stop playing this page" : "Play this page");
  }

  function halt() {
    if (!tour) return;
    tour = 0;
    hush();
    document.body.classList.remove("tour");
    pages.forEach((p) => p.classList.remove("on"));
    label(false);
    scenes.forEach((scene) => scene.off?.());
    edge("");
  }

  async function start() {
    if (tour) return halt();
    unlock();
    hush();
    const id = (tour = performance.now());
    const alive = () => tour === id;
    label(true);
    document.body.classList.add("tour");
    for (let i = here >= pages.length - 1 ? 0 : here; i < pages.length && alive(); i++) {
      const page = pages[i];
      pages.forEach((p) => p.classList.toggle("on", p === page));
      await glide(topOf(page), 900, alive);
      if (!alive()) return;
      await sleep(500);
      if (!alive()) return;
      const demo = scenes.get(page)?.demo;
      if (demo) await demo(alive);
      if (!alive()) return;
      await sleep(demo ? 1200 : 2600);
    }
    if (alive()) halt();
  }

  toggle.addEventListener("click", () => void start());
  pins.forEach((pin, i) =>
    pin.addEventListener("click", () => {
      halt();
      void glide(topOf(pages[i]), 700, () => true);
    }),
  );

  const interrupted = (event: Event) => {
    if (!player.contains(event.target as Node)) halt();
  };
  for (const type of ["wheel", "touchstart", "pointerdown"]) addEventListener(type, interrupted, { passive: true });
  addEventListener("keydown", (event) => {
    if (event.key === "Escape" || (!player.contains(event.target as Node) && event.key !== "Shift" && event.key !== "Tab")) halt();
  });
  document.addEventListener("visibilitychange", () => document.hidden && halt());

  addEventListener("scroll", spot, { passive: true });
  new ResizeObserver(spot).observe(document.body);
  spot();
  bend(player.parentElement!, true);

  const seen = new IntersectionObserver((list) => list.forEach((entry) => entry.isIntersecting && entry.target.classList.add("seen")), { threshold: 0.5 });
  // The notes themselves, not their scene: on a phone the scene is never half in view.
  $$(".notes").forEach((notes) => seen.observe(notes));
}
