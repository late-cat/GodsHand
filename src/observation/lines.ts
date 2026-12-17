const LIMIT = 12_000;
/** Minified JSON and some logs are one endless line, so a match there is shown with its surroundings only. */
const LONG_LINE = 600;
const AROUND = 200;

export interface Picked { text: string; lines: number; matches?: number; more?: string }

/** The part of a long text that was asked for: lines with some words, the end, or else the beginning. */
export function pickLines(source: string, options: { find?: string | undefined; tail?: number | undefined }): Picked {
  const all = source.split("\n");
  const { find, tail } = options;
  if (find !== undefined) {
    const wanted = find.replace(/\s+/g, " ").trim().toLowerCase();
    const hits: string[] = [];
    all.forEach((line, index) => {
      const lower = line.toLowerCase();
      if (!wanted || !lower.includes(wanted)) return;
      if (line.length <= LONG_LINE) { hits.push(`${index + 1}: ${line}`); return; }
      for (let at = lower.indexOf(wanted), past = 0; at >= 0; at = lower.indexOf(wanted, past)) {
        past = Math.min(line.length, at + wanted.length + AROUND);
        const from = Math.max(0, at - AROUND);
        hits.push(`${index + 1}: ${from > 0 ? "…" : ""}${line.slice(from, past)}${past < line.length ? "…" : ""}`);
      }
    });
    const shown = tail === undefined ? hits.slice(0, 60) : hits.slice(-tail);
    const { text, cut } = fit(shown, tail !== undefined);
    return { text, lines: all.length, matches: hits.length, ...(cut || shown.length < hits.length ? { more: tail === undefined ? "Only the first matches are shown. Use more exact words, or tail for the last ones" : "Only the last matches are shown" } : {}) };
  }
  if (tail !== undefined) {
    const { text, cut } = fit(all.slice(-tail), true);
    return { text, lines: all.length, ...(cut ? { more: "Cut to the newest part. Use find for something further up" } : {}) };
  }
  return { text: source.slice(0, LIMIT), lines: all.length, ...(source.length > LIMIT ? { more: `Only the first ${LIMIT} of ${source.length} characters. Use find, or tail for the end` } : {}) };
}

function fit(lines: string[], keepEnd: boolean): { text: string; cut: boolean } {
  const text = lines.join("\n");
  return text.length <= LIMIT ? { text, cut: false } : { text: keepEnd ? text.slice(-LIMIT) : text.slice(0, LIMIT), cut: true };
}
