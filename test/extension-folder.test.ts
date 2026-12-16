import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { copyExtension, refreshExtension } from "../src/extension-folder.js";

const build = (version: string, name = "Gods Hand"): string => {
  const folder = mkdtempSync(join(tmpdir(), "ext-"));
  mkdirSync(join(folder, "guide"));
  writeFileSync(join(folder, "manifest.json"), JSON.stringify({ name, version }));
  writeFileSync(join(folder, "worker.js"), version);
  writeFileSync(join(folder, "guide", "index.html"), version);
  return folder;
};
const at = (folder: string, file = "worker.js"): string => readFileSync(join(folder, file), "utf8");

it("installs, updates and never goes back", () => {
  const target = join(mkdtempSync(join(tmpdir(), "home-")), "gods-hand-extension");
  refreshExtension(build("0.3.3"), target);
  expect(existsSync(target)).toBe(false);
  expect(copyExtension(build("0.3.3"), target)).toBe("installed");
  expect(copyExtension(build("0.3.3"), target)).toBe("current");
  refreshExtension(build("0.10.0"), target);
  expect([at(target), at(target, "guide/index.html"), JSON.parse(at(target, "manifest.json")).version]).toEqual(["0.10.0", "0.10.0", "0.10.0"]);
  expect(copyExtension(build("0.4.0"), target)).toBe("current");
  expect(at(target)).toBe("0.10.0");
});

it("leaves folders alone that are not its own", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const other = build("1.0.0", "Something else");
  expect(copyExtension(build("2.0.0"), other)).toBe("not ours");
  expect(at(other)).toBe("1.0.0");
  const plain = join(home, "plain"); mkdirSync(plain); writeFileSync(join(plain, "worker.js"), "mine");
  expect(copyExtension(build("2.0.0"), plain)).toBe("not ours");
  expect(at(plain)).toBe("mine");
  const real = build("1.0.0"); const link = join(home, "link"); symlinkSync(real, link);
  expect(copyExtension(build("2.0.0"), link)).toBe("not ours");
  expect(at(real)).toBe("1.0.0");
});
