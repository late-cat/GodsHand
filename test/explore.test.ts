import { expect, it } from "vitest";
import { matcher, Reader } from "../src/phase5/explore.js";

it("matches whole words and phrases in any case", () => {
  const find = matcher(["AI", "machine learning", "C++"]);
  expect(find("Is ai taking over?")).toBe("AI");
  expect(find("two AIs met")).toBe("AI");
  expect(find("I sent an email about rain")).toBeUndefined();
  expect(find("Machine  Learning at work")).toBe("machine learning");
  expect(find("All about 𝐀𝐈 today")).toBe("AI");
  expect(find("written in C++ today")).toBe("C++");
});

const post = (name: string, title: string, ...body: string[]): string => [name, title, "2h • Edited", ...body, "Like", "1,204"].join("\n");
const page = (...posts: string[]): string => posts.join("\n-----\n");

it("returns each matching post once and whole, without adverts or job titles", () => {
  const reader = new Reader();
  const asha = post("Asha Rao", "Engineer at a shop", "Why I stopped using AI for code reviews", "The AI kept agreeing with everything I said.");
  const ben = post("Ben", "Senior AI Engineer at Example", "A long post about gardening in the winter months");
  const advert = ["Example Corp", "Promoted", "Our AI platform makes everything faster for everybody"].join("\n");
  expect(reader.add(page(asha, ben, advert))).toBeGreaterThan(8);
  expect(reader.add(page(asha, ben, advert))).toBe(0);
  const { found, adverts, anchor } = reader.search(matcher(["AI"]), 5);
  expect(found.map(({ text }) => text.split("\n")[0])).toEqual(["Asha Rao"]);
  expect(found[0]!.text).toContain("kept agreeing");
  expect(found[0]!.text).not.toContain("1,204");
  expect(adverts).toBe(1);
  expect(anchor).toBe("Why I stopped using AI for code reviews");
});

it("falls back to passages on a page without posts", () => {
  const reader = new Reader();
  reader.add("Guide\nChapter one\nThis part explains how the AI model was trained\nEnd");
  expect(reader.search(matcher(["AI"]), 5).found[0]!.text).toContain("Chapter one");
});

it("keeps a post of short lines once", () => {
  const reader = new Reader();
  const seen = page("@sam\n2 weeks ago\n1B guysssss", post("Ben", "Gardener", "A long post about gardening in the winter months"));
  reader.add(seen);
  expect(reader.add(seen)).toBe(0);
  expect(reader.text.match(/1B guysssss/g)).toHaveLength(1);
});
