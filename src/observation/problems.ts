import { redactSecrets } from "./redaction.js";

export interface PageProblems {
  /** Error text a person would see on the page right now. */
  visibleErrors: Array<{ text: string; element: string; near?: string }>;
  /** Build or crash screens drawn by Vite, Next.js, webpack and similar. */
  overlay?: string;
  /** Nothing is rendered: typical of a crash during startup. */
  blank: boolean;
  /** The page itself is an error: the server refused it, or the app shows its crash screen. */
  errorPage?: string;
  /** Set when nothing more can be done here until someone signs in. */
  signIn?: string;
}

const ERROR_SELECTOR = [
  "[role=alert]", "[role=alertdialog]", "[aria-live=assertive]", "[aria-invalid=true]", "[data-sonner-toast]",
  "[class*=error i]", "[class*=danger i]", "[class*=toast i]", "[class*=invalid i]", "[id*=error i]",
].join(",");
const OVERLAY_SELECTOR = "vite-error-overlay, nextjs-portal, #webpack-dev-server-client-overlay, #react-refresh-overlay, gatsby-fast-refresh, astro-error-overlay, [data-nextjs-dialog]";
const MAX_ERRORS = 15;

function squash(value: string | null | undefined, limit: number): string {
  return redactSecrets((value ?? "").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim()).slice(0, limit);
}

function visible(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const style = getComputedStyle(element);
  return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0.05;
}

function describe(element: Element): string {
  const id = element.id ? `#${element.id}` : "";
  const classes = [...element.classList].slice(0, 3).map((name) => `.${name}`).join("");
  return `${element.tagName.toLowerCase()}${id}${classes}`.slice(0, 120);
}

function overlayText(): string | undefined {
  for (const element of document.querySelectorAll(OVERLAY_SELECTOR)) {
    let source: string | null | undefined;
    if (element instanceof HTMLIFrameElement) {
      try { source = element.contentDocument?.body?.innerText; } catch { /* Cross-origin frame. */ }
    } else if (element.shadowRoot) {
      // textContent would include the overlay's stylesheet.
      source = [...element.shadowRoot.querySelectorAll("*")]
        .filter((child) => child.children.length === 0 && !["STYLE", "SCRIPT"].includes(child.tagName))
        .map((child) => child.textContent?.trim()).filter(Boolean).join("\n");
    } else source = (element as HTMLElement).innerText;
    const text = squash(source, 3_000);
    // Next.js keeps an empty portal (or just its dev badge) mounted on healthy pages.
    if (/error|failed|cannot|unexpected|not defined|unhandled/i.test(text)) return text;
  }
  return undefined;
}

function nearbyControl(element: Element): string | undefined {
  const control = element.closest("form, section, dialog, li, [role=dialog]")?.querySelector("button, [type=submit], [role=button]");
  return control ? squash((control as HTMLElement).innerText || control.getAttribute("aria-label") || control.getAttribute("value"), 60) || undefined : undefined;
}

const SIGN_IN = "This page asks for a sign-in. Unless the user gave test details for it, ask them to sign in on this tab, then go on. Do not enter passwords or codes for them";

/**
 * A page whose whole purpose is signing in. A "Log in" link in the corner of an ordinary
 * page does not count, so it needs a short page and a way to sign in on it.
 */
export function asksToSignIn(): string | undefined {
  const words = document.body?.innerText ?? "";
  if (words.length > 3_000) return undefined;
  const passwords = [...document.querySelectorAll<HTMLInputElement>("input[type=password]")].filter(visible);
  if (passwords.length === 1 && passwords[0]!.autocomplete !== "new-password") return SIGN_IN;
  if (passwords.length > 0) return undefined;
  const says = /^(please )?(log|sign)[ -]?in\b|\b(log|sign)[ -]?in (to|with|required)\b/i;
  const titles = [document.title, ...[...document.querySelectorAll("h1, h2, [role=heading]")].filter(visible).map((element) => element.textContent ?? "")];
  const asks = titles.some((title) => title.trim().length < 90 && says.test(title.trim()));
  const field = [...document.querySelectorAll("input[type=email], input[type=tel], input[autocomplete*=username], input[name*=user i], input[name*=login i]")].some(visible);
  const providers = [...document.querySelectorAll("button, a[href], [role=button]")].some((element) => visible(element) && /\b(continue|log in|sign in) with\b/i.test(element.textContent ?? ""));
  if (asks && (field || providers)) return SIGN_IN;
  // Chat and TV apps show a code for the phone to scan instead of a form.
  const scan = /\bscan\b.{0,60}\b(log|sign)[ -]?in\b|\b(log|sign)[ -]?in\b.{0,60}\bscan\b|\bscan\b.{0,30}\bqr\b/i.test(words.replace(/\s+/g, " "));
  const code = scan && [...document.querySelectorAll("canvas, svg, img")].some((element) => { const { width, height } = element.getBoundingClientRect(); return width >= 100 && Math.abs(width - height) < 12 && visible(element); });
  return code ? SIGN_IN : undefined;
}

