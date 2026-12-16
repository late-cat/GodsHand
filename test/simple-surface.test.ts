import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DebugCapture } from "../src/extension/debug-capture.js";
import { notesToEvents, parseKeys } from "../src/input/computer.js";
import { sequenceStartSchema } from "../src/input/events.js";
import { fitToKeys, heldKeys, parseTune, pitchName, pitchNumber } from "../src/input/tune.js";
import { macCommands, windowsCommands } from "../src/keyboard.js";
import { redactSecrets, redactUrl } from "../src/observation/redaction.js";
import { contentToHtml } from "../src/observation/write.js";
import { localExtensionOrigins, unpackedExtensionOrigin } from "../src/security.js";
import { addToConfig, installSkill, npxCommand, portableSkill, refreshSkill } from "../src/setup.js";

describe("keys", () => {
  it("understands the spellings models use", () => {
    expect(parseKeys("ctrl+shift+P")).toEqual([{ key: "p", modifiers: ["Control", "Shift"] }]);
    expect(parseKeys("Return Page_Down a")).toEqual([{ key: "Enter", modifiers: [] }, { key: "PageDown", modifiers: [] }, { key: "a", modifiers: [] }]);
    expect(parseKeys("cmd++")).toEqual([{ key: "+", modifiers: ["Meta"] }]);
    expect(() => parseKeys("cmd+banana")).toThrow(/banana/);
  });

  it("builds a valid timeline from chords and repeated notes", () => {
    const events = notesToEvents([{ at: 0, hold: 500, key: "q" }, { at: 0, hold: 200, key: "e" }, { at: 300, key: "q" }], () => ({ x: 0, y: 0 }));
    expect(sequenceStartSchema.safeParse({ sequenceId: "s", events }).success).toBe(true);
    expect(events.filter((event) => event.type === "keyUp" && event.key === "q")[0]?.atMs).toBe(290);
  });

  it("never places typed text inside a system script", () => {
    const hostile = '" & do shell script "rm -rf ~" & "\'; Remove-Item C:\\';
    const mac = macCommands({ type: hostile })[0]!;
    expect(mac.args.filter((arg) => arg.includes("rm -rf"))).toEqual([hostile]);
    expect(mac.args.at(-1)).toBe(hostile);
    const windows = windowsCommands({ type: hostile })[0]!;
    expect(windows.args.join(" ")).not.toContain("Remove-Item");
    expect(windows.env).toEqual({ GH_TEXT: hostile });
  });

  it("maps shortcuts to each system", () => {
    expect(macCommands({ keys: "cmd+space" })[0]!.args.join(" ")).toContain("key code 49 using {command down}");
    expect(windowsCommands({ keys: "win+d" })[0]!.args.join(" ")).toMatch(/keybd_event\(91,0,1,.*keybd_event\(68,0,0,/);
  });
});

describe("written music", () => {
  it("reads notes, lengths, chords, rests and a second hand", () => {
    expect([pitchNumber("C4"), pitchNumber("Bb3"), pitchNumber("F♯5"), pitchNumber("H4"), pitchName(61)]).toEqual([60, 58, 78, undefined, "C#4"]);
    const strikes = parseTune(["C4 | D4:0.5 -:1/2 [C4 E4 G4]:2", "C3:4"], 120);
    expect(strikes.map(({ at, midi }) => [at, midi])).toEqual([[0, 48], [0, 60], [500, 62], [1000, 60], [1000, 64], [1000, 67]]);
    expect(strikes.at(-1)!.hold).toBeCloseTo(920);
    expect(() => parseTune(["C4 X9"], 120)).toThrow(/"X9" is not a note/);
    expect(() => parseTune(["C E G"], 120)).toThrow(/Include the octave/);
  });

  it("moves a tune to the octaves a piano has", () => {
    const keys = new Set(Array.from({ length: 24 }, (_, index) => 48 + index));
    const fitted = fitToKeys(parseTune(["C6 D6 E6 C5"], 120), keys);
    expect(fitted).toMatchObject({ octaves: -2, dropped: 0 });
    expect(fitted.strikes.every(({ midi }) => keys.has(midi))).toBe(true);
  });

  it("holds chords together and lets a repeated note go before striking it again", () => {
    const frames = heldKeys(parseTune(["[C4 E4] C4"], 60));
    expect(frames[0]).toEqual({ at: 0, held: [60, 64] });
    const again = frames.findIndex(({ at }) => at === 1000);
    expect(frames[again]!.held).toEqual([60]);
    expect(frames[again - 1]!.held).not.toContain(60);
  });
});

describe("debug capture", () => {
  it("reports a failing request once, with its body and without secrets", async () => {
    const capture = new DebugCapture({ send: async (_tab, method) => (method === "Network.getResponseBody" ? { body: '{"error":"no such column","token":"abc"}' } : {}) });
    await capture.start(1);
    capture.handle(1, "Network.requestWillBeSent", { requestId: "r", type: "Fetch", request: { url: "http://localhost/api?token=abc", method: "POST", postData: '{"password":"hunter2"}' } });
    capture.handle(1, "Network.responseReceived", { requestId: "r", response: { status: 500 } });
    capture.handle(1, "Log.entryAdded", { entry: { source: "network", level: "error", text: "500", networkRequestId: "r" } });
    capture.handle(1, "Network.loadingFinished", { requestId: "r" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const { issues } = capture.read(1) as { issues: Array<{ request: { responseBody: string; sentFields: string[] } }> };
    expect(issues).toHaveLength(1);
    expect(issues[0]!.request.sentFields).toEqual(["password"]);
    expect(issues[0]!.request.responseBody).toContain("no such column");
    expect(JSON.stringify(issues)).not.toMatch(/abc|hunter2/);
  });

  it("groups repeats and hides errors from before a reload", async () => {
    const capture = new DebugCapture({ send: async () => ({}) });
    await capture.start(1);
    const error = { type: "error", args: [{ type: "string", value: "boom" }] };
    capture.handle(1, "Runtime.consoleAPICalled", error);
    capture.handle(1, "Runtime.consoleAPICalled", error);
    expect(capture.read(1)).toMatchObject({ issues: [{ message: "boom", count: 2 }] });
    capture.handle(1, "Runtime.executionContextsCleared", {});
    expect(capture.read(1)).toMatchObject({ issues: [], beforeLastReload: 1 });
  });
});

describe("setup", () => {
  it("derives the ID Chrome gives an unpacked extension", () => {
    expect(unpackedExtensionOrigin(tmpdir())).toMatch(/^chrome-extension:\/\/[a-p]{32}$/);
    expect(unpackedExtensionOrigin("/no/such/folder")).toBeUndefined();
  });

  it("lets an npx copy accept an extension loaded from a checkout", () => {
    const file = join(mkdtempSync(join(tmpdir(), "gh-")), "gods-hand", "local.json");
    expect(localExtensionOrigins(undefined, file)).toEqual([]);
    const own = unpackedExtensionOrigin(tmpdir());
    expect(localExtensionOrigins(tmpdir(), file)).toEqual([own]);
    expect(localExtensionOrigins(undefined, file)).toEqual([own]);
    writeFileSync(file, '["https://evil.example", "chrome-extension://short"]');
    expect(localExtensionOrigins(undefined, file)).toEqual([]);
  });

  it("starts from editors that do not share the terminal's PATH", () => {
    expect(npxCommand("darwin", "/opt/node/bin/node")).toMatchObject({ command: "/opt/node/bin/npx", env: { PATH: expect.stringMatching(/^\/opt\/node\/bin:/) } });
    expect(npxCommand("win32")).toEqual({ command: "cmd", args: ["/c", "npx", "-y", "godshand"] });
  });

  it("gives other editors a skill without Claude Code's syntax", () => {
    const skill = portableSkill(readFileSync("skills/gh/SKILL.md", "utf8"));
    expect(skill).toMatch(/^---\nname: gh\ndescription: .+\n---/);
    expect(skill).not.toMatch(/\$ARGUMENTS|allowed-tools|argument-hint|`\/mcp`/);
  });

  it("updates its own /gh but never one the user edited", () => {
    const folder = mkdtempSync(join(tmpdir(), "gh-"));
    const file = join(folder, "gh", "SKILL.md");
    expect(refreshSkill(folder, "v1")).toBe(false);
    installSkill(folder, "v1");
    expect(refreshSkill(folder, "v2")).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("v2");
    writeFileSync(file, "my own words");
    expect(refreshSkill(folder, "v3")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("my own words");
  });

  it("keeps other servers and refuses files it cannot parse", () => {
    const file = join(mkdtempSync(join(tmpdir(), "gh-")), "mcp.json");
    writeFileSync(file, '{"servers":{"other":{"command":"x"}},"inputs":[]}');
    expect(addToConfig(file, "servers", { command: "node", args: ["a"] })).toBe("added");
    expect(addToConfig(file, "servers", { command: "node", args: ["a"] })).toBe("unchanged");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ servers: { other: { command: "x" }, "gods-hand": { command: "node" } }, inputs: [] });
    writeFileSync(file, '{ // comment\n "servers": {} }');
    expect(() => addToConfig(file, "servers", { command: "node", args: [] })).toThrow();
    expect(readFileSync(file, "utf8")).toContain("// comment");
  });
});

it("turns Markdown into formatting and leaves HTML alone", () => {
  expect(contentToHtml("# Title\n\nSome **bold** and *soft* words\n- one\n- two\n1. first")).toBe("<h1>Title</h1><p>Some <b>bold</b> and <i>soft</i> words</p><ul><li>one</li><li>two</li></ul><ol><li>first</li></ol>");
  expect(contentToHtml("2 < 3 & 5 * 2 * 1")).toBe("<p>2 &lt; 3 &amp; 5 * 2 * 1</p>");
  expect(contentToHtml('<p style="color:red">x</p>')).toBe('<p style="color:red">x</p>');
});

it("redacts credentials from text and addresses", () => {
  expect(redactSecrets("Authorization: Bearer abcdefghijk")).toBe("Authorization: Bearer [redacted]");
  expect(redactUrl("https://u:p@x.dev/cb?code=123&page=2")).toBe("https://x.dev/cb?code=redacted&page=2");
});
