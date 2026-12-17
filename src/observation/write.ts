import { pickLines, type Picked } from "./lines.js";
import { redactPlainSecrets, redactSecrets } from "./redaction.js";

const TAGS = new Set("H1 H2 H3 H4 H5 H6 P BR HR B STRONG I EM U S SPAN DIV UL OL LI A TABLE THEAD TBODY TR TD TH BLOCKQUOTE CODE PRE SUB SUP MARK".split(" "));
const DROPPED = new Set("SCRIPT STYLE IFRAME OBJECT EMBED SVG MATH TEMPLATE LINK META TITLE NOSCRIPT IMG VIDEO AUDIO FORM INPUT BUTTON".split(" "));
const STYLES = ["color", "background-color", "text-align", "font-weight", "font-style", "font-size", "font-family", "text-decoration", "border", "padding"];

const escape = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const inline = (value: string): string => escape(value)
  .replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_match, a?: string, b?: string) => `<b>${a ?? b}</b>`)
  .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, "$1<i>$2</i>")
  .replace(/`([^`]+)`/g, "<code>$1</code>")
  .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');

/** Models are asked for HTML but often answer in Markdown or plain text. */
export function contentToHtml(content: string): string {
  if (/<(h[1-6]|p|div|ul|ol|li|b|strong|i|em|u|span|br|table|a|blockquote)\b[^>]*>/i.test(content)) return content;
  const out: string[] = [];
  let list: "ul" | "ol" | undefined;
  const close = (): void => { if (list) out.push(`</${list}>`); list = undefined; };
  for (const line of content.replace(/\r\n?/g, "\n").split("\n")) {
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const item = /^\s*(?:([-*•])|\d+[.)])\s+(.+)$/.exec(line);
    if (item) {
      const kind = item[1] ? "ul" : "ol";
      if (list !== kind) { close(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline(item[2]!)}</li>`);
      continue;
    }
    close();
    if (heading) out.push(`<h${heading[1]!.length}>${inline(heading[2]!)}</h${heading[1]!.length}>`);
    else if (line.trim()) out.push(`<p>${inline(line.trim())}</p>`);
  }
  close();
  return out.join("");
}

/** The text may originate from a web page, so only formatting gets through: no scripts, handlers or remote files. */
function safeContent(content: string): { html: string; text: string } {
  const parsed = new DOMParser().parseFromString(contentToHtml(content), "text/html");
  const clean = (source: Node, target: Node): void => {
    for (const node of source.childNodes) {
      if (node.nodeType === 3) { target.appendChild(parsed.createTextNode(node.textContent ?? "")); continue; }
      if (node.nodeType !== 1) continue;
      const element = node as HTMLElement;
      if (DROPPED.has(element.tagName.toUpperCase())) continue;
      if (!TAGS.has(element.tagName)) {
        const span = parsed.createElement("span");
        if (element.tagName === "FONT" && element.getAttribute("color")) span.style.color = element.getAttribute("color")!;
        clean(element, span);
        target.appendChild(span);
        continue;
      }
      const copy = parsed.createElement(element.tagName);
      for (const name of STYLES) {
        const value = element.style.getPropertyValue(name);
        if (value && !/url\(|expression/i.test(value)) copy.style.setProperty(name, value);
      }
      const href = element.tagName === "A" ? element.getAttribute("href") ?? "" : "";
      if (/^(https?:|mailto:)/i.test(href)) copy.setAttribute("href", href);
      for (const name of ["colspan", "rowspan"]) if (/^\d{1,2}$/.test(element.getAttribute(name) ?? "")) copy.setAttribute(name, element.getAttribute(name)!);
      clean(element, copy);
      target.appendChild(copy);
    }
  };
  const root = parsed.createElement("div");
  clean(parsed.body, root);
  const lines: string[] = [];
  const read = (node: Node): void => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) lines[lines.length - 1] = (lines.at(-1) ?? "") + child.textContent;
      else {
        const block = /^(H\d|P|DIV|LI|TR|BLOCKQUOTE|PRE|BR|HR)$/.test((child as Element).tagName);
        if (block) lines.push("");
        read(child);
        if (block) lines.push("");
      }
    }
  };
  lines.push("");
  read(root);
  return { html: root.innerHTML, text: lines.map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n") };
}

interface Editor { element: HTMLElement; kind: "google-docs" | "google-other" | "rich" | "plain"; area: number; focused: boolean }
const CODE_EDITOR = ".cm-editor, .CodeMirror, .monaco-editor, .ace_editor, .react-codemirror2";
// These join the first pasted block onto the line the cursor is in, losing its style.
const JOINS_BLOCKS = ".ProseMirror, [data-lexical-editor], .ql-editor, [data-slate-editor], .ck-content, .public-DraftEditor-content";
let editor: Editor | undefined;

