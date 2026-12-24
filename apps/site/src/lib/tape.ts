import { icon, type IconName } from "../../../desktop/src/icons";
import { $, bend, register, still } from "./dom";
import { NO_SOUND, hush, play, playing } from "./play";
import { LINE, PX, REST, clamp, voice, wordAt } from "./voice";

const BASE = "Practice interview, read by a computer voice. Drag it, or use the arrow keys.";

export function mountTape(): void {
  const tape = $("[data-tape]");
  const bars = $<SVGElement>(".bars", tape);
  const band = $(".band", tape);
  const who = $(".who", tape);
  const under = $("[data-under]");
  const button = $<HTMLButtonElement>("[data-hear]");
  const words = [...band.children] as HTMLElement[];
  let at = 0;
  let current = -1;
  let middles: number[] = [];
  let touched = false;
  let glide = 0;

  tape.tabIndex = 0;
  tape.setAttribute("role", "slider");
  tape.setAttribute("aria-label", "Move through the practice interview");
  tape.setAttribute("aria-orientation", "horizontal");
  tape.setAttribute("aria-valuemin", "1");
  tape.setAttribute("aria-valuemax", String(voice.words.length));
  $(".static-only", tape).remove();
  words.forEach((w) => w.classList.remove("now"));

  // The band slides with the sound, easing onto the next word in the second half of each one.
  function put(ms: number) {
    at = clamp(ms, 0, voice.end - 1);
    bars.style.transform = `translateX(${-at * PX}px)`;
    const i = wordAt(at);
    const start = voice.words[i][2];
    const next = voice.words[i + 1]?.[2] ?? voice.end;
    const middle = middles[i] ?? 0;
    const to = middles[i + 1] ?? middle;
    const k = clamp((at - start) / (next - start), 0, 1);
    band.style.transform = `translateX(${-(k < 0.5 ? middle : middle + (to - middle) * ((k - 0.5) * 2) ** 2)}px)`;
    if (i === current) return;
    words[current]?.classList.remove("now");
    words[i].classList.add("now");
    current = i;
    const speaker = voice.words[i][1] ? "P00" : "Interviewer";
    who.textContent = speaker;
    who.classList.toggle("int", !voice.words[i][1]);
    tape.setAttribute("aria-valuenow", String(i + 1));
    tape.setAttribute("aria-valuetext", `${speaker}: ${voice.words[i][0]}`);
  }

  const say = (html: string) => (under.innerHTML = html);
  const label = (text: string, glyph: IconName) => (button.innerHTML = `${icon(glyph)}<span>${text}</span>`);
  const quit = () => {
    cancelAnimationFrame(glide);
    touched = true;
  };
  const stopped = () => {
    document.body.classList.remove("playing");
    label("Hear this line", "play");
  };

  async function hear(from: number) {
    if (playing()) {
      hush();
      return;
    }
    quit();
    document.body.classList.add("playing");
    label("Stop", "square");
    say(BASE);
    const result = await play(from, voice.end - 60, (ms) => put(ms));
    stopped();
    if (!result.finished) return;
    put(REST);
    say(result.heard ? "<b>The voice says five. The text says fine.</b> That is why you listen before you lock." : NO_SOUND);
  }

  // From wherever the person left it, or from the sentence that holds the wrong word.
  button.addEventListener("click", () => {
    const word = wordAt(at);
    void hear(touched && word < LINE ? voice.words[word][2] : voice.key + 40);
  });

  let drag: [number, number] | null = null;
  tape.addEventListener("pointerdown", (event) => {
    quit();
    if (playing()) hush();
    drag = [event.clientX, at];
    tape.setPointerCapture(event.pointerId);
  });
  tape.addEventListener("pointermove", (event) => {
    if (drag) put(drag[1] - (event.clientX - drag[0]) / PX);
  });
  for (const type of ["pointerup", "pointercancel"]) tape.addEventListener(type, () => (drag = null));
  tape.addEventListener("keydown", (event) => {
    const i = wordAt(at);
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      void hear(voice.words[i][2]);
    }
    const to: Record<string, number> = {
      ArrowRight: i + 1,
      ArrowUp: i + 1,
      ArrowLeft: i - 1,
      ArrowDown: i - 1,
      Home: 0,
      End: voice.words.length - 1,
      PageUp: i + 5,
      PageDown: i - 5,
    };
    if (!(event.key in to)) return;
    event.preventDefault();
    quit();
    if (playing()) hush();
    put(voice.words[clamp(to[event.key], 0, voice.words.length - 1)][2] + 20);
  });

  new ResizeObserver(() => {
    middles = words.map((w) => w.offsetLeft + w.offsetWidth / 2);
    put(at);
  }).observe(band);

  say(BASE);
  const rest = still();
  // A slider needs its value from the start. The first measure and the first frame of the sweep
  // come later, and Firefox and WebKit can show the page before either.
  put(rest ? REST : 0);
  if (!rest) {
    const sweep = parseFloat(getComputedStyle(tape).getPropertyValue("--sweep")); // milliseconds
    const started = performance.now();
    const step = (now: number) => {
      const k = clamp((now - started) / sweep, 0, 1);
      put(REST * (1 - (1 - k) ** 4));
      if (k < 1 && !touched) glide = requestAnimationFrame(step);
    };
    glide = requestAnimationFrame(step);
  }

  bend($(".lens", tape).parentElement!, false);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) return;
    cancelAnimationFrame(glide);
    put(touched ? at : REST);
    hush();
  });
  register(tape, {
    demo: async () => {
      put(voice.key);
      await hear(voice.key + 40);
    },
    off: hush,
  });
}
