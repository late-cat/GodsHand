import { pitchNumber } from "../input/tune.js";

export interface PianoKey { midi: number; x: number; y: number }
let found: Array<{ midi: number; element: Element; rest: string; x: number; y: number }> = [];

function everything(root: Document | ShadowRoot = document): Element[] {
  return [...root.querySelectorAll("*")].flatMap((element) => (element.shadowRoot ? [element, ...everything(element.shadowRoot)] : [element]));
}

type Found = Array<{ midi: number; element: Element }>;
const distinct = (keys: Found): number => new Set(keys.map(({ midi }) => midi)).size;

/** Sites label keys in different attributes, as names (C#4) or MIDI numbers (61). The attribute that makes the best piano wins. */
function byLabel(elements: Element[]): Found {
  const groups = new Map<string, Found>();
  const put = (name: string, midi: number | undefined, element: Element): void => {
    // Pianos run from A0 to C8; anything outside is some other number.
    if (midi === undefined || midi < 21 || midi > 108) return;
    const group = groups.get(name) ?? [];
    group.push({ midi, element });
    groups.set(name, group);
  };
  for (const element of elements) {
    for (const { name, value } of element.attributes) {
      if (!/^(data-|aria-label$|id$|title$|name$|class$|note$|key$)/.test(name) || value.length > 80) continue;
      if (name.startsWith("data-") && /^\d{2,3}$/.test(value)) { put(`${name} number`, Number(value), element); continue; }
      for (const part of value.split(/[\s_.:]+/)) {
        const midi = pitchNumber(part.replace(/^(?:note|key|piano|pitch)-?/i, "").replace(/^([A-Ga-g])-?(?:sharp)-?(\d)$/i, "$1#$2").replace(/^([A-Ga-g])-(\d)$/, "$1$2"));
        if (midi !== undefined) { put(name, midi, element); break; }
      }
    }
  }
  // Real keys rise in pitch from left to right, which rules out numbers that mean something else.
  const rises = (keys: Found): boolean => {
    const centres = keys.map(({ midi, element }) => ({ midi, x: element.getBoundingClientRect().x })).sort((a, b) => a.x - b.x);
    return centres.filter((key, index) => index > 0 && key.midi >= centres[index - 1]!.midi - 1).length >= (centres.length - 1) * 0.85;
  };
  return [...groups.values()].filter((group) => distinct(group) >= 5 && rises(group)).sort((a, b) => distinct(b) - distinct(a))[0] ?? [];
}

/** No labels at all: the groups of two and three black keys show where each C is. */
function byPattern(elements: Element[]): Found {
  const boxes = elements.map((element) => ({ element, rect: element.getBoundingClientRect() })).filter(({ rect }) => rect.width >= 6 && rect.width <= 110 && rect.height >= 45 && rect.height > rect.width * 1.5);
  let best: Found = [];
  for (const top of new Set(boxes.map(({ rect }) => Math.round(rect.y / 4)))) {
    const row = boxes.filter(({ rect }) => Math.abs(rect.y / 4 - top) <= 1.5);
    const tallest = Math.max(...row.map(({ rect }) => rect.height));
    const apart = (list: typeof row): typeof row => list.sort((a, b) => a.rect.x - b.rect.x).filter(({ rect }, index, all) => index === 0 || rect.x - all[index - 1]!.rect.x > 3);
    // Drawn pianos wrap keys in larger groups and layer several shapes per key; keep the usual size.
    const usual = (list: typeof row): typeof row => {
      const widths = list.map(({ rect }) => rect.width).sort((a, b) => a - b);
      const middle = widths[Math.floor(widths.length / 2)] ?? 0;
      return list.filter(({ rect }) => Math.abs(rect.width - middle) < middle * 0.3);
    };
    const whites = apart(usual(row.filter(({ rect }) => rect.height > tallest * 0.85)));
    const blacks = apart(usual(row.filter(({ rect }) => rect.height < tallest * 0.8)));
    if (whites.length < 7 || blacks.length < 5 || blacks.length >= whites.length) continue;
    const between = whites.slice(0, -1).map((white, index) => {
      const edge = (white.rect.right + whites[index + 1]!.rect.x) / 2;
      return blacks.find(({ rect }) => Math.abs(rect.x + rect.width / 2 - edge) < white.rect.width * 0.5);
    });
    const octave = [true, true, false, true, true, true, false];
    const fits = octave.map((_flag, offset) => between.filter((black, index) => (black !== undefined) === octave[(index + offset) % 7]).length);
    const first = fits.indexOf(Math.max(...fits));
    if (fits[first]! < between.length * 0.95) continue;
    const steps = [0, 2, 4, 5, 7, 9, 11];
    // Put the middle of the keyboard near middle C.
    const base = 12 * Math.round((60 - (whites.length / 2) * (12 / 7)) / 12);
    const keys: Found = [];
    whites.forEach(({ element }, index) => {
      const place = index + first;
      const midi = base + 12 * Math.floor(place / 7) + steps[place % 7]!;
      keys.push({ midi, element });
      const black = between[index];
      if (black) keys.push({ midi: midi + 1, element: black.element });
    });
    if (keys.length > best.length) best = keys;
  }
  return best;
}

