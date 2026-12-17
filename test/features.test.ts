import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { addStep } from "../src/extension/recorder-host.js";
import { returnTo } from "../src/front.js";
import { notifyCommand } from "../src/notify.js";
import { tellStory, type Moment } from "../src/observation/rewind.js";
import { planTrials, problemsIn, readControls } from "../src/phase5/stress.js";
import { Tasks } from "../src/phase5/tasks.js";
import { Watches } from "../src/phase5/watch.js";

describe("rewind", () => {
  it("names what broke after the last thing done, and what led to it", () => {
    const now = 100_000;
    const moments: Moment[] = [{ at: now - 90_000, kind: "click", what: '"Old"' }, { at: now - 20_000, kind: "error", what: "startup" }, { at: now - 5_000, kind: "click", what: '"Pay"' }, { at: now - 4_900, kind: "request", what: "POST /pay" }, { at: now - 4_000, kind: "failed", what: "POST /pay answered 502" }, { at: now - 3_900, kind: "error", what: "x" }, { at: now - 3_800, kind: "error", what: "x" }];
    const story = tellStory(moments, 30, now);
    expect(story.problem).toBe("-4.0s FAILED POST /pay answered 502");
    expect(tellStory([{ at: now - 20_000, kind: "error", what: "startup" }], 30, now).problem).toBe("-20.0s ERROR startup");
    expect(story.before).toEqual(['-5.0s Clicked "Pay"', "-4.9s POST /pay"]);
    expect(story.timeline.at(-1)).toBe("-3.9s ERROR x (2 times)");
    expect(story.timeline.join()).not.toContain("Old");
    expect(tellStory([], 30, now)).toEqual({ timeline: [] });
  });
});

describe("learned tasks", () => {
  it("keeps the final value of a field, and reads back what it saved", () => {
    const typed = addStep(addStep([], { action: "fill", target: "Name", text: "A" }), { action: "fill", target: "Name", text: "Asha" });
    expect(typed).toEqual([{ action: "fill", target: "Name", text: "Asha" }]);
    const file = join(mkdtempSync(join(tmpdir(), "gh-")), "deep/tasks.json");
    const tasks = new Tasks(file);
    expect(tasks.all()).toEqual({});
    tasks.save("Report", "https://x.dev/r", typed);
    tasks.save("report ", "https://x.dev/r2", typed);
    expect(Object.keys(tasks.all())).toEqual(["report"]);
    expect(tasks.get("REPORT").task.startUrl).toBe("https://x.dev/r2");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => tasks.save("Empty", "https://x.dev", [])).toThrow(/No steps/);
    expect(() => tasks.save("Bad", "file:///etc/hosts", typed)).toThrow();
    tasks.forget("report");
    expect(readFileSync(file, "utf8").trim()).toBe("{}");
  });
});

describe("watches", () => {
  const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5)); };
  it("tells once when it happens, and goes on through a passing failure", async () => {
    const answers: Array<() => Record<string, unknown>> = [() => ({ shown: false }), () => { throw Object.assign(new Error("away"), { code: "EXTENSION_NOT_CONNECTED" }); }, () => ({ shown: null }), () => ({ shown: true })];
    const tell = vi.fn(async () => true);
    const watches = new Watches(async () => (answers.shift() ?? (() => ({ shown: true })))(), tell, 5);
    expect(await watches.start({ tabId: 1, text: "Done" })).toMatchObject({ status: "watching" });
    await until(() => tell.mock.calls.length > 0); await new Promise((resolve) => setTimeout(resolve, 30));
    expect(tell.mock.calls).toEqual([["Gods Hand: it happened", "Done"]]);
    expect(watches.list()[0]).toMatchObject({ state: "happened" });
  });
  it("does not take a page that cannot answer for words being gone, and ends with the tab", async () => {
    let calls = 0;
    const tell = vi.fn(async () => true);
    const watches = new Watches(async () => { calls += 1; if (calls === 1) return { shown: true }; if (calls < 4) return { shown: null }; throw Object.assign(new Error("closed"), { code: "TAB_CLOSED" }); }, tell, 5);
    await watches.start({ tabId: 1, text: "Loading", gone: true });
    await until(() => tell.mock.calls.length > 0);
    expect(watches.list()[0]).toMatchObject({ state: "gave up" });
  });
});

describe("trying to break a page", () => {
  it("leaves out what could delete, send or pay, and names that occur twice", () => {
    const controls = readControls('r1 textbox "Email" = "a" @1,2\nr2 button "Save" @3,4\nr3 button "Delete account" @1,1\nr4 button "Edit" @1,1\nr5 button "Edit" @2,2\nr6 button "Off" [disabled] @1,1\nbroken line');
    const { trials, skipped } = planTrials(controls, false);
    const steps = JSON.stringify(trials.map(({ steps: s }) => s));
    expect(steps).toContain("Save"); expect(steps).toContain("5000 letters");
    for (const name of ["Delete account", "Edit", "Off"]) expect(steps).not.toContain(name);
    expect(skipped).toEqual(["Delete account"]);
    expect(JSON.stringify(planTrials(controls, true).trials)).toContain("Delete account");
  });
  it("does not blame a page for refusing bad input or for having no network", () => {
    const report = { issues: [{ kind: "network", level: "error", message: "HTTP 422", request: { status: 422 } }, { kind: "network", level: "error", message: "HTTP 500", request: { status: 500, url: "/x" } }, { kind: "exception", level: "error", message: "Uncaught TypeError: Failed to fetch" }] };
    expect(problemsIn(report).join()).toMatch(/500/); expect(problemsIn(report).join()).not.toMatch(/422/);
    expect(problemsIn(report, "offline")).toEqual([]);
  });
});

describe("staying out of the way", () => {
  it("puts the user's app back only when Chrome took its place", async () => {
    const show = vi.fn(async () => "");
    expect(await returnTo("com.colliderli.iina", async () => "com.google.Chrome", show, 200)).toBe(true);
    expect(show).toHaveBeenCalledExactlyOnceWith("com.colliderli.iina");
    expect(await returnTo("com.colliderli.iina", async () => "com.colliderli.iina", show, 150)).toBe(false);
    expect(await returnTo("com.google.Chrome", async () => "com.google.Chrome", show, 150)).toBe(false);
    expect(await returnTo(undefined, async () => "com.google.Chrome", show, 150)).toBe(false);
    expect(show).toHaveBeenCalledTimes(1);
  });
  it("never places words from a page inside a script", () => {
    const hostile = '" & do shell script "rm -rf ~';
    for (const os of ["darwin", "win32", "linux"] as const) { const { args } = notifyCommand("t", hostile, os); expect(args.filter((arg) => arg.includes("rm -rf") && arg !== hostile)).toEqual([]); }
    expect(notifyCommand("t", hostile, "linux").args[0]).toBe("--");
  });
});
