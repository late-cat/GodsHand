import { redactSecrets } from "./redaction.js";

/** Problems that raise no error: the page runs, but what a person sees or can do is wrong. */
const MAX_PER_KIND = 4;
const WRITTEN = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "CODE", "PRE", "KBD", "SAMP", "TEXTAREA"]);
const CONTROLS = "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=tab], [role=switch], [role=checkbox]";

const squash = (value: string, limit = 60): string => redactSecrets(value.replace(/\s+/g, " ").trim()).slice(0, limit);

function path(element: Element): string {
  const id = element.id ? `#${element.id}` : "";
  return `${element.tagName.toLowerCase()}${id || [...element.classList].slice(0, 2).map((name) => `.${name}`).join("")}`.slice(0, 80);
}

function shown(element: Element): boolean {
  const { width, height } = element.getBoundingClientRect();
  return width > 2 && height > 2 && (element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? true);
}

/** Whether a point of this element is cut away by a box around it, as in a scrolled list. */
function cutAway(element: Element, x: number, y: number): boolean {
  for (let at = element.parentElement; at && at !== document.body; at = at.parentElement) {
    const { overflowX, overflowY, position } = getComputedStyle(at);
    if (overflowX === "visible" && overflowY === "visible") { if (position === "fixed") return false; continue; }
    const box = at.getBoundingClientRect();
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) return true;
  }
  return false;
}

/** Inside something that scrolls, being out of view is normal. */
function inScroller(element: Element): boolean {
  for (let at = element.parentElement; at && at !== document.body; at = at.parentElement) if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(at).overflow) && (at.scrollHeight > at.clientHeight + 2 || at.scrollWidth > at.clientWidth + 2)) return true;
  return false;
}

function rgb(value: string): [number, number, number, number] | undefined {
  const parts = /^rgba?\(([^)]+)\)$/.exec(value)?.[1]?.split(/[ ,/]+/).filter(Boolean).map(Number);
  return parts && parts.length >= 3 && parts.every(Number.isFinite) ? [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1] : undefined;
}