function visibleArea(element: Element): number {
  const rect = element.getBoundingClientRect();
  return getComputedStyle(element).visibility === "hidden" ? 0 : rect.width * rect.height;
}

function elements(root: Document | ShadowRoot): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("*")].flatMap((element) => (element.shadowRoot ? [element, ...elements(element.shadowRoot)] : [element]));
}

export const isGoogleDoc = (): boolean => location.hostname === "docs.google.com" && /^\/document\/(u\/\d+\/)?d\//.test(location.pathname);

const editable = (element: Element | null | undefined): element is HTMLElement => element != null && "isContentEditable" in element && (element as HTMLElement).isContentEditable;

function findEditor(): Editor | undefined {
  const google = document.querySelector<HTMLIFrameElement>(".docs-texteventtarget-iframe");
  if (google?.contentDocument) {
    const element = google.contentDocument.querySelector<HTMLElement>("[contenteditable=true]") ?? google.contentDocument.body;
    return { element, kind: isGoogleDoc() ? "google-docs" : "google-other", area: 1e9, focused: true };
  }
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (active instanceof HTMLTextAreaElement && !active.readOnly) return { element: active, kind: "plain", area: visibleArea(active), focused: document.hasFocus() };
  if (editable(active)) {
    while (editable(active.parentElement)) active = active.parentElement;
    return { element: active as HTMLElement, kind: "rich", area: visibleArea(active), focused: document.hasFocus() };
  }
  const candidates: Editor[] = [];
  // Next to a live editor there is often a box with its source code; that is not where prose belongs.
  const size = (element: Element): number => visibleArea(element) * (element.closest(CODE_EDITOR) ? 0.001 : 1);
  for (const element of elements(document)) {
    if (element instanceof HTMLTextAreaElement && !element.readOnly && !element.disabled) candidates.push({ element, kind: "plain", area: size(element), focused: false });
    else if (editable(element) && !editable(element.parentElement)) candidates.push({ element, kind: "rich", area: size(element), focused: false });
    else if (element instanceof HTMLIFrameElement) {
      // Classic editors such as TinyMCE keep the document in a frame of the same site.
      let body: HTMLElement | undefined;
      try { body = element.contentDocument?.body; } catch { /* Another site's frame. */ }
      if (editable(body)) candidates.push({ element: body, kind: "rich", area: visibleArea(element), focused: false });
    }
  }
  const best = candidates.sort((a, b) => b.area - a.area)[0];
  return best && best.area > 0 ? best : undefined;
}

/** Lets the caller compare the editors in every frame of the page. */
export function offerEditor(): { area: number; focused: boolean } {
  const candidate = findEditor();
  return { area: candidate?.area ?? 0, focused: candidate?.focused ?? false };
}

