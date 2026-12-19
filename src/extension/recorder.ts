import { isSensitiveElement, redactPlainSecrets, redactUrl } from "../observation/redaction.js";
import { describeControl, isEditableElement } from "../observation/semantic.js";
import { trim, type Moment } from "../observation/rewind.js";
import { errorPage, pageStatus } from "../observation/problems.js";

/**
 * Remembers the last two minutes of a page, so "what just happened?" has an answer without
 * doing it again. It stays in the page and is read only when an agent asks. While the user
 * shows a task, it also notes each step so the task can be repeated.
 */
export interface LearnedStep { action: "left_click" | "fill" | "select" | "key"; target?: string; within?: string; text?: string; secret?: true }
interface Recorder { alive: () => boolean; learn: (on: boolean) => void }
const KEY = "__godsHandRecorder";
const world = globalThis as unknown as Record<string, Recorder | undefined>;

const CONTROL = "button, a[href], input, select, textarea, summary, label, [role=button], [role=link], [role=tab], [role=option], [role=switch], [role=checkbox], [role=radio], [role^=menuitem], [contenteditable=true], [onclick], [tabindex]";
const squash = (value: string, limit: number): string => redactPlainSecrets(value).replace(/\s+/g, " ").trim().slice(0, limit);

function controlOf(event: Event): Element | undefined {
  const [first] = event.composedPath();
  if (!(first instanceof Element)) return undefined;
  const control = first.closest(CONTROL) ?? first;
  return control instanceof HTMLLabelElement && control.control ? control.control : control;
}

function nameOf(element: Element): string {
  return squash(describeControl(element).name || element.textContent || element.getAttribute("name") || element.id || element.tagName.toLowerCase(), 80);
}

/** Words that set this control apart from others with the same name, such as the title of its card. */
function wordsAround(element: Element, name: string): string | undefined {
  const alike = [...document.querySelectorAll(CONTROL)].filter((other) => other !== element && other.getClientRects().length > 0 && nameOf(other) === name);
  if (alike.length === 0) return undefined;
  for (let box = element.parentElement; box && box !== document.body; box = box.parentElement) {
    if (alike.some((other) => box!.contains(other))) return undefined;
    const title = box.querySelector("h1, h2, h3, h4, h5, h6, [role=heading], legend, th, strong, b")?.textContent;
    const words = squash(title || (box.textContent ?? "").replace(element.textContent ?? "", " "), 60);
    if (words.length > 2) return words;
  }
  return undefined;
}

