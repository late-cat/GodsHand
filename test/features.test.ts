import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transformSync } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { mapAddress, originalPlace, readSourceMap, tidySource } from "../src/observation/source-map.js";
import { addStep } from "../src/extension/recorder-host.js";
import { codeAt, findCause } from "../src/cause.js";
import { returnTo } from "../src/front.js";
import { notifyCommand } from "../src/notify.js";
import { tellStory, type Moment } from "../src/observation/rewind.js";
import { INTERNALS, kindOf, planTrials, problemsIn, readControls } from "../src/phase5/stress.js";
import { Tasks } from "../src/phase5/tasks.js";
import { readJson, saysItFailed } from "../src/observation/soft-failure.js";
import { cookieFindings, headerFindings, oldLibraries, privateFields, secretsIn, sortFindings } from "../src/observation/safety.js";
import { Watches } from "../src/phase5/watch.js";
import { OutputKeeper, readServerOutput, troubleIn } from "../src/server-output.js";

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
  it("guards a page: tells when it breaks, once for a burst, and keeps what it caught", async () => {
    const tell = vi.fn(async () => true);
    const answers = [{ now: 100, problems: [] }, { problems: [] }, { problems: [{ at: 150, what: "TypeError: x is undefined" }, { at: 160, what: "FAILED POST /api/save answered 500" }] }, { problems: [{ at: 170, what: "TypeError again" }] }];
    const asked: Array<Record<string, unknown>> = [];
    const watches = new Watches(async (payload) => { asked.push(payload); return answers.shift() ?? { problems: [] }; }, tell, 5);
    expect(await watches.start({ tabId: 3, errors: true })).toMatchObject({ status: "guarding" });
    await until(() => asked.length >= 5);
    expect(tell.mock.calls).toEqual([["Gods Hand: your page just broke", "TypeError: x is undefined (and 1 more)"]]);
    expect(asked[1]).toMatchObject({ problems: true, since: 100 });
    expect(asked[4]).toMatchObject({ since: 170 });
    expect(watches.list()[0]).toMatchObject({ state: "watching", for: "anything that breaks", caught: ["TypeError: x is undefined", "FAILED POST /api/save answered 500", "TypeError again"] });
    expect(watches.stop()).toBe(1);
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
    for (const name of ["Delete account", "Edit"]) expect(steps).not.toContain(name);
    // A button that is switched off is tried only after the form is filled, which is what may switch it on.
    expect(trials.filter(({ steps: s }) => s.join().includes("Off")).every(({ steps: s }) => s[0]!.startsWith("Fill "))).toBe(true);
    expect(skipped).toEqual(["Delete account"]);
    expect(JSON.stringify(planTrials(controls, true).trials)).toContain("Delete account");
    const form = planTrials(readControls('r1 textbox "Email" @1,2\nr2 button "Login" [disabled] @3,4\nr3 button "Help" @5,6'), false).trials.map(({ steps: s }) => s.join(" > "));
    expect(form.filter((steps) => /^Fill "Email" with something that is not an email address > Click "Login"$/.test(steps))).toHaveLength(1);
    expect(form.filter((steps) => /^Fill "Email" with an ordinary value > Click "Login"$/.test(steps))).toHaveLength(1);
    expect(form.some((steps) => steps === 'Click "Login"')).toBe(false);
  });
  it("tests like an expert: the ordinary case first, then one odd value in one field, chosen by the kind of field", () => {
    const { trials } = planTrials(readControls('r1 textbox "Full name" @1,2\nr2 textbox "Email" @1,3\nr3 spinbutton "Quantity" @1,4\nr4 button "Help" @1,5\nr5 button "Save order" @1,6'), true, "77");
    const fills = trials.filter(({ kind }) => kind !== undefined);
    expect(fills[0]).toMatchObject({ kind: "normal", steps: ["Fill every field with an ordinary value", 'Click "Save order"'] });
    expect(fills[0]!.actions.map(({ text }) => text)).toEqual(["Test", "test.user@example.com", "2", undefined]);
    const odd = fills.filter(({ kind }) => kind === "odd");
    // Every odd attempt changes exactly one field, and uses the button a form is sent with.
    for (const { actions, field } of odd) {
      expect(actions.at(-1)).toMatchObject({ action: "left_click", target: "Save order" });
      expect(actions.slice(0, -1).filter(({ target, text }) => text !== { "Full name": "Test", Email: "test.user@example.com", Quantity: "2" }[String(target)]).map(({ target }) => target)).toEqual([field]);
    }
    expect(odd.filter(({ field }) => field === "Quantity").map(({ steps }) => steps[0])).toEqual(["-1", "0", "a huge number", "letters"].map((what) => `Fill "Quantity" with ${what}, and the other fields with ordinary values`));
    expect(odd.find(({ field, probe }) => field === "Full name" && probe)!.actions[0]!.text).toBe(`O'Brien "quoted" <i data-gh-probe="77-0">tag</i> & more`);
    // Two small forms on one page: each field is sent with the button beside it.
    const two = planTrials(readControls('r1 textbox "Email" @100,50\nr2 button "Add person" @300,50\nr3 button "Save draft" @500,50\nr4 textbox "Comment" @100,200\nr5 button "Post comment" @300,200'), true, "1").trials.filter(({ kind }) => kind === "odd");
    expect([...new Set(two.map(({ field, steps }) => `${field}: ${steps.at(-1)}`))]).toEqual(['Email: Click "Add person"', 'Comment: Click "Post comment"']);
    expect([kindOf({ role: "textbox", name: "Date of birth" }), kindOf({ role: "textbox", name: "Your website" }), kindOf({ role: "textbox", name: "Mobile" }), kindOf({ role: "textbox", name: "Password" })]).toEqual(["date", "url", "phone", "password"]);
  });

  it("knows text that is meant for the developer, not for a visitor", () => {
    for (const leak of ["SQLITE_ERROR: no such column: titel", 'error: syntax error at or near "FROM"', "Traceback (most recent call last):", "    at save (/app/routes/order.js:42:17)", "SequelizeDatabaseError: x", 'File "/app/blog.py", line 76, in create', "duplicate key value violates unique constraint"]) expect(INTERNALS.test(leak), leak).toBe(true);
    for (const fine of ["Could not save your order. Please try again.", "Email is not valid", "Something went wrong", "Look at the table of prices"]) expect(INTERNALS.test(fine), fine).toBe(false);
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

describe("the user's own server", () => {
  it("keeps what a command prints, without colours or secrets, and forgets it when the command ends", () => {
    const folder = mkdtempSync(join(tmpdir(), "gh-run-"));
    const keeper = new OutputKeeper("npm run dev", folder);
    const before = Date.now();
    keeper.add("\u001b[32mready\u001b[0m on 3000\nDB_PASSWORD=hunter2 loaded\nhalf a li");
    keeper.add("ne\n");
    const { lines, running } = readServerOutput(before - 1, Date.now() + 1, folder);
    expect(running).toEqual(["npm run dev"]);
    expect(lines.map(({ text }) => text)).toEqual(["ready on 3000", "DB_PASSWORD=[redacted] loaded", "half a line"]);
    if (process.platform !== "win32") expect(statSync(join(folder, `${process.pid}.log`)).mode & 0o777).toBe(0o600);
    expect(readServerOutput(0, before - 10_000, folder).lines).toEqual([]);
    keeper.close();
    expect(readServerOutput(0, Date.now() + 1, folder)).toEqual({ lines: [], running: [], folders: [] });
  });

  it("picks the errors with their stacks out of ordinary output", () => {
    const at = 1;
    const said = (texts: string[]) => troubleIn(texts.map((text) => ({ at, text, from: "x" }))).map(({ text }) => text);
    expect(said(['127.0.0.1 - - "GET / HTTP/1.1" 200 -', "Traceback (most recent call last):", '  File "/app/blog.py", line 76, in create', "    db.execute(", "sqlite3.OperationalError: table post has no column named titel", '127.0.0.1 - - "POST /create HTTP/1.1" 500 -']))
      .toEqual(["Traceback (most recent call last):", '  File "/app/blog.py", line 76, in create', "    db.execute(", "sqlite3.OperationalError: table post has no column named titel", '127.0.0.1 - - "POST /create HTTP/1.1" 500 -']);
    expect(said(["GET /api/users 200 12ms", "TypeError: Cannot read properties of undefined (reading 'id')", "    at save (/app/routes/order.js:42:17)", "    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)", "GET /health 200 1ms"]))
      .toEqual(["TypeError: Cannot read properties of undefined (reading 'id')", "    at save (/app/routes/order.js:42:17)", "    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)"]);
    expect(said(["compiled successfully", "GET / 200", "ready in 300 ms"])).toEqual([]);
  });
});

describe("the line the developer wrote", () => {
  it("is found through a source map, however the build moved the code", () => {
    const original = "const a = 1;\n\n\nexport function boom(user: { profile?: { name: string } }) {\n  return user.profile!.name.trim();\n}\n";
    const { code, map } = transformSync(original, { loader: "ts", sourcemap: "external", sourcefile: "src/boom.ts", banner: "/* a */\n/* b */\n/* c */", minify: true });
    const parsed = readSourceMap(map)!;
    const builtLine = code.split("\n").findIndex((line) => line.includes("trim")) + 1;
    const column = code.split("\n")[builtLine - 1]!.indexOf("trim") + 1;
    expect(builtLine).not.toBe(5);
    expect(originalPlace(parsed, builtLine, column)).toMatchObject({ source: "src/boom.ts", line: 5 });
    expect(originalPlace(parsed, 999, 1)).toBeUndefined();
    expect(readSourceMap("{")).toBeUndefined();
    expect(readSourceMap(JSON.stringify({ sources: ["a"], mappings: "not!valid" }))).toBeUndefined();
  });
  it("reads where a file says its map is, and names sources the way people know them", () => {
    expect(mapAddress("code();\n//# sourceMappingURL=app.js.map\n")).toBe("app.js.map");
    expect(mapAddress("a{}\n/*# sourceMappingURL=data:application/json;base64,e30= */")).toBe("data:application/json;base64,e30=");
    expect(mapAddress("plain();")).toBeUndefined();
    expect(tidySource("webpack://shop/./src/cart.js?abc", "http://localhost/app.js.map")).toBe("src/cart.js");
    expect(tidySource("users-list.tsx", "http://localhost:5173/src/features/users/users-list.tsx?t=1")).toBe("src/features/users/users-list.tsx");
    expect(tidySource("/home/me/shop/src/App.vue", "http://localhost/assets/app.js.map")).toBe("/home/me/shop/src/App.vue");
  });
});

describe("an answer that says it worked and that it failed", () => {
  it("is recognised, and ordinary answers are left alone", () => {
    const said = (text: string) => saysItFailed(readJson(text));
    expect(said('{"success":false,"error":"email already used"}')).toBe("email already used");
    expect(said('{"errors":[{"message":"Cannot query field \\"nam\\" on type User"}],"data":null}')).toMatch(/Cannot query field/);
    expect(said('{"ok":false,"message":"Session expired"}')).toBe("Session expired");
    expect(said('{"status":"error","reason":"quota"}')).toBe("quota");
    expect(said('{"error":{"code":"E_LIMIT","message":"Too many"}}')).toBe("Too many");
    for (const fine of ['{"data":[1],"error":null,"errors":[]}', '{"ok":true}', '{"status":"ok","error":false}', '{"error":"","items":[]}', '{"data":{"id":1},"error":"deprecated field used"}', "[1,2]", "plain text", '{"error":{}}']) expect(said(fine), fine).toBeUndefined();
  });
});

describe("from a failure to the line to fix", () => {
  const root = mkdtempSync(join(tmpdir(), "gh-cause-"));
  mkdirSync(join(root, "flaskr")); mkdirSync(join(root, "routes")); mkdirSync(join(root, "node_modules/express"), { recursive: true });
  writeFileSync(join(root, "flaskr/blog.py"), Array.from({ length: 80 }, (_, index) => (index === 75 ? "            db.execute(" : index === 76 ? '                "INSERT INTO post (titel, body) VALUES (?, ?)", PASSWORD="hunter2"' : `# line ${index + 1}`)).join("\n"));
  writeFileSync(join(root, "routes/order.js"), "const a = 1;\nfunction save(order) {\n  return order.total.toFixed(2);\n}\n");
  writeFileSync(join(root, "node_modules/express/layer.js"), "x\n".repeat(200));
  const said = (texts: string[]) => texts.map((text) => ({ at: 1, text, from: "x" }));

  it("finds the user's own line under a Python traceback and shows the code", () => {
    const cause = findCause(said(["Traceback (most recent call last):", `  File "${root}/.venv/lib/python3.10/site-packages/flask/app.py", line 1511, in wsgi_app`, "    response = self.full_dispatch_request()",
      `  File "${root}/flaskr/blog.py", line 76, in create`, "    db.execute(", "sqlite3.OperationalError: table post has no column named titel", '127.0.0.1 - - "POST /create HTTP/1.1" 500 -']), [root])!;
    expect(cause.error).toBe("sqlite3.OperationalError: table post has no column named titel");
    expect(cause.at).toBe("flaskr/blog.py:76");
    expect(cause.code).toContain("76>             db.execute(");
    // The statement begins on 76, but the misspelt word the error names is on 77: both are marked.
    expect(cause.code!.find((line) => line.includes("titel"))).toMatch(/^77> /);
    expect(cause.named).toBe('Line 77 contains "titel", which the error names');
    expect(cause.code!.join("\n")).toContain("INSERT INTO post (titel");
    expect(cause.code!.join("\n")).not.toContain("hunter2");
    expect(cause.summary).toMatch(/at flaskr\/blog.py:76, in create/);
  });

  it("finds it under a JavaScript error, past the library frames", () => {
    const cause = findCause(said(["GET / 200", "TypeError: Cannot read properties of undefined (reading 'total')", `    at Layer.handle (${root}/node_modules/express/layer.js:95:5)`, `    at save (${root}/routes/order.js:3:16)`, "    at node:internal/process/task_queues:105:5"]), [root])!;
    expect(cause).toMatchObject({ at: "routes/order.js:3", error: "TypeError: Cannot read properties of undefined (reading 'total')" });
    expect(cause.code).toContain("3>   return order.total.toFixed(2);");
  });

  it("never reads outside the project, and says so when the error names no file of it", () => {
    expect(codeAt("../../../../etc/hosts:1", [root])).toBeUndefined();
    expect(codeAt("/etc/hosts:1", [root])).toBeUndefined();
    expect(codeAt("node_modules/express/layer.js:3", [root])).toBeUndefined();
    expect(codeAt("routes/order.js:999", [root])).toBeUndefined();
    expect(codeAt("routes/order.js:3:16", [root])?.at).toBe("routes/order.js:3");
    const cause = findCause(said(["Error: connect ECONNREFUSED 127.0.0.1:5432", "    at TCPConnectWrap.afterConnect (node:net:1611:16)"]), [root])!;
    expect(cause.at).toBeUndefined();
    expect(cause.summary).toMatch(/names no file of the project/);
    expect(findCause(said(["GET / 200", "ready"]), [root])).toBeUndefined();
  });
});

describe("how well a page protects its visitors", () => {
  // Put together here, so that nothing in this file looks like a real key.
  const stripe = ["sk", "live", "abcdefghijklmnop12345678"].join("_");
  const aws = `AKIA${"ABCDEFGHIJKLMNOP"}`;
  const token = (payload: object) => [Buffer.from('{"alg":"HS256"}').toString("base64url"), Buffer.from(JSON.stringify(payload)).toString("base64url"), "c2lnbmF0dXJlLXNpZ25hdHVyZQ"].join(".");

  it("finds keys that must never reach a browser, without repeating them", () => {
    const found = secretsIn(`const a = "${stripe}"; const b = "${aws}"; const db = "postgres://app:hunter22@db.internal:5432/shop"; const k = "${token({ role: "service_role" })}";`, "The script /app.js");
    expect(found.map(({ what }) => what).join("\n")).toMatch(/Stripe secret key[\s\S]*AWS access key[\s\S]*database address with its password[\s\S]*Supabase service_role key/);
    expect(found.every(({ level }) => level === "serious")).toBe(true);
    expect(JSON.stringify(found)).not.toContain(stripe);
    expect(JSON.stringify(found)).not.toContain("hunter22");
  });

  it("leaves alone what is meant to be public or is only an example", () => {
    const publicKey = ["pk", "live", "abcdefghijklmnop12345678"].join("_");
    expect(secretsIn(`const pk = "${publicKey}"; const anon = "${token({ role: "anon" })}"; const hint = { password: "your-password-here" }; label = "Password: at least 8 letters";`, "x")).toEqual([]);
  });

  it("judges headers, cookies, old libraries and what answers give away", () => {
    expect(headerFindings({}, true).map(({ what }) => what).join("\n")).toMatch(/No Content-Security-Policy[\s\S]*another site's frame[\s\S]*Strict-Transport-Security[\s\S]*nosniff/);
    expect(headerFindings({ "content-security-policy": "default-src 'self'; frame-ancestors 'none'", "strict-transport-security": "max-age=1", "x-content-type-options": "nosniff" }, true)).toEqual([]);
    expect(sortFindings(headerFindings({ "access-control-allow-origin": "*", "access-control-allow-credentials": "true" }, false))[0]).toMatchObject({ level: "serious" });
    expect(cookieFindings([{ name: "session", httpOnly: false, secure: false }, { name: "theme" }, { name: "csrftoken", httpOnly: false, sameSite: "Lax", secure: true }], true).map(({ what }) => what)).toEqual([
      'The cookie "session" can be read by scripts, so one bad script on the page could take over the sign-in', 'The cookie "session" is also sent over plain http', 'The cookie "session" has no SameSite setting']);
    expect(oldLibraries("/vendor/jquery-1.12.4.min.js\n/js/lodash@4.17.21/lodash.js\n/*! Bootstrap v3.3.7 */").map(({ what }) => what)).toEqual([expect.stringMatching(/^jQuery 1\.12\.4/), expect.stringMatching(/^Bootstrap 3\.3\.7/)]);
    expect(privateFields({ users: [{ name: "a", password_hash: "x", profile: { apiKey: "k" } }], token: null })).toEqual(["password_hash", "apiKey"]);
    expect(privateFields({ items: [{ title: "Passwords 101", passwordRequired: true }] })).toEqual([]);
  });
});
