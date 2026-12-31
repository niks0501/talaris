// Puts a new render on screen by replacing only the parts whose HTML differs, so what the reader
// has in the others (focus, caret, scroll, typed text, glass) stays.

/** A piece of the page: HTML that is replaced whole, or a `div` whose pieces are replaced one by one. */
export type Part = { key: string; html: string } | { key: string; className: string; parts: Part[] };

export function partsHtml(parts: Part[]): string {
  return parts
    .map((part) => ("html" in part ? part.html : `<div class="${part.className}">${partsHtml(part.parts)}</div>`))
    .join("\n");
}

interface Drawn {
  /** Null for a `div` of parts. */
  html: string | null;
  nodes: ChildNode[];
  inside: Map<string, Drawn>;
  /** Something other than a draw has changed these nodes since they were put on screen. */
  touched: boolean;
}

interface Screen {
  drawn: Map<string, Drawn>;
  owners: WeakMap<Node, Drawn>;
  observer: MutationObserver;
}

interface Result {
  changed: boolean;
  /** The elements this draw put on screen. */
  added: Element[];
}

const screens = new WeakMap<Element, Screen>();

function note(screen: Screen, root: Element, records: MutationRecord[]): void {
  for (const { target, attributeName } of records) {
    // Glass is given its filter after it is drawn and whenever it changes size.
    if (attributeName === "style" && target instanceof Element && target.matches(".glass")) continue;
    for (let node: Node | null = target; node && node !== root; node = node.parentNode) {
      const owner = screen.owners.get(node);
      if (!owner) continue;
      owner.touched = true;
      break;
    }
  }
}

function screenFor(root: Element): Screen {
  let screen = screens.get(root);
  if (screen) return screen;
  const made: Screen = {
    drawn: new Map(),
    owners: new WeakMap(),
    observer: new MutationObserver((records) => note(made, root, records)),
  };
  made.observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  screens.set(root, made);
  return made;
}

function parse(html: string): ChildNode[] {
  const template = document.createElement("template");
  template.innerHTML = html;
  return [...template.content.childNodes].filter(
    (node) => node.nodeType === Node.ELEMENT_NODE || Boolean(node.textContent?.trim()),
  );
}

function stillStands(container: Element, part: Part, old: Drawn): boolean {
  if (old.nodes.some((node) => node.parentNode !== container)) return false;
  if (!("html" in part)) return old.html === null;
  if (old.html !== part.html) return false;
  if (!old.touched) return true;
  const fresh = parse(part.html);
  old.touched = fresh.length !== old.nodes.length || fresh.some((node, i) => !node.isEqualNode(old.nodes[i]));
  return !old.touched;
}

function drawInto(screen: Screen, container: Element, parts: Part[], drawn: Map<string, Drawn>, result: Result): void {
  const wanted = new Map(parts.map((part) => [part.key, part]));
  const kept = new Set<Node>();
  for (const [key, old] of drawn) {
    const part = wanted.get(key);
    if (part && stillStands(container, part, old)) old.nodes.forEach((node) => kept.add(node));
    else drawn.delete(key);
  }
  // Removing first leaves the kept nodes in order, so none has to move and lose its focus or scroll.
  for (let node = container.firstChild; node; ) {
    const after = node.nextSibling;
    if (!kept.has(node)) {
      node.remove();
      result.changed = true;
    }
    node = after;
  }

  let next = container.firstChild;
  for (const part of parts) {
    let entry = drawn.get(part.key);
    if (!entry) {
      const html = "html" in part ? part.html : null;
      const nodes = html === null ? [document.createElement("div")] : parse(html);
      entry = { html, nodes, inside: new Map(), touched: false };
      drawn.set(part.key, entry);
      for (const node of nodes) {
        screen.owners.set(node, entry);
        container.insertBefore(node, next);
        if (html !== null && node instanceof Element) result.added.push(node);
      }
      result.changed ||= nodes.length > 0;
    } else if (entry.nodes.length > 0) {
      if (entry.nodes[0] !== next) entry.nodes.forEach((node) => container.insertBefore(node, next));
      next = entry.nodes[entry.nodes.length - 1].nextSibling;
    }
    if ("parts" in part) {
      const box = entry.nodes[0] as HTMLElement;
      if (box.className !== part.className) {
        box.className = part.className;
        result.changed = true;
      }
      drawInto(screen, box, part.parts, entry.inside, result);
    }
  }
}

export function draw(root: Element, parts: Part[]): Result {
  const screen = screenFor(root);
  note(screen, root, screen.observer.takeRecords());
  const result: Result = { changed: false, added: [] };
  drawInto(screen, root, parts, screen.drawn, result);
  screen.observer.takeRecords();
  // A box the reader ticked goes back to what is saved, even when its part was kept.
  for (const box of root.querySelectorAll<HTMLInputElement>('input[type="checkbox"], input[type="radio"]')) {
    if (box.checked !== box.defaultChecked) box.checked = box.defaultChecked;
  }
  return result;
}
