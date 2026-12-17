import { isSensitiveElement, redactSecrets } from "./redaction.js";

const STYLES = ["display", "position", "visibility", "opacity", "pointer-events", "z-index", "overflow", "cursor", "color", "background-color", "font-size", "width", "height", "margin", "padding"];

export function label(element: Element): string {
  const id = element.id ? `#${element.id}` : "";
  return `${element.tagName.toLowerCase()}${id}${[...element.classList].slice(0, 4).map((name) => `.${name}`).join("")}`.slice(0, 160);
}

function markup(element: Element): string {
  const copy = element.cloneNode(true) as Element;
  for (const node of [copy, ...copy.querySelectorAll("*")]) {
    if (isSensitiveElement(node)) node.removeAttribute("value");
    if (["SCRIPT", "STYLE"].includes(node.tagName)) node.textContent = "";
    if (node.tagName === "svg") node.innerHTML = "…";
  }
  const html = redactSecrets(copy.outerHTML.replace(/\s+/g, " "));
  return html.length > 1_500 ? `${html.slice(0, 1_500)}…` : html;
}

export const MARK = "data-gods-hand-target";

/** Reasons a control might not respond, stated as facts rather than guesses. */
export function inspectElement(element: Element): Record<string, unknown> {
  const { top, left, bottom, right } = element.getBoundingClientRect();
  if (top < 0 || left < 0 || bottom > innerHeight || right > innerWidth) element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  // A mark finds this very element from outside, also when something covers it or the page is scrolled.
  const mark = crypto.randomUUID();
  element.setAttribute(MARK, mark);
  setTimeout(() => { if (element.getAttribute(MARK) === mark) element.removeAttribute(MARK); }, 4_000);
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const hit = document.elementFromPoint(center.x, center.y);
  const problems: string[] = [];
  if (rect.width === 0 || rect.height === 0) problems.push("It has no size, so it cannot be clicked");
  if (element.matches(":disabled")) problems.push("It is disabled");
  if (element.getAttribute("aria-disabled") === "true") problems.push("It is marked aria-disabled");
  if (element.closest("[inert]")) problems.push("It is inside an inert region");
  if (style.pointerEvents === "none") problems.push("CSS pointer-events: none makes it ignore clicks");
  if (style.visibility === "hidden" || Number(style.opacity) < 0.05) problems.push("It is invisible");
  if (hit && hit !== element && !element.contains(hit) && !hit.contains(element)) problems.push(`Another element is on top of it and receives the click: ${label(hit)}`);
  const form = (element as HTMLButtonElement).form;
  const invalid = form ? [...form.elements].filter((field) => field.matches(":invalid") && !(field instanceof HTMLFieldSetElement)) as HTMLInputElement[] : [];
  if (form && !form.noValidate && invalid.length > 0 && (element as HTMLButtonElement).type === "submit") {
    problems.push(`The browser will block submitting: ${invalid.slice(0, 5).map((field) => `${field.name || field.id || field.type} (${field.validationMessage})`).join("; ")}`);
  }
  const path: string[] = [];
  for (let node: Element | null = element.parentElement; node && path.length < 6; node = node.parentElement) path.push(label(node));
  return {
    element: label(element), html: markup(element), insideOf: path, problems,
    box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    styles: Object.fromEntries(STYLES.map((name) => [name, style.getPropertyValue(name)])),
    ...(form ? { form: { action: form.getAttribute("action"), method: form.method, invalidFields: invalid.length } } : {}),
    mark,
    // Links, form fields and submit buttons act without any script.
    worksAlone: element.matches("a[href], input, select, textarea, label, summary") || (form != null && (element as HTMLButtonElement).type === "submit"),
  };
}

/** Names and sizes only: stored values are often sessions and personal data. */
export function readStorage(): Record<string, unknown> {
  const list = (get: () => Storage): unknown => {
    try {
      const area = get();
      return Object.keys(area).slice(0, 60).map((key) => `${key.slice(0, 80)} (${area.getItem(key)?.length ?? 0} chars)`);
    } catch { return "blocked"; }
  };
  return {
    localStorage: list(() => localStorage), sessionStorage: list(() => sessionStorage),
    cookies: document.cookie.split(";").map((cookie) => cookie.split("=")[0]!.trim()).filter(Boolean).slice(0, 60),
    note: "Values are withheld. HttpOnly cookies are not listed",
  };
}

export function readPerformance(): Record<string, unknown> {
  const [page] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  const paint = Object.fromEntries(performance.getEntriesByType("paint").map((entry) => [entry.name, Math.round(entry.startTime)]));
  const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  return {
    ...(page ? { firstByteMs: Math.round(page.responseStart), domReadyMs: Math.round(page.domContentLoadedEventEnd), loadedMs: Math.round(page.loadEventEnd) } : {}),
    ...paint, elements: document.querySelectorAll("*").length, resources: resources.length,
    slowest: [...resources].sort((a, b) => b.duration - a.duration).slice(0, 5)
      .map((entry) => `${Math.round(entry.duration)}ms ${Math.round(entry.transferSize / 1024)}KB ${entry.name.split("?")[0]!.slice(-120)}`),
  };
}