if (!world[KEY]?.alive()) {
  let moments: Moment[] = [];
  let learning = false;
  let badge: HTMLElement | undefined;
  let enterAt = 0;
  const alive = (): boolean => { try { return chrome.runtime?.id !== undefined; } catch { return false; } };
  const add = (kind: Moment["kind"], what: string): void => { if (what && alive()) moments = trim([...moments, { at: Date.now(), kind, what }], Date.now()); };
  const send = async (message: Record<string, unknown>): Promise<unknown> => { try { return await chrome.runtime.sendMessage(message) as unknown; } catch { return undefined; } };
  const step = (made: LearnedStep): void => { if (learning) void send({ type: "recorder-step", step: made }); };

  function showBadge(): void {
    badge?.remove(); badge = undefined;
    if (!learning || !document.documentElement) return;
    badge = document.createElement("div");
    const inside = badge.attachShadow({ mode: "closed" });
    const note = document.createElement("div");
    note.textContent = "● Gods Hand is watching you do this. Tell your agent when you are done.";
    Object.assign(note.style, { position: "fixed", bottom: "16px", left: "50%", transform: "translateX(-50%)", zIndex: "2147483647", background: "#111", color: "#fff", font: "13px system-ui", padding: "8px 14px", borderRadius: "999px", pointerEvents: "none", boxShadow: "0 2px 12px #0006" });
    inside.append(note);
    document.documentElement.append(badge);
  }
  const learn = (on: boolean): void => { learning = on; if (document.readyState === "loading") addEventListener("DOMContentLoaded", showBadge, { once: true }); else showBadge(); };

  addEventListener("click", (event) => {
    const control = controlOf(event);
    if (!control || !event.isTrusted) return;
    const name = nameOf(control);
    add("click", `"${name}"`);
    // Pressing Enter in a form also "clicks" its button; that is one step, not two.
    if (event.detail === 0 && Date.now() - enterAt < 150) return;
    if (!learning || isEditableElement(control) || control instanceof HTMLSelectElement || control === document.body || control === document.documentElement) return;
    const within = wordsAround(control, name);
    step({ action: "left_click", target: name, ...(within ? { within } : {}) });
  }, true);

  const filled = (field: Element): void => {
    const name = nameOf(field);
    if (field instanceof HTMLSelectElement) { step({ action: "select", target: name, text: field.selectedOptions[0]?.textContent?.trim().slice(0, 200) ?? "" }); return; }
    if (!isEditableElement(field)) return;
    if (isSensitiveElement(field)) { step({ action: "fill", target: name, secret: true }); return; }
    const value = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : (field as HTMLElement).innerText;
    step({ action: "fill", target: name, text: value.slice(0, 4_000) });
  };
  addEventListener("change", (event) => {
    const field = controlOf(event);
    if (!field || !event.isTrusted) return;
    if (field instanceof HTMLSelectElement) add("type", `"${nameOf(field)}": chose "${squash(field.selectedOptions[0]?.textContent ?? "", 60)}"`);
    // How much was typed can explain a fault; what was typed stays private.
    else if (isEditableElement(field)) add("type", `"${nameOf(field)}"${isSensitiveElement(field) ? "" : ` (${(field as HTMLInputElement).value.length} characters)`}`);
    filled(field);
  }, true);
  addEventListener("focusout", (event) => { const field = controlOf(event); if (learning && field instanceof HTMLElement && field.isContentEditable) filled(field); }, true);
  addEventListener("keydown", (event) => {
    if (!event.isTrusted || !["Enter", "Escape"].includes(event.key)) return;
    const field = controlOf(event);
    add("key", `${event.key}${field && isEditableElement(field) ? ` in "${nameOf(field)}"` : ""}`);
    if (event.key !== "Enter" || !(field instanceof HTMLInputElement) || !isEditableElement(field)) return;
    enterAt = Date.now();
    filled(field);
    step({ action: "key", text: "Enter" });
  }, true);
  for (const type of ["popstate", "hashchange"]) addEventListener(type, () => add("page", `Went to ${redactUrl(location.href)}`));
  document.addEventListener("gods-hand-recorder", (event) => {
    // Any script on the page could send this too, so it is only ever text to show.
    try {
      const { kind, what } = JSON.parse(String((event as CustomEvent).detail)) as Moment;
      if (["request", "answer", "failed", "error", "warning", "page"].includes(kind) && typeof what === "string") add(kind, squash(what, 400));
    } catch { /* Not from the hooks. */ }
  });

  // What appears on the page, a few times a second at most.
  const fresh = new Set<string>();
  let due: ReturnType<typeof setTimeout> | undefined;
  // The hard test types a tag that does nothing. If it turns up as a real element, typed text is treated as markup here.
  const reported = new Set<string>();
  const probed = (root: Element | Document): void => {
    for (const element of [...(root instanceof Element && root.matches("[data-gh-probe]") ? [root] : []), ...root.querySelectorAll("[data-gh-probe]")]) {
      const id = (element.getAttribute("data-gh-probe") ?? "").replace(/[^\w-]/g, "").slice(0, 20);
      if (id && !reported.has(id)) { reported.add(id); add("shown", `(the typed text became part of the page as HTML: ${id})`); }
    }
  };
  addEventListener("DOMContentLoaded", () => probed(document), { once: true });
  let restyled = false;
  const watch = new MutationObserver((changes) => {
    for (const { type, target, addedNodes } of changes) {
      // A menu that opens or a switch that flips changes no words, yet something did happen.
      if (type === "attributes") { if (target !== badge && !(target instanceof HTMLElement && target.matches("html, body"))) restyled = true; continue; }
      for (const node of type === "characterData" ? [target] : addedNodes) {
        if (node instanceof Element) probed(node);
        const parent = node.parentElement;
        if (fresh.size >= 6 || !parent || parent.closest("script, style, noscript, template, [contenteditable=true], textarea")) continue;
        // innerText keeps the breaks between blocks, so words of different boxes do not run together.
        const text = node instanceof Element ? (node.matches("script, style, noscript, template") ? "" : (node as HTMLElement).innerText ?? node.textContent ?? "") : (parent.textContent ?? "");
        if (text.trim()) fresh.add(squash(text.slice(0, 1_000), 140));
      }
    }
    due ??= setTimeout(() => { due = undefined; for (const text of fresh) add("shown", text); if (restyled && fresh.size === 0) add("shown", "(a change of state or style, without new words)"); restyled = false; fresh.clear(); }, 250);
  });
  const look = (): void => { watch.observe(document.documentElement, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden", "open", "disabled", "aria-expanded", "aria-checked", "aria-selected", "aria-pressed", "aria-hidden", "data-state"] }); };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", look, { once: true }); else look();

  // The next page picks the story up from here.
  addEventListener("pagehide", () => { void send({ type: "recorder-keep", moments }); });
  // A form that loads a whole new page makes no request the page could see; the status of the page tells.
  const status = pageStatus();
  if (status !== undefined && status >= 400) add("failed", `Opened ${redactUrl(location.href)}, and the server answered ${status}`);
  else add("page", `Opened ${redactUrl(location.href)}`);
  addEventListener("DOMContentLoaded", () => {
    if (status !== undefined && status >= 400) { add("shown", squash(document.querySelector("h1")?.textContent || document.title, 140)); return; }
    const broken = errorPage();
    if (broken) add("error", broken.replace(/^The page shows /, "The page opened with "));
  }, { once: true });
  addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !event.isTrusted) return;
    let where = form.action;
    try { where = new URL(form.action, location.href).pathname; } catch { /* Shown as written. */ }
    const line = `Sent the form: ${(form.method || "get").toUpperCase()} ${squash(where, 200)}`;
    // Apps that send the form themselves stop the browser from doing it; then nothing was sent this way.
    setTimeout(() => { if (!event.defaultPrevented) add("request", line); }, 0);
  }, true);
  void send({ type: "recorder-hello" }).then((known) => {
    const { moments: earlier, learning: on } = (known ?? {}) as { moments?: Moment[]; learning?: boolean };
    if (Array.isArray(earlier)) moments = trim([...earlier, ...moments], Date.now());
    if (on) learn(true);
  });
  chrome.runtime.onMessage.addListener((message: { type?: string; on?: boolean }, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === "recorder-read") respond({ moments });
    if (message?.type === "recorder-learn") {
      // A field still being typed in has not reported its change yet.
      const field = document.activeElement;
      if (learning && message.on === false && field && (isEditableElement(field))) filled(field);
      learn(message.on === true);
      respond({ ok: true });
    }
  });
  world[KEY] = { alive, learn };
}
