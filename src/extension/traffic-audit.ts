/** One finished request, kept only to compare it with others. */
export interface Exchange { method: string; url: string; startedAt: number; endedAt: number; status?: number; caller?: string; type?: string }

/** Statistics are sent in bursts on purpose. */
const COUNTERS = /[/._-](track(ing)?|beacon|metrics?|collect|telemetry|events?|logs?|logger|stats?|analytics|viewed|impressions?|pixel|rum|vitals|pong|ping|batch|graphql|gql|csp|report(s|ing)?|\d+)([/?._-]|$)/i;

const shape = (url: string): string => {
  try {
    const { origin, pathname } = new URL(url);
    return origin + pathname.replace(/\/(\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24})(?=\/|$)/gi, "/:id");
  } catch { return url; }
};
const short = (url: string): string => { try { const { pathname, search } = new URL(url); return (pathname + search).slice(0, 80); } catch { return url.slice(0, 80); } };
const from = (caller: string | undefined): string => (caller ? `. Sent from ${caller}` : "");

/** What single requests cannot show: each one succeeded, yet together they are wrong. */
/** Only what the page's own code asked its own servers for; the rest is nothing its author can fix. */
export function auditTraffic(exchanges: readonly Exchange[], own: (url: string) => boolean = () => true): string[] {
  const found: string[] = [];
  const sorted = exchanges.filter(({ url, type }) => own(url) && (type === undefined || ["Fetch", "XHR"].includes(type))).sort((a, b) => a.startedAt - b.startedAt);

  const twice = new Map<string, { count: number; first: Exchange }>();
  for (const [index, one] of sorted.entries()) {
    if (["GET", "HEAD", "OPTIONS"].includes(one.method) || one.type === "Ping" || COUNTERS.test(one.url)) continue;
    const copies = sorted.slice(index + 1).filter((other) => other.method === one.method && other.url === one.url && other.startedAt - one.startedAt < 250);
    if (copies.length > 0 && !twice.has(`${one.method} ${one.url}`)) twice.set(`${one.method} ${one.url}`, { count: copies.length + 1, first: one });
  }
  for (const { count, first } of twice.values()) found.push(`${first.method} ${short(first.url)} was sent ${count} times at once. One click may save, order or pay twice; often the handler is attached more than once${from(first.caller)}`);

  for (const [index, older] of sorted.entries()) {
    if (older.method !== "GET" || !older.url.includes("?") || /[?&]_rsc=/.test(older.url)) continue;
    const newer = sorted.slice(index + 1).filter((other) => other.method === "GET" && other.url !== older.url && shape(other.url) === shape(older.url) && other.caller === older.caller && other.startedAt < older.endedAt && other.endedAt < older.endedAt).at(-1);
    if (newer) { found.push(`Answers arrived in the wrong order: ${short(older.url)} was asked before ${short(newer.url)} but answered after it, so the page may show the old answer. Cancel the earlier request, or ignore late answers${from(older.caller)}`); break; }
  }

  const groups = new Map<string, Exchange[]>();
  for (const one of sorted) if (one.method === "GET" && shape(one.url).includes("/:id")) groups.set(shape(one.url), [...groups.get(shape(one.url)) ?? [], one]);
  for (const [address, list] of groups) {
    const close = list.filter((one, index) => index === 0 || one.startedAt - list[index - 1]!.endedAt < 100);
    if (close.length < 8) continue;
    const queued = close.every((one, index) => index === 0 || one.startedAt >= close[index - 1]!.endedAt - 5);
    found.push(`${close.length} separate requests for ${short(address)}${queued ? ", each waiting for the one before" : ""}, taking ${close.at(-1)!.endedAt - close[0]!.startedAt}ms together. One request for the whole list would be faster${from(close[0]!.caller)}`);
  }
  return found;
}
