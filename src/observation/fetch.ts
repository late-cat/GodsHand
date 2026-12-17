import { pickLines } from "./lines.js";
import { redactPlainSecrets } from "./redaction.js";

const MAX_BYTES = 5 * 1024 * 1024;

function refuse(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

const DOES_SOMETHING = new Set(["logout", "logoff", "signout", "signoff", "delete", "destroy", "remove", "revoke", "unsubscribe", "deactivate", "disable", "terminate", "cancel", "purge", "reset", "approve", "confirm"]);

/** Some sites sign out or delete from a plain link, so an address that names such an act is not read. */
export function namesAnAct(url: URL): string | undefined {
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch { /* Judged as it is written. */ }
  const asked = [...url.searchParams].flatMap(([name, value]) => [name, ...(/^(action|act|do|op|operation|cmd|command|method|_method|task|event)$/i.test(name) ? [value] : [])]);
  for (const part of [...path.split("/"), ...asked]) {
    const words = part.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/).filter(Boolean);
    const found = words.find((word, index) => DOES_SOMETHING.has(word) || DOES_SOMETHING.has(word + (words[index + 1] ?? "")));
    if (found) return part.slice(0, 60);
  }
  return undefined;
}

/**
 * Reads another address of this site as the signed-in user, without leaving the page.
 * Only this site: elsewhere the browser's own rules, and the user's blocked sites, must decide.
 */
export async function fetchHere(address: string, options: { find?: string | undefined; tail?: number | undefined }, signal: AbortSignal): Promise<Record<string, unknown>> {
  let url: URL;
  try { url = new URL(address, location.href); } catch { return refuse("INVALID_INPUT", "url must be an address or a path on this site"); }
  if (url.origin !== location.origin) refuse("OTHER_SITE", `page_fetch reads only ${location.origin}, the site of this tab. Use open_tab for ${url.origin.slice(0, 80)}`);
  const act = namesAnAct(url);
  if (act) refuse("MAY_CHANGE_SOMETHING", `Not read: "${act}" in the address suggests that opening it does something, such as signing out or deleting. If the user asked for exactly that, use the page's own button`);
  let response: Response;
  try { response = await fetch(url, { credentials: "include", cache: "no-store", headers: { accept: "application/json, text/*;q=0.9, */*;q=0.5" }, signal }); }
  catch {
    return signal.aborted ? refuse("FETCH_TIMED_OUT", "The server did not answer in time")
      : refuse("FETCH_FAILED", "The address could not be read. It may lead to a sign-in on another site: open it with navigate to see");
  }
  const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const about = { httpStatus: response.status, contentType: type || "unknown", ...(response.redirected ? { redirectedTo: new URL(response.url).pathname.slice(0, 200) } : {}) };
  if (/^(image|audio|video|font)\/|zip|octet-stream|pdf|wasm/.test(type) && !/svg|xml/.test(type) && !/\.(log|txt|json|csv|md)$/i.test(url.pathname)) {
    void response.body?.cancel();
    return { ...about, note: "This is a file, not text, so its content is not shown" };
  }
  const { text, whole } = await readUpTo(response, MAX_BYTES);
  // A page is easier to read as words than as markup.
  const words = /html/.test(type) ? plainWords(text) : text;
  const picked = pickLines(redactPlainSecrets(words.replace(/\r\n?/g, "\n").trimEnd()), options);
  return { ...about, ...picked, ...(whole ? {} : { incomplete: "Only the first 5 MB were read" }) };
}

async function readUpTo(response: Response, limit: number): Promise<{ text: string; whole: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", whole: true };
  const decoder = new TextDecoder();
  let text = "";
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode(), whole: true };
    text += decoder.decode(value, { stream: true });
    size += value.byteLength;
    if (size >= limit) { void reader.cancel(); return { text, whole: false }; }
  }
}

function plainWords(html: string): string {
  const inner = new DOMParser().parseFromString(html
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|h\d|li|tr|div|section|article|pre)>/gi, "\n"), "text/html");
  return (inner.body.textContent ?? "").replace(/[ \t ]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}
