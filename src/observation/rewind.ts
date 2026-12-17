/** One thing that happened on a page, in plain words. */
export interface Moment { at: number; kind: "click" | "type" | "key" | "page" | "request" | "answer" | "failed" | "error" | "warning" | "shown"; what: string }

export const KEEP_MS = 120_000;
export const KEEP_MOMENTS = 500;

export function trim(moments: Moment[], now: number): Moment[] {
  return moments.filter(({ at }) => now - at <= KEEP_MS).slice(-KEEP_MOMENTS);
}

const VERB: Partial<Record<Moment["kind"], string>> = { click: "Clicked", type: "Typed in", key: "Pressed", shown: "The page showed:", error: "ERROR", failed: "FAILED", warning: "Warning" };

/** The story of the last seconds, and what went wrong after the last thing done, with what led to it. */
export function tellStory(moments: Moment[], seconds: number, now: number): { timeline: string[]; problem?: string; before?: string[]; more?: string } {
  const recent = moments.filter(({ at }) => now - at <= seconds * 1_000).sort((a, b) => a.at - b.at);
  const joined: Array<Moment & { times: number }> = [];
  for (const moment of recent) {
    const last = joined.at(-1);
    if (last && last.kind === moment.kind && last.what === moment.what && moment.at - last.at < 5_000) { last.times += 1; continue; }
    joined.push({ ...moment, times: 1 });
  }
  const line = ({ at, kind, what, times }: Moment & { times: number }): string => `${((at - now) / 1_000).toFixed(1)}s ${VERB[kind] ? `${VERB[kind]} ` : ""}${what}${times > 1 ? ` (${times} times)` : ""}`;
  const bad = ({ kind }: Moment): boolean => kind === "error" || kind === "failed";
  // An error from while the page was starting is rarely what the user means by "it just broke".
  const lastBad = joined.map(bad).lastIndexOf(true);
  const act = joined.slice(0, Math.max(0, lastBad)).map(({ kind }) => ["click", "type", "key"].includes(kind)).lastIndexOf(true);
  const wrong = lastBad < 0 ? -1 : joined.findIndex((moment, index) => index > act && bad(moment));
  const acts = wrong < 0 ? [] : joined.slice(0, wrong).filter(({ kind }) => ["click", "type", "key", "page", "request"].includes(kind)).slice(-4);
  return {
    timeline: joined.slice(-120).map(line),
    ...(wrong < 0 ? {} : { problem: line(joined[wrong]!), before: acts.map(line) }),
    ...(joined.length > 120 ? { more: `${joined.length - 120} earlier moments are left out. Ask for fewer seconds` } : {}),
  };
}