/** Keys that show only a letter: read left to right, taking the first C as C3 on a small piano and C2 on a large one. */
function byLetter(candidates: Element[]): Found {
  const named = candidates.flatMap((element) => {
    const match = /^([A-G])\s*(#|♯)?/.exec((element.getAttribute("aria-label") || element.textContent || "").trim());
    const rect = element.getBoundingClientRect();
    return match && rect.width > 8 && rect.width < 120 && rect.height > rect.width ? [{ element, letter: match[1]!, sharp: match[2] !== undefined, x: rect.x + rect.width / 2 }] : [];
  }).sort((a, b) => a.x - b.x);
  const outer = named.filter(({ element }) => !named.some((other) => other.element !== element && other.element.contains(element)));
  if (outer.length < 7) return [];
  const steps: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  let octave = outer.length > 40 ? 2 : 3;
  let previous = -1;
  return outer.map(({ element, letter, sharp }) => {
    const step = steps[letter]! + (sharp ? 1 : 0);
    if (step < previous) octave += 1;
    previous = step;
    return { midi: 12 * (octave + 1) + step, element };
  });
}

export function findPianoKeys(): { keys: PianoKey[]; coveredBy?: string; canvas: boolean } {
  const elements = everything().filter((element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 4 && rect.height > 15 && (rect.width < 400 || element.tagName === "CANVAS") && !["SCRIPT", "STYLE", "OPTION"].includes(element.tagName);
  });
  let keys = byLabel(elements);
  if (distinct(keys) < 7) { const lettered = byLetter(elements); if (distinct(lettered) > distinct(keys)) keys = lettered; }
  if (distinct(keys) < 7) { const shaped = byPattern(elements); if (distinct(shaped) > distinct(keys)) keys = shaped; }
  const unique = new Map<number, Element>();
  for (const { midi, element } of keys) if (!unique.has(midi)) unique.set(midi, element);
  const middle = [...unique.values()][Math.floor(unique.size / 2)];
  // The innermost labelled part may be hidden behind its own wrapper, so accept either.
  middle?.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  found = [];
  let coveredBy: string | undefined;
  const result: PianoKey[] = [];
  for (const [midi, element] of unique) {
    const rect = element.getBoundingClientRect();
    const x = rect.x + rect.width / 2;
    // White keys are partly covered by black ones, so aim low; check that the point really is this key.
    for (const part of [0.9, 0.75, 0.5]) {
      const y = rect.y + rect.height * part;
      const hit = document.elementFromPoint(x, y);
      const inside = hit && (element === hit || element.contains(hit) || element.shadowRoot?.contains(hit) || element.parentElement === hit || (hit.parentElement === element.parentElement && Math.abs(hit.getBoundingClientRect().x - rect.x) < 2));
      if (x > 0 && x < innerWidth && y > 0 && y < innerHeight && inside) {
        found.push({ midi, element, rest: looks(element), x, y });
        result.push({ midi, x, y });
        break;
      }
      if (hit && x > 0 && x < innerWidth && y > 0 && y < innerHeight && !hit.contains(element)) coveredBy ??= (hit.closest<HTMLElement>("[role=dialog],[class*=consent i],[class*=cookie i],[id*=consent i],[id*=cookie i]") ?? hit as HTMLElement).innerText?.replace(/\s+/g, " ").trim().slice(0, 60) || hit.tagName.toLowerCase();
    }
  }
  return {
    keys: result.sort((a, b) => a.midi - b.midi), ...(result.length < 5 && unique.size >= 5 && coveredBy ? { coveredBy } : {}),
    canvas: elements.some((element) => element.tagName === "CANVAS" && element.getBoundingClientRect().width > 300 && element.getBoundingClientRect().height > 80),
  };
}

function looks(element: Element): string {
  const style = getComputedStyle(element);
  return `${element.className}|${element.getAttribute("style") ?? ""}|${element.getAttribute("aria-pressed") ?? ""}|${style.backgroundColor}|${style.backgroundImage}|${style.transform}|${style.boxShadow}`;
}

/** Keys that currently look pressed, the only sign of success a page gives without listening to it. */
export function pressedKeys(): { pressed: number[]; moved: boolean } {
  // Adverts that load late push a page down. A key that is no longer where it was measured means
  // the next touches would land on something else, perhaps on that advert.
  const step = Math.max(1, Math.floor(found.length / 6));
  const moved = found.filter((_key, index) => index % step === 0).some(({ element, x, y }) => {
    const rect = element.getBoundingClientRect();
    return Math.abs(rect.x + rect.width / 2 - x) > 3 || y < rect.y - 3 || y > rect.bottom + 3;
  });
  return { pressed: found.filter(({ element, rest }) => looks(element) !== rest).map(({ midi }) => midi), moved };
}
