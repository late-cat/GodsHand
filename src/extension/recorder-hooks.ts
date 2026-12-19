/**
 * Runs inside the page itself, on localhost and on tabs where the user asked for it, and
 * passes on what only the page can see: its requests, errors and console warnings.
 * It changes nothing: every original function still does the work and returns its own result.
 */
import { readJson, saysItFailed } from "../observation/soft-failure.js";

const DONE = Symbol.for("gods-hand.recorder-hooks");
const target = window as unknown as Record<symbol, boolean>;

if (!target[DONE]) {
  Object.defineProperty(target, DONE, { value: true });
  const tell = (kind: string, what: string): void => {
    try { document.dispatchEvent(new CustomEvent("gods-hand-recorder", { detail: JSON.stringify({ kind, what: what.slice(0, 600) }) })); } catch { /* The page goes on either way. */ }
  };
  const words = (value: unknown): string => {
    if (value instanceof Error) return `${value.name}: ${value.message}${/\n\s+at (.+)/.exec(value.stack ?? "")?.[1] ? ` at ${/\n\s+at (.+)/.exec(value.stack ?? "")![1]}` : ""}`;
    if (typeof value === "string") return value;
    try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
  };
  const path = (url: string): string => { try { const at = new URL(url, location.href); return at.origin === location.origin ? at.pathname + at.search : at.href; } catch { return url; } };

  window.addEventListener("error", (event) => {
    if (event.error || event.message) tell("error", `${event.error ? words(event.error) : event.message}${event.filename ? ` (${path(event.filename)}:${event.lineno})` : ""}`);
    else if (event.target instanceof HTMLElement) tell("error", `Could not load ${path((event.target as HTMLImageElement).src || (event.target as unknown as HTMLLinkElement).href || "a file")}`);
  }, true);
  window.addEventListener("unhandledrejection", (event) => tell("error", `Unhandled rejection: ${words(event.reason)}`));
  for (const level of ["error", "warn"] as const) {
    const original = console[level];
    console[level] = function (this: unknown, ...args: unknown[]) { tell(level === "error" ? "error" : "warning", `console.${level}: ${args.map(words).join(" ")}`); return original.apply(this, args); };
  }

  /** The beginning of an answer, from a copy. A long or endless one is let go after 20 KB. */
  const start = async (copy: Response): Promise<string> => {
    const reader = copy.body?.getReader();
    if (!reader) return "";
    const decoder = new TextDecoder();
    let text = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return text + decoder.decode();
        text += decoder.decode(value, { stream: true });
        if (text.length > 20_000) { void reader.cancel(); return ""; }
      }
    } catch { return ""; }
  };
  const fetched = window.fetch;
  window.fetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
    const started = Date.now();
    const [input, init] = args;
    const name = `${(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()} ${path(input instanceof Request ? input.url : String(input))}`;
    tell("request", name);
    const answer = fetched.apply(this as Window, args);
    answer.then(async (response) => {
      const line = `${name} answered ${response.status} after ${Date.now() - started}ms`;
      if (response.ok || response.type === "opaque") {
        // "200 OK" with an answer that says it failed. Only small JSON answers are read, on a copy.
        const said = /json/i.test(response.headers.get("content-type") ?? "") && Number(response.headers.get("content-length") ?? 0) < 20_000 ? saysItFailed(readJson(await start(response.clone()))) : undefined;
        tell(said === undefined ? "answer" : "failed", said === undefined ? line : `${line}, but its answer says it failed: ${said}`);
        return;
      }
      const body = await response.clone().text().catch(() => "");
      tell("failed", `${line}${body ? `: ${body.replace(/\s+/g, " ").slice(0, 300)}` : ""}`);
    }, (error: unknown) => tell((error as { name?: string })?.name === "AbortError" ? "answer" : "failed", `${name} failed after ${Date.now() - started}ms: ${words(error).split(" at ")[0]}`)).catch(() => undefined);
    return answer;
  } as typeof fetch;

  const { open, send } = XMLHttpRequest.prototype;
  const names = new WeakMap<XMLHttpRequest, string>();
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    names.set(this, `${method.toUpperCase()} ${path(String(url))}`);
    return (open as (...all: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof open;
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body) {
    const name = names.get(this) ?? "request";
    const started = Date.now();
    tell("request", name);
    this.addEventListener("loadend", () => {
      const line = this.status === 0 ? `${name} failed after ${Date.now() - started}ms` : `${name} answered ${this.status} after ${Date.now() - started}ms`;
      let said: string | undefined;
      try { if (this.status >= 200 && this.status < 300) said = saysItFailed(this.responseType === "json" ? this.response : this.responseType === "" || this.responseType === "text" ? readJson(this.responseText) : undefined); } catch { /* Not readable as text. */ }
      tell(this.status >= 400 || this.status === 0 || said !== undefined ? "failed" : "answer", said === undefined ? line : `${line}, but its answer says it failed: ${said}`);
    });
    return send.call(this, body);
  };
  for (const method of ["pushState", "replaceState"] as const) {
    const original = history[method];
    history[method] = function (this: History, ...args) {
      const before = location.href;
      original.apply(this, args);
      if (location.href !== before) tell("page", `Went to ${path(location.href)}`);
    };
  }
}
