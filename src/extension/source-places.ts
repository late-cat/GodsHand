import { mapAddress, originalPlace, readSourceMap, tidySource, type SourceMap } from "../observation/source-map.js";

/** Reads the source maps of the page's own files, so an error can name the line the developer wrote. */
const MAX_CODE = 4 * 1024 * 1024;
const MAX_MAP = 12 * 1024 * 1024;
const known = new Map<string, Promise<{ map: SourceMap; mapUrl: string } | undefined>>();

async function text(url: string, limit: number, signal: AbortSignal): Promise<string | undefined> {
  const response = await fetch(url, { signal, credentials: "omit", cache: "force-cache" });
  if (!response.ok || Number(response.headers.get("content-length") ?? 0) > limit) return undefined;
  const body = await response.text();
  return body.length > limit ? undefined : body;
}

async function load(url: string, signal: AbortSignal): Promise<{ map: SourceMap; mapUrl: string } | undefined> {
  const code = await text(url, MAX_CODE, signal);
  const address = code === undefined ? undefined : mapAddress(code);
  if (!address) return undefined;
  if (address.startsWith("data:")) {
    const comma = address.indexOf(",");
    const body = address.slice(comma + 1);
    const json = /;base64/i.test(address.slice(0, comma)) ? new TextDecoder().decode(Uint8Array.from(atob(body), (letter) => letter.charCodeAt(0))) : decodeURIComponent(body);
    const map = readSourceMap(json);
    return map && { map, mapUrl: url };
  }
  const mapUrl = new URL(address, url).href;
  // A map on another site is none of this page's business.
  if (new URL(mapUrl).origin !== new URL(url).origin) return undefined;
  const json = await text(mapUrl, MAX_MAP, signal);
  const map = json === undefined ? undefined : readSourceMap(json);
  return map && { map, mapUrl };
}

const PLACE = /(https?:\/\/[^\s()'"]+?):(\d+):(\d+)/g;

/**
 * Finds places such as http://localhost:5173/src/app.tsx:49:77 in a text and says where each was
 * written. Only files of the page's own site that are not libraries, and never for longer than a moment.
 */
export async function writtenAt(texts: Array<string | undefined>, pageUrl: string, budgetMs = 1_500): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  let origin: string;
  try { origin = new URL(pageUrl).origin; } catch { return result; }
  const places = new Map<string, { url: string; line: number; column: number }>();
  for (const words of texts) for (const [whole, url, line, column] of (words ?? "").matchAll(PLACE)) {
    if (places.size >= 6 || !url!.startsWith(`${origin}/`) || /\/node_modules\/|\/@vite\/|\/@react-refresh/.test(url!)) continue;
    places.set(whole, { url: url!, line: Number(line), column: Number(column) });
  }
  if (places.size === 0) return result;
  const stop = AbortSignal.timeout(budgetMs);
  await Promise.all([...places].map(async ([whole, { url, line, column }]) => {
    let loading = known.get(url);
    if (!loading) {
      loading = load(url, stop).catch(() => undefined);
      known.set(url, loading);
      if (known.size > 40) known.delete(known.keys().next().value!);
      // A failure may be a timeout: try again next time.
      void loading.then((found) => { if (!found) known.delete(url); });
    }
    const found = await Promise.race([loading, new Promise<undefined>((resolve) => stop.addEventListener("abort", () => resolve(undefined), { once: true }))]);
    const place = found && originalPlace(found.map, line, column);
    if (place && !/node_modules/.test(place.source)) result.set(whole, `${tidySource(place.source, found!.mapUrl)}:${place.line}:${place.column}`);
  }));
  return result;
}