const CRASH_WORDS = /\b(something went wrong|unexpected (application )?error|application error|internal server error|an error (has )?occurred|bad gateway|service unavailable|gateway time-?out|this page (could not|can.t) be found|page not found|traceback \(most recent call last\)|whitelabel error page)\b|^cannot (get|post|put|delete) \/|^(404|500|502|503)\b/i;

/** The status the server gave for this very page, where the browser tells. */
export function pageStatus(): number | undefined {
  const [entry] = performance.getEntriesByType("navigation") as Array<PerformanceNavigationTiming & { responseStatus?: number }>;
  return entry?.responseStatus || undefined;
}

/** Crash screens are often a bare <div>, so this reads the words themselves, wherever they are. */
function crashWords(): string | undefined {
  if (!document.body) return undefined;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let count = 0; walker.nextNode() && count < 4_000; count += 1) {
    const words = walker.currentNode.textContent?.trim() ?? "";
    const parent = walker.currentNode.parentElement;
    if (words.length < 3 || words.length > 160 || !CRASH_WORDS.test(words) || !parent || parent.closest("script, style, noscript, template, textarea, [contenteditable=true]") || !visible(parent)) continue;
    // In a long text these are words about errors; alone in their box they are the error.
    if ((parent.textContent?.trim().length ?? 0) <= 200) return squash(words, 160);
  }
  return undefined;
}

/** An error page from the server, or the screen an app shows when a part of it crashed. */
export function errorPage(): string | undefined {
  const status = pageStatus();
  const says = crashWords() ?? (CRASH_WORDS.test(document.title) ? squash(document.title, 160) : undefined);
  if (status !== undefined && status >= 400) return `The server answered ${status} for this page${says ? `: "${says}"` : ""}`;
  return says ? `The page shows "${says}"` : undefined;
}

export function readPageProblems(): PageProblems {
  const visibleErrors: PageProblems["visibleErrors"] = [];
  const reported: Element[] = [];
  for (const element of document.querySelectorAll<HTMLElement>(ERROR_SELECTOR)) {
    if (visibleErrors.length >= MAX_ERRORS) break;
    if (!visible(element) || reported.some((parent) => parent.contains(element))) continue;
    let text: string;
    if (element.matches("input, textarea, select")) {
      const field = element as HTMLInputElement;
      const name = field.labels?.[0]?.innerText || field.getAttribute("aria-label") || field.name || field.id || "field";
      const described = (field.getAttribute("aria-errormessage") ?? field.getAttribute("aria-describedby"))?.split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText).filter(Boolean).join(" ");
      text = squash(`${name}: ${described || field.validationMessage || "marked invalid"}`, 300);
    } else {
      // Page-level wrappers such as <main class="with-error-boundary"> are not messages.
      if (element.innerText.length > 600) continue;
      text = squash(element.innerText, 400);
    }
    if (!text || visibleErrors.some((other) => other.text === text)) continue;
    reported.push(element);
    const near = nearbyControl(element);
    visibleErrors.push({ text, element: describe(element), ...(near === undefined ? {} : { near }) });
  }
  const overlay = overlayText();
  const body = document.body;
  const blank = !body || (squash(body.innerText, 10) === "" && !body.querySelector("img, canvas, svg, video, iframe, input, button"));
  const signIn = asksToSignIn();
  const broken = errorPage();
  return { visibleErrors, ...(overlay === undefined ? {} : { overlay }), ...(broken === undefined ? {} : { errorPage: broken }), ...(signIn === undefined ? {} : { signIn }), blank };
}