function luminance([r, g, b]: readonly number[]): number {
  const [x, y, z] = [r!, g!, b!].map((part) => { const share = part / 255; return share <= 0.03928 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
}

/** Undefined when the background is a picture or cannot be known. */
function contrast(element: Element): number | undefined {
  const own = getComputedStyle(element);
  const ink = rgb(own.color);
  // Letters filled with a gradient or drawn over a picture have no single colour to compare.
  if (!ink || ink[3] < 0.95 || own.backgroundClip.includes("text") || own.textShadow !== "none" || rgb(own.webkitTextFillColor)?.[3] === 0) return undefined;
  const { left, top, width, height } = element.getBoundingClientRect();
  if (left < 0 || top < 0 || left > innerWidth || top > innerHeight) return undefined;
  const behind = document.elementsFromPoint(left + width / 2, top + height / 2);
  if (!behind.includes(element) || behind.some((other) => other.matches("img, video, canvas, picture, svg, iframe") || getComputedStyle(other).backgroundImage !== "none")) return undefined;
  for (let at: Element | null = element; at; at = at.parentElement) {
    const style = getComputedStyle(at);
    if (style.backgroundImage !== "none" || style.filter !== "none" || style.mixBlendMode !== "normal") return undefined;
    const back = rgb(style.backgroundColor);
    if (!back) return undefined;
    if (back[3] === 0) { if (["absolute", "fixed"].includes(style.position)) return undefined; continue; }
    if (back[3] < 0.99) return undefined;
    const [a, b] = [luminance(ink), luminance(back)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }
  return luminance(ink) > 0.8 && getComputedStyle(document.documentElement).colorScheme.includes("dark") ? undefined : 1.05 / (luminance(ink) + 0.05);
}

function nameOf(element: Element): string {
  const field = element as HTMLInputElement;
  return squash(field.labels?.[0]?.textContent || element.getAttribute("aria-label") || element.textContent || field.placeholder || element.getAttribute("title") || field.name || "");
}

function textProblems(found: (kind: string, message: string) => void): void {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const styled = new Set<Element>();
  for (let count = 0; count < 6_000 && walker.nextNode(); count += 1) {
    const words = walker.currentNode.textContent ?? "";
    const element = walker.currentNode.parentElement;
    if (!element || !words.trim() || WRITTEN.has(element.tagName) || element.closest("code, pre, article, [contenteditable]") && words.length > 60) continue;
    // A page about NaN may say NaN.
    const word = /(^|[^\w.])(NaN|undefined|null|Infinity|Invalid Date|\[object Object\])($|[^\w(])/.exec(words)?.[2];
    if (words.length <= 80 && word && !document.title.includes(word) && !element.closest("nav, h1") && /(^|[^\w.])(NaN|undefined|null|Infinity|Invalid Date|\[object Object\])($|[^\w(])/.test(words) && shown(element)) {
      found("value", `Shows "${squash(element.parentElement && (element.parentElement.textContent ?? "").length < 80 ? element.parentElement.textContent ?? "" : words)}" to the user (${path(element)}). A value is missing or has another name than the code expects`);
    }
    if (styled.has(element) || styled.size > 1_500) continue;
    styled.add(element);
    if (!shown(element)) continue;
    const style = getComputedStyle(element);
    const ratio = contrast(element);
    if (ratio !== undefined && ratio < 1.9) found("contrast", `Text is almost invisible: "${squash(words)}" (${path(element)}), contrast ${ratio.toFixed(1)} to 1; 4.5 is readable`);
    if (["hidden", "clip"].includes(style.overflowX) && style.textOverflow !== "ellipsis" && style.whiteSpace.includes("nowrap") && element.clientWidth > 12 && element.clientHeight > 8 && element.scrollWidth > element.clientWidth + 4) {
      found("clipped", `Text is cut off: "${squash(words)}" (${path(element)}) needs ${element.scrollWidth}px but has ${element.clientWidth}px`);
    }
  }
}

function controlProblems(found: (kind: string, message: string) => void): void {
  const modal = [...document.querySelectorAll("dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]")].some(shown);
  for (const control of [...document.querySelectorAll<HTMLElement>(CONTROLS)].slice(0, 600)) {
    if (!shown(control) || (control as HTMLButtonElement).disabled) continue;
    // A link broken over two lines is several boxes; the space between them is not the link.
    const { left, top, width, height } = control.getClientRects()[0] ?? control.getBoundingClientRect();
    if (control.matches("input:not([type=submit], [type=button], [type=reset], [type=image]), select, textarea") && !nameOf(control)) found("label", `A field has no label, so nobody can tell what to enter: ${path(control)}`);
    if (modal) continue;
    const points = [[.5, .5], [.2, .3], [.8, .3], [.2, .7], [.8, .7]].map(([across, down]) => [left + width * across!, top + height * down!] as const).filter(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight);
    if (points.length < 5) continue;
    const hits = points.map(([x, y]) => document.elementFromPoint(x, y));
    const cover = hits[0];
    if (points.some(([x, y]) => cutAway(control, x, y))) continue;
    if (!cover || hits.some((hit) => !hit || control.contains(hit) || hit.contains(control) || hit.closest("label") && (control as HTMLInputElement).labels?.length || hit.shadowRoot)) continue;
    // A bar that stays in place while the page scrolls under it is meant to cover things.
    let bar = false;
    for (let at: Element | null = cover; at && at !== document.body; at = at.parentElement) if (["fixed", "sticky"].includes(getComputedStyle(at).position) && !at.contains(control)) bar = true;
    // In a card that is clickable as a whole, its layers belong together.
    let shared: Element | null = control;
    for (let level = 0; level < 4 && shared && !shared.contains(cover); level += 1) shared = shared.parentElement;
    if (shared && shared !== document.body && shared !== document.documentElement && shared.contains(cover)) continue;
    if (bar && (scrollY > 0 || inScroller(control))) continue;
    const box = cover.getBoundingClientRect();
    if (box.width * box.height > innerWidth * innerHeight * 0.6) continue;
    found("covered", `"${nameOf(control) || path(control)}" cannot be clicked: ${path(cover)}${Number(getComputedStyle(cover).opacity) < 0.05 ? ", which is invisible," : ""} lies on top of it`);
  }
}

function layoutProblems(found: (kind: string, message: string) => void): void {
  for (const image of document.images) if (image.complete && image.naturalWidth === 0 && image.currentSrc && shown(image)) found("image", `A picture is broken: ${image.currentSrc.split("?")[0]!.slice(-100)}`);
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth + 8 && ![root, document.body].some((element) => ["hidden", "clip"].includes(getComputedStyle(element).overflowX))) {
    let widest: Element | undefined; let edge = root.clientWidth + 8;
    for (const element of [...document.body.querySelectorAll("*")].slice(0, 5_000)) { const { right, width } = element.getBoundingClientRect(); if (width > 0 && right + scrollX > edge) { edge = right + scrollX; widest = element; } }
    found("overflow", `The page is ${root.scrollWidth - root.clientWidth}px wider than the window, so it scrolls sideways${widest ? `. Widest: ${path(widest)}` : ""}`);
  }
  for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
    if (element.childElementCount > 3) continue;
    const words = element.textContent?.trim() ?? "";
    if (words.length < 4 || words.length > 300 || !/\b(error|failed|failure|invalid|denied|unable|could not|couldn't|expired|declined|warning)\b/i.test(words)) continue;
    const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
    if (width <= 2 || height <= 2 || getComputedStyle(element).visibility === "hidden" || element.closest("a, nav, li, button, label") || inScroller(element) || words.split(/\s+/).length < 2) continue;
    const fixed = getComputedStyle(element).position === "fixed";
    if (right + scrollX <= 0 || bottom + scrollY <= 0 || fixed && (left >= innerWidth || top >= innerHeight)) found("offscreen", `A message is outside the screen, so the user never sees it: "${squash(words, 160)}" (${path(element)})`);
  }
  const ids = new Map<string, number>();
  for (const element of document.querySelectorAll("[id]")) if (document.querySelector(`label[for="${CSS.escape(element.id)}"], [aria-labelledby~="${CSS.escape(element.id)}"], [aria-describedby~="${CSS.escape(element.id)}"]`)) ids.set(element.id, document.querySelectorAll(`[id="${CSS.escape(element.id)}"]`).length);
  for (const [id, count] of ids) if (count > 1) found("id", `${count} elements share the id "${id.slice(0, 60)}"; scripts and labels reach only the first`);
}

function storageProblems(found: (kind: string, message: string) => void): void {
  for (const [name, get] of [["localStorage", () => localStorage], ["sessionStorage", () => sessionStorage]] as const) {
    let area: Storage;
    try { area = get(); } catch { continue; }
    for (const key of Object.keys(area).slice(0, 100)) {
      const value = area.getItem(key) ?? "";
      if (value.length > 20_000) continue;
      let expires: unknown;
      try {
        const token = /^"?[\w-]+\.([\w-]+)\.[\w-]*"?$/.exec(value)?.[1];
        const data = JSON.parse(token ? atob(token.replace(/-/g, "+").replace(/_/g, "/")) : value) as Record<string, unknown> | null;
        expires = data && typeof data === "object" ? data.expires ?? data.expiresAt ?? data.expires_at ?? data.expiry ?? data.exp : undefined;
      } catch { continue; }
      const at = typeof expires === "number" ? (expires < 1e11 ? expires * 1_000 : expires) : typeof expires === "string" ? Date.parse(expires) : Number.NaN;
      if (at > 9e11 && at < Date.now()) found("expired", `${name} "${key.slice(0, 60)}" expired on ${new Date(at).toISOString().slice(0, 10)} but is still kept`);
    }
  }
}

interface LongFrame extends PerformanceEntry { blockingDuration?: number; scripts?: Array<{ sourceURL?: string; sourceFunctionName?: string; invoker?: string; duration: number }> }
async function freezes(found: (kind: string, message: string) => void): Promise<void> {
  if (!PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) return;
  const entries = await new Promise<LongFrame[]>((resolve) => {
    const observer = new PerformanceObserver((list) => { observer.disconnect(); resolve(list.getEntries() as LongFrame[]); });
    observer.observe({ type: "long-animation-frame", buffered: true });
    setTimeout(() => { observer.disconnect(); resolve([]); }, 120);
  });
  for (const entry of entries.filter(({ duration, startTime, scripts }) => duration >= 300 && (scripts?.some((script) => script.duration >= 250) ?? false) && startTime > 0).sort((a, b) => b.duration - a.duration).slice(0, 3)) {
    const script = [...entry.scripts ?? []].sort((a, b) => b.duration - a.duration)[0];
    found("freeze", `The page froze for ${Math.round(entry.duration)}ms, ${(entry.startTime / 1_000).toFixed(1)}s after it opened${script?.sourceURL ? `, in ${script.sourceFunctionName || script.invoker || "a script"} (${script.sourceURL.split("?")[0]!.slice(-100)})` : ""}`);
  }
}

export async function auditPage(): Promise<string[]> {
  const kinds = new Map<string, string[]>();
  const found = (kind: string, message: string): void => {
    const list = kinds.get(kind) ?? [];
    if (!list.includes(message)) list.push(message);
    kinds.set(kind, list);
  };
  if (!document.body) return [];
  for (const check of [layoutProblems, textProblems, controlProblems, storageProblems]) try { check(found); } catch { /* One odd page must not hide what the other checks see. */ }
  await freezes(found).catch(() => undefined);
  const covered = kinds.get("covered") ?? [];
  if (covered.length > 4) kinds.set("covered", [`${covered.length} controls are covered and cannot be clicked. That is normal while a popup is open; otherwise something invisible lies over the page. The first: ${covered[0]}`]);
  const order = ["offscreen", "value", "covered", "freeze", "image", "contrast", "clipped", "overflow", "expired", "label", "id"];
  return order.flatMap((kind) => { const list = kinds.get(kind) ?? []; return [...list.slice(0, MAX_PER_KIND), ...(list.length > MAX_PER_KIND ? [`…and ${list.length - MAX_PER_KIND} more like the last one`] : [])]; });
}