/** Puts the cursor where the text should go. Google editors draw their own cursor, so the caller moves that one with keys. */
export function prepareEditor(where: "end" | "replace" | "cursor"): { kind: Editor["kind"] } {
  editor = findEditor();
  if (!editor) throw Object.assign(new Error("No text editor was found on this page. Click into one first, or name a field with target"), { code: "EDITOR_NOT_FOUND" });
  const { element, kind } = editor;
  element.focus({ preventScroll: kind.startsWith("google") });
  if (where !== "cursor" && kind === "plain") {
    const area = element as HTMLTextAreaElement;
    area.setSelectionRange(where === "replace" ? 0 : area.value.length, area.value.length);
  } else if (where !== "cursor" && kind === "rich") {
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    if (where === "end") range.collapse(false);
    const selection = element.ownerDocument.defaultView!.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return { kind };
}

/** Hands the whole piece over as one paste, which rich editors convert to their own formatting. */
export function insertContent(content: string): { text: string; words: number; lead: string } {
  if (!editor?.element.isConnected) throw Object.assign(new Error("The editor is no longer on the page"), { code: "EDITOR_NOT_FOUND" });
  const { element, kind } = editor;
  const { html, text } = safeContent(content);
  if (!text) throw Object.assign(new Error("content has no text"), { code: "INVALID_INPUT" });
  const view = element.ownerDocument.defaultView!;
  if (kind === "plain") {
    const area = element as HTMLTextAreaElement;
    const lead = area.selectionStart > 0 && !area.value.slice(0, area.selectionStart).endsWith("\n") ? "\n" : "";
    area.focus();
    if (!document.execCommand("insertText", false, lead + text)) {
      area.setRangeText(lead + text, area.selectionStart, area.selectionEnd, "end");
      area.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    }
  } else {
    const data = new DataTransfer();
    const lead = kind === "rich" && element.closest(JOINS_BLOCKS) && element.innerText.trim() !== "" && !element.ownerDocument.defaultView!.getSelection()?.toString() ? "<p><br></p>" : "";
    data.setData("text/html", lead + (kind.startsWith("google") ? fitTables(html) : html));
    data.setData("text/plain", text);
    const Paste = (view as unknown as { ClipboardEvent: typeof ClipboardEvent }).ClipboardEvent;
    const paste = new Paste("paste", { clipboardData: data, bubbles: true, cancelable: true });
    element.dispatchEvent(paste);
    if (!paste.defaultPrevented) {
      if (kind.startsWith("google")) throw Object.assign(new Error("The document did not accept the text. Check that it is open for editing"), { code: "EDIT_REFUSED" });
      element.ownerDocument.execCommand("insertHTML", false, html);
    }
  }
  return { text, words: text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length, lead: text.slice(0, 40) };
}

/**
 * Google Docs makes all columns equally wide unless told otherwise, which breaks words
 * such as "Wednesday" in two. Short cells get the room they need; long ones share the rest.
 */
export function fitTables(html: string, pageWidth = 624): string {
  const page = new DOMParser().parseFromString(html, "text/html");
  for (const table of page.querySelectorAll("table")) {
    const rows = [...table.querySelectorAll("tr")].map((row) => [...row.children] as HTMLElement[]);
    for (const paragraph of table.querySelectorAll<HTMLElement>("p")) if (!paragraph.style.margin) paragraph.style.margin = "0";
    for (const cell of rows.flat()) {
      if (!cell.style.border) cell.style.border = "1px solid #b8c0c8";
      if (!cell.style.padding) cell.style.padding = "6px";
    }
    table.style.borderCollapse = "collapse";
    const count = Math.max(0, ...rows.map((cells) => cells.length));
    if (count < 2 || count > 12 || table.querySelector("col, [colspan]") || rows.flat().some((cell) => cell.style.width)) continue;
    const columns = Array.from({ length: count }, (_, index) => {
      const texts = rows.map((cells) => (cells[index]?.textContent ?? "").replace(/\s+/g, " ").trim());
      const wide = (length: number): number => length * 8.2 + 26;
      // Dates, times and codes read badly when they wrap; sentences may.
      const least = Math.max(40, ...texts.map((text) => wide(text.length <= 18 ? text.length : Math.max(...text.split(" ").map((word) => word.length)))));
      return { least, wish: Math.max(least, ...texts.map((text) => Math.min(wide(text.length), 320))) };
    });
    const least = columns.reduce((sum, column) => sum + column.least, 0);
    const extra = columns.reduce((sum, column) => sum + column.wish - column.least, 0);
    const spare = pageWidth - least;
    const widths = columns.map((column) => Math.floor(spare <= 0 ? column.least * pageWidth / least
      : extra > 0 ? column.least + (column.wish - column.least) * spare / extra : column.least + spare / count));
    const group = page.createElement("colgroup");
    for (const width of widths) { const col = page.createElement("col"); col.setAttribute("width", String(width)); group.append(col); }
    table.prepend(group);
    table.style.width = `${pageWidth}px`;
  }
  return page.body.innerHTML;
}

/** A Google Doc is drawn on a canvas; its plain page, served by the same site, has the words. */
async function googleDocText(): Promise<string | undefined> {
  const base = /^\/document\/(?:u\/\d+\/)?d\/[^/]+/.exec(location.pathname)?.[0];
  if (!base) return undefined;
  const response = await fetch(`${base}/mobilebasic`, { credentials: "include", cache: "no-store" }).catch(() => undefined);
  if (!response?.ok) return undefined;
  const body = (await response.text()).replace(/^[\s\S]*?<body[^>]*>/i, "");
  const inner = new DOMParser().parseFromString(body
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|h\d|li|tr|div)>/gi, "\n"), "text/html");
  return inner.body.textContent ?? "";
}

export async function readText(): Promise<{ text: string; document: boolean; area: number }> {
  return { ...await wholeText(), area: innerWidth * innerHeight };
}

/** Looks through all the text of the page, however far it is scrolled. */
export async function searchText(options: { find?: string | undefined; tail?: number | undefined }): Promise<Picked & { area: number }> {
  const doc = isGoogleDoc() ? await googleDocText() : undefined;
  return { ...pickLines(redactPlainSecrets(tidy(doc ?? document.body?.innerText ?? "")), options), area: innerWidth * innerHeight };
}

