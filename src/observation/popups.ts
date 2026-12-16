import { separateWords } from "./semantic.js";

const POPUP = "[role=menu], [role=listbox], [role=dialog], [role=alertdialog], dialog[open]";
const ITEM = "[role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=option]";
const CONTROL = "button, a[href], input, select, textarea, [role=button], [role=link]";
const MAX_ITEMS = 24;

export interface OpenedPopup { title?: string; options: string[]; more?: number }

function everything(root: Document | ShadowRoot = document): Element[] {
  return [...root.querySelectorAll("*")].flatMap((element) => (element.shadowRoot ? [element, ...everything(element.shadowRoot)] : [element]));
}

function visible(element: Element): boolean {
  const { width, height } = element.getBoundingClientRect();
  if (width <= 0 || height <= 0) return false;
  return element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? getComputedStyle(element).visibility !== "hidden";
}

function name(element: Element): string {
  const text = element.getAttribute("aria-label") || separateWords(element) || element.getAttribute("placeholder") || element.getAttribute("title") || "";
  return text.replace(/\s+/g, " ").trim().slice(0, 60);
}

/** The state of a choice, in a word, or nothing for a control that has none. */
export function choiceState(element: Element): string | undefined {
  const value = element.getAttribute("aria-checked") ?? element.getAttribute("aria-selected") ?? element.getAttribute("aria-pressed")
    ?? (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type) ? String(element.checked) : null);
  return value === "true" ? "selected" : value === "false" ? "not selected" : undefined;
}

function read(popup: Element): OpenedPopup | undefined {
  const items = [...popup.querySelectorAll(ITEM)].filter(visible);
  const shown = items.length ? items : [...popup.querySelectorAll(CONTROL)].filter(visible);
  const options = shown.map((item) => {
    const label = name(item);
    return label && `${label}${choiceState(item) === "selected" ? " (selected)" : item.getAttribute("aria-disabled") === "true" ? " (disabled)" : ""}`;
  }).filter(Boolean);
  if (options.length === 0) return undefined;
  const labelled = popup.getAttribute("aria-labelledby");
  const title = popup.getAttribute("aria-label") || (labelled && document.getElementById(labelled.split(/\s+/)[0]!)?.textContent) || popup.querySelector("h1, h2, h3, [role=heading]")?.textContent || "";
  return { ...(title.trim() ? { title: title.replace(/\s+/g, " ").trim().slice(0, 80) } : {}), options: options.slice(0, MAX_ITEMS), ...(options.length > MAX_ITEMS ? { more: options.length - MAX_ITEMS } : {}) };
}

function current(): Map<Element, OpenedPopup> {
  const open = new Map<Element, OpenedPopup>();
  for (const element of everything()) {
    if (!element.matches(POPUP) || !visible(element)) continue;
    const popup = read(element);
    if (popup) open.set(element, popup);
  }
  // A menu inside a dialog is reported once, as the menu.
  for (const outer of [...open.keys()]) for (const inner of open.keys()) if (outer !== inner && outer.contains(inner)) { open.delete(outer); break; }
  return open;
}

/**
 * Tells what a click opened, so the next choice can be made without looking again.
 * Menus that were already there, such as a site's navigation, are left out.
 */
export class PopupWatch {
  private before = new Map<Element, string>();
  private clicked: Element | null = null;

  public mark(clicked: Element | null): void {
    this.clicked = clicked?.closest(`${ITEM}, ${CONTROL}, [role=tab], [role=switch], [role=checkbox], [role=radio]`) ?? null;
    this.before = new Map([...current()].map(([element, popup]) => [element, JSON.stringify(popup)]));
  }

  public async opened(): Promise<{ menuOpened?: OpenedPopup; state?: string }> {
    const read = (): OpenedPopup[] => [...current()].filter(([element, popup]) => this.before.get(element) !== JSON.stringify(popup)).map(([, popup]) => popup);
    let fresh = read();
    // Menus slide in or load; wait for one only where one is to be expected.
    const opensMenus = this.clicked?.matches("[aria-haspopup]:not([aria-haspopup=false]), [aria-expanded], [role=menuitem]") === true;
    for (const until = Date.now() + 800; opensMenus && fresh.length === 0 && Date.now() < until;) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      fresh = read();
    }
    const state = this.clicked?.isConnected ? choiceState(this.clicked) : undefined;
    // The last one in the page is drawn on top.
    return { ...(fresh.length ? { menuOpened: fresh.at(-1)! } : {}), ...(state ? { state } : {}) };
  }
}
