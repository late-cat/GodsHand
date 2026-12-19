/**
 * Browsers run code that a build tool rewrote, so the line in an error is a line of the rewritten
 * file. A source map says which line of the developer's own file it came from.
 */
export interface SourceMap { sources: string[]; lines: Int32Array[] }

const DIGIT = new Map([..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].map((letter, index) => [letter, index]));

/** Each line holds groups of four numbers: column in the built file, then source, line and column in the original. */
export function readSourceMap(json: string): SourceMap | undefined {
  let map: { version?: number; sources?: unknown; sourceRoot?: unknown; mappings?: unknown };
  try { map = JSON.parse(json) as typeof map; } catch { return undefined; }
  if (!Array.isArray(map.sources) || typeof map.mappings !== "string") return undefined;
  const root = typeof map.sourceRoot === "string" && map.sourceRoot ? map.sourceRoot.replace(/\/?$/, "/") : "";
  const lines: Int32Array[] = [];
  let source = 0; let line = 0; let column = 0;
  for (const row of map.mappings.split(";")) {
    const found: number[] = [];
    let built = 0;
    for (const segment of row.split(",")) {
      if (!segment) continue;
      const values: number[] = [];
      let value = 0; let shift = 0;
      for (const letter of segment) {
        const digit = DIGIT.get(letter);
        if (digit === undefined) return undefined;
        value += (digit & 31) << shift;
        if (digit & 32) { shift += 5; continue; }
        values.push(value & 1 ? -(value >> 1) : value >> 1);
        value = 0; shift = 0;
      }
      built += values[0] ?? 0;
      // A segment of one number marks code that came from no source at all.
      if (values.length < 4) continue;
      source += values[1]!; line += values[2]!; column += values[3]!;
      found.push(built, source, line, column);
    }
    lines.push(Int32Array.from(found));
  }
  return { sources: map.sources.map((name) => `${root}${String(name)}`), lines };
}

/** Lines and columns count from 1, as editors and stack traces do. */
export function originalPlace(map: SourceMap, line: number, column: number): { source: string; line: number; column: number } | undefined {
  const row = map.lines[line - 1];
  if (!row || row.length === 0) return undefined;
  let at = 0;
  for (let index = 0; index < row.length; index += 4) { if (row[index]! <= column - 1) at = index; else break; }
  const source = map.sources[row[at + 1]!];
  return source === undefined ? undefined : { source, line: row[at + 2]! + 1, column: row[at + 3]! + 1 };
}

/** The address a built file gives for its map, if it has one. */
export function mapAddress(code: string): string | undefined {
  const end = code.slice(-200_000);
  let found: string | undefined;
  for (const match of end.matchAll(/\/[/*][#@]\s*sourceMappingURL=(\S+?)(?:\s*\*\/)?\s*$/gm)) found = match[1];
  return found;
}

/** A name a person recognises: the path inside their project, without the bundler's own prefixes. */
export function tidySource(source: string, mapUrl: string): string {
  if (/^webpack:\/\//.test(source)) return source.replace(/^webpack:\/\/[^/]*\//, "").replace(/^\.\//, "").split("?")[0]!;
  try {
    const { protocol, pathname } = new URL(source, /^data:/.test(mapUrl) ? "http://x/" : mapUrl);
    return decodeURIComponent(/^https?:$/.test(protocol) || protocol === "file:" ? pathname : source).replace(/^\/(?=src\/|app\/|pages\/|components\/|lib\/)/, "").replace(/^\/@fs/, "");
  } catch { return source; }
}