const tidy = (value: string): string => redactSecrets(value.replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n").trim());

const ASIDE = "nav, aside, [role=navigation], [role=banner], [role=complementary], [role=contentinfo]";

/** True once the main part of the page has been scrolled away from its start. */
function scrolledAway(): boolean {
  let element = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  for (; element; element = element.parentElement) if (element.scrollTop > 150 && element.scrollHeight > element.clientHeight) return true;
  return scrollY > 150;
}

/**
 * The post, result or comment an element belongs to: the largest box that is one of
 * several stacked alike and is not taller than a few screens.
 */
function cardFinder(): (element: Element) => Element | undefined {
  const cache = new Map<Element, Element | undefined>();
  const stacked = (element: Element): boolean => {
    const { left, width, height } = element.getBoundingClientRect();
    if (width < 200 || height < 40 || height > innerHeight * 3) return false;
    let alike = 0;
    for (const other of element.parentElement?.children ?? []) {
      const box = other.getBoundingClientRect();
      if (other.tagName === element.tagName && box.height >= 40 && Math.abs(box.left - left) < 8 && Math.abs(box.width - width) < 16) alike += 1;
    }
    return alike >= 3;
  };
  const find = (element: Element): Element | undefined => {
    if (element === document.body || !element.parentElement) return undefined;
    if (cache.has(element)) return cache.get(element);
    const card = find(element.parentElement) ?? (element.matches("article, [role=article]") || stacked(element) ? element : undefined);
    cache.set(element, card);
    return card;
  };
  return find;
}

/** Stands between two posts in the text, so they can be told apart again. */
export const CARD_BREAK = "-----";

/**
 * After scrolling, "read the page" means what is on screen and what follows. Starting
 * at the top again would show an agent the first post of a feed however far it went.
 */
function textFromScreen(limit = 5_000): string {
  const pinned = new Map<Element, boolean>();
  const isPinned = (element: Element | null): boolean => {
    if (!element || element === document.body) return false;
    let known = pinned.get(element);
    if (known === undefined) { known = element.matches(ASIDE) || ["fixed", "sticky"].includes(getComputedStyle(element).position) || isPinned(element.parentElement); pinned.set(element, known); }
    return known;
  };
  const block = (element: Element): Element => { let at = element; while (at.parentElement && getComputedStyle(at).display.startsWith("inline")) at = at.parentElement; return at; };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let text = "";
  let last: Element | undefined;
  const cardOf = cardFinder();
  let card: Element | undefined;
  while (text.length < limit && walker.nextNode()) {
    const node = walker.currentNode;
    const parent = node.parentElement;
    if (!parent || !node.textContent?.trim() || ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(parent.tagName)) continue;
    range.selectNodeContents(node);
    const { bottom, width, height } = range.getBoundingClientRect();
    const mine = cardOf(parent);
    // A post that is still partly on screen is given whole.
    if ((bottom <= 0 && !(mine && mine.getBoundingClientRect().bottom > 80)) || width <= 1 || height <= 1 || getComputedStyle(parent).visibility === "hidden" || isPinned(parent)) continue;
    const here = block(parent);
    if (mine !== card) { if (text) text += `\n${CARD_BREAK}\n`; card = mine; last = here; }
    text += (here === last ? "" : "\n") + node.textContent;
    last = here;
  }
  return text;
}

async function wholeText(): Promise<{ text: string; document: boolean }> {
  const doc = isGoogleDoc() ? await googleDocText() : undefined;
  if (doc === undefined && document.body && scrolledAway()) {
    const text = tidy(textFromScreen());
    if (text.length > 40) return { text: `[From the top of the screen down]\n${text}`, document: false };
  }
  return doc === undefined ? { text: tidy(document.body?.innerText ?? ""), document: false } : { text: tidy(doc), document: true };
}

/** Formatting that was sent but that this editor did not keep. */
export function lostFormatting(content: string): string[] {
  if (editor?.kind !== "rich") return [];
  const { html } = safeContent(content);
  const here = editor.element;
  const bold = [...here.querySelectorAll("*")].some((element) => element.childElementCount === 0 && element.textContent?.trim() && Number(getComputedStyle(element).fontWeight) >= 600);
  return [
    /<h[1-6]/i.test(html) && !here.querySelector("h1,h2,h3,h4,h5,h6,[data-content-type=heading]") ? "headings" : "",
    /<(b|strong)\b/i.test(html) && !bold ? "bold" : "",
    /<li/i.test(html) && !here.querySelector("li,[data-content-type*=ListItem],[data-list]") ? "lists" : "",
  ].filter(Boolean);
}

/** Editors made of many blocks put new text outside the block that took the paste, so fall back to the page. */
export async function editorText(content = ""): Promise<string> {
  if (!editor) return "";
  const here = await ownText();
  if (editor.kind !== "rich" || !content) return here;
  const plain = (value: string): string => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return plain(here).includes(plain(safeContent(content).text)) ? here : editor.element.ownerDocument.body.innerText;
}

async function ownText(): Promise<string> {
  if (!editor) return "";
  if (editor.kind === "google-docs") return (await readText()).text;
  return editor.kind === "plain" ? (editor.element as HTMLTextAreaElement).value : editor.kind === "rich" ? editor.element.innerText : "";
}
