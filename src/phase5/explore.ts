/** Whole words only, so "AI" does not match "email". Phrases and other scripts work too. */
export function matcher(words: string[]): (text: string) => string | undefined {
  const tests = words.map((word) => word.trim()).filter(Boolean).map((word) => ({ word,
    test: new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}(?:s|es)?(?![\\p{L}\\p{N}])`, "iu") }));
  // People write "𝐀𝐈" in fancy letters to stand out; plain ones are the same word.
  return (text) => { const plain = text.normalize("NFKC"); return tests.find(({ test }) => test.test(plain))?.word; };
}

/** Marks the gap between two posts in the text of a page. */
const BREAK = "-----";
const BUTTONS = /^(like|comment|repost|send|share|save|follow|reply|subscribe|connect|(…|\.{3})?\s*(see |show )?(more|less)|load more comments|[\d.,]+[km]?( (comments?|reposts?|replies|likes|reactions|views))?|•.{0,6}|.)$/i;
const ADVERT = /^(promoted|sponsored|ad|advertisement|anzeige|publicité|प्रायोजित)( by .*| ·.*)?$/i;
/** "8h", "2d • Edited": what comes before it is who wrote the post, not what it says. */
const POSTED = /^\d+\s?(s|m|min|h|hr|d|w|mo|y|yr)s?\b(\s*[•·].*)?$/i;

interface Card { lines: string[]; grouped: boolean }

/** Collects the posts of a page while it is scrolled. A post seen twice is kept once. */
export class Reader {
  private readonly cards: Card[] = [];
  private readonly owner = new Map<string, Card>();
  private readonly short = new Set<string>();

  /** Returns how many new lines there were. */
  public add(text: string): number {
    const grouped = text.includes(`\n${BREAK}\n`);
    let fresh = 0;
    for (const part of text.split(`\n${BREAK}\n`)) {
      const lines = part.split("\n").map((line) => line.trim()).filter((line) => line && !/^\[(From the top of the screen|Inside an embedded frame)/.test(line));
      const known = lines.map((line) => (line.length >= 25 ? this.owner.get(line) : undefined)).find(Boolean);
      // A post of short lines only, such as "@sam, 2w ago, 1B!!", is known by all of them together.
      const whole = lines.join("\n");
      if (!known && grouped && this.short.has(whole)) continue;
      if (grouped && lines.every((line) => line.length < 25)) this.short.add(whole);
      const card = known ?? { lines: [], grouped };
      for (const line of lines) {
        // Short lines such as "Like" repeat everywhere; long ones belong to one post.
        if (card.lines.includes(line) || (line.length >= 25 && this.owner.has(line))) continue;
        if (line.length >= 25) this.owner.set(line, card);
        card.lines.push(line);
        if (line.length >= 2) fresh += 1;
      }
      if (!known && card.lines.length > 0) this.cards.push(card);
    }
    return fresh;
  }

  public get text(): string {
    return this.cards.map(({ lines }) => lines.filter((line) => !BUTTONS.test(line)).join("\n")).filter(Boolean).join("\n\n");
  }

  public search(find: (text: string) => string | undefined, limit: number): { found: Array<{ matched: string; text: string }>; adverts: number; anchor?: string } {
    const found: Array<{ matched: string; text: string }> = [];
    let adverts = 0;
    let anchor: string | undefined;
    for (const { lines, grouped } of this.cards) {
      const words = lines.filter((line) => !BUTTONS.test(line));
      const posted = words.slice(0, 10).findIndex((line) => POSTED.test(line));
      const hits = words.flatMap((line, index) => { const matched = index > posted && line.length >= (grouped ? 8 : 25) ? find(line) : undefined; return matched ? [{ index, matched, line }] : []; });
      if (hits.length === 0) continue;
      if (grouped && lines.slice(0, 12).some((line) => ADVERT.test(line))) { adverts += 1; continue; }
      anchor ??= hits[0]!.line.slice(0, 60);
      if (grouped) found.push({ matched: hits[0]!.matched, text: words.join("\n").slice(0, 700) });
      else for (const { index, matched } of hits) found.push({ matched, text: words.slice(Math.max(0, index - 3), index + 2).join("\n").slice(0, 600) });
      if (found.length >= limit) break;
    }
    return { found: found.slice(0, limit), adverts, ...(anchor === undefined ? {} : { anchor }) };
  }
}
