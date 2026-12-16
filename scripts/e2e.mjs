// Drives the built server and extension against a real Chrome with a throwaway profile.
// Usage: npm run build && npm run test:e2e   (CHROME_PATH overrides the browser)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME_PATH ?? (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const PORT = 18_765;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const work = await mkdtemp(join(tmpdir(), "gods-hand-e2e-"));
const children = [];

const PAGE = `<!doctype html><title>Fixture shop</title>
<style>.key{display:inline-block;width:40px;height:80px;border:1px solid}#box,#drop,#src,#dst{width:80px;height:50px;display:inline-block;border:1px solid}</style>
<button id=save>Save order</button> <button id=ask>Delete all</button> <button id=dbl>Double</button> <button id=covered style="position:relative">Covered</button><i id=cover style="position:absolute;margin-left:-70px;width:70px;height:24px;background:#0002"></i> <a href="/other" target=_blank>Open report</a>
<label>Size <select id=size><option value=s>Small</option><option value=l>Large</option></select></label> <textarea id=area rows=2 cols=30></textarea> <button id=ok>Count</button> <span id=count>0</span>
<div id=msg role=alert></div>
<label>Name <input id=name value="OLD NAME"></label>
<div id=piano>${["C", "D", "E"].map((note) => `<button class=key aria-label="Piano ${note}" data-note=${note}>${note}</button>`).join("")}</div>
<div id=box role=button aria-label="Drag box">box</div> <div id=drop role=button aria-label="Drop zone">drop</div>
<div id=src role=button aria-label="Card" draggable=true>card</div> <div id=dst role=button aria-label="Column">col</div>
<div style="height:3000px"></div>
<script>
{ const r = covered.getBoundingClientRect(); Object.assign(cover.style, { margin: 0, left: r.x + "px", top: r.y + "px", width: r.width + "px", height: r.height + "px" }); }
dbl.ondblclick = () => { log.dbl = true; }; dbl.oncontextmenu = (e) => { e.preventDefault(); log.menu = true; };
ask.onclick = () => { log.confirmed = confirm("Really delete?"); };
window.log = { notes: [], keys: [], pointer: "", html5: "" };
console.error("startup: missing config", { feature: "cart" });
console.log("just info");
save.onclick = async () => {
  const r = await fetch("/api/save?token=supersecretvalue", { method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify({ email: "a@b.c", password: "hunter2" }) });
  const data = await r.json();
  msg.textContent = "Could not save your order";
  data.order.id.toString();
};
ok.onclick = () => { count.textContent = Number(count.textContent) + 1; };
for (const k of document.querySelectorAll(".key")) k.onpointerdown = () => log.notes.push(k.dataset.note);
addEventListener("keydown", (e) => { if (!e.target.matches("input")) log.keys.push(e.key); });
let down = false; box.onpointerdown = () => { down = true; }; addEventListener("pointerup", (e) => { if (down && e.target === drop) log.pointer = "dropped"; down = false; });
src.ondragstart = (e) => e.dataTransfer.setData("text/plain", "card-1"); dst.ondragover = (e) => e.preventDefault(); dst.ondrop = (e) => { e.preventDefault(); log.html5 = e.dataTransfer.getData("text/plain"); };
</script>`;

const HARD = `<!doctype html><meta charset=utf-8><title>Hard page</title><style>.items{display:none}.menu:hover .items{display:block}</style>
<form id=f><label>Full name <input name=name value="Old Name"></label> <label>Country <select name=country><option>France<option>India</select></label> <label><input type=checkbox name=terms> I agree</label> <button>Submit form</button></form>
<div id=combo role=combobox tabindex=0 aria-label="Priority">Choose</div><div id=opts role=listbox hidden><div role=option>Low</div><div role=option>High</div></div>
<div class=menu style="width:200px"><span>Account</span><div class=items><button id=sign>Archive account</button></div></div>
<div id=rt contenteditable aria-label="Comment" style="border:1px solid;width:300px;min-height:40px"></div>
<button id=nav>Open settings</button> <iframe src="/inner" width=200 height=50 style="border:5px solid"></iframe> <div style="height:1500px"></div><iframe src="OTHER/inner" width=200 height=50 style="border:5px solid"></iframe>
<script>window.log={submits:0,frames:[]};f.onsubmit=e=>{e.preventDefault();log.submits++;log.form=Object.fromEntries(new FormData(f))};combo.onclick=()=>{opts.hidden=!opts.hidden};opts.onclick=e=>{log.priority=e.target.textContent;opts.hidden=true};sign.onclick=()=>{log.archived=true};
nav.onclick=()=>history.pushState({},"","/hard/settings");let n=0;rt.onkeydown=()=>{location.hash="h"+(n++)};onmessage=e=>log.frames.push(e.data)</script>`;
const site = createServer((request, response) => {
  if (request.url.startsWith("/hard")) { response.writeHead(200, { "content-type": "text/html" }); response.end(HARD.replace("OTHER", `http://other.test:${site.address().port}`)); return; }
  if (request.url === "/inner") { response.writeHead(200, { "content-type": "text/html" }); response.end(`<body style="margin:6px"><button onclick="parent.postMessage(location.hostname,'*')">Pay now</button>`); return; }
  if (request.url.startsWith("/api/save")) {
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "orders.total column does not exist", api_key: "sk-abcdefghijklmnopqrstuvwx" }));
  } else if (request.url === "/other") {
    response.writeHead(200, { "content-type": "text/html" }); response.end("<title>Other</title><h1>Other page</h1>");
  } else if (request.url === "/") {
    response.writeHead(200, { "content-type": "text/html" }); response.end(PAGE);
  } else { response.writeHead(404); response.end("nope"); }
});

function mcp(name) {
  const child = spawn(process.execPath, [join(work, "server/main.js")], {
    cwd: work, env: { PATH: process.env.PATH, HOME: work, GODS_HAND_BRIDGE_PORT: String(PORT), ...(name === "one" ? { GODS_HAND_ADVANCED: "1" } : {}) }, stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  if (process.env.VERBOSE) child.stderr.on("data", (data) => console.error(`[${name}] ${String(data).trim()}`));
  let buffer = ""; let id = 0; const pending = new Map();
  child.stdout.on("data", (data) => {
    buffer += data;
    for (let end; (end = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(end + 1)) {
      const message = JSON.parse(buffer.slice(0, end)); pending.get(message.id)?.(message);
    }
  });
  const rpc = (method, params) => new Promise((resolve) => { pending.set(++id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
  return {
    child, rpc,
    async start() {
      await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "1" } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    },
    async call(tool, args = {}) {
      const { result, error } = await Promise.race([rpc("tools/call", { name: tool, arguments: args }),
        sleep(70_000).then(() => ({ error: { message: "no answer in 70 seconds" } }))]);
      if (error) throw new Error(`${tool}: ${error.message}`);
      const body = JSON.parse(result.content[0].text);
      const picture = result.content.find((item) => item.type === "image");
      if (picture) body.picture = Buffer.from(picture.data, "base64");
      if (process.env.VERBOSE) console.error(tool, JSON.stringify(body).slice(0, 1500));
      return body;
    },
  };
}

async function chrome() {
  const child = spawn(CHROME, [...(process.env.HEADED ? [] : ["--headless=new"]), "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
    `--user-data-dir=${join(work, "profile")}`, "--no-first-run", "--no-default-browser-check", "--host-resolver-rules=MAP *.test 127.0.0.1", "--window-size=1200,900", "about:blank"],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  children.push(child);
  let buffer = ""; let id = 0; const pending = new Map();
  child.stdio[4].on("data", (data) => {
    buffer += data;
    for (let end; (end = buffer.indexOf("\0")) >= 0; buffer = buffer.slice(end + 1)) {
      const message = JSON.parse(buffer.slice(0, end)); pending.get(message.id)?.(message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    pending.set(++id, (message) => (message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result)));
    child.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
}

// An interrupted run must not leave a browser or a server holding the port.
for (const signal of ["SIGINT", "SIGTERM", "SIGALRM"]) process.on(signal, () => { for (const child of children) child.kill("SIGKILL"); process.exit(1); });
await new Promise((resolve, reject) => {
  const probe = createServer().once("error", () => reject(new Error(`Port ${PORT} is busy; stop the earlier test run first`)));
  probe.listen(PORT, "127.0.0.1", () => probe.close(resolve));
});

const results = [];
async function check(name, run) {
  const started = Date.now();
  try { await run(); results.push(true); console.log(`ok    ${name} (${Date.now() - started}ms)`); }
  catch (error) { results.push(false); console.log(`FAIL  ${name} (${Date.now() - started}ms)\n      ${String(error.message).split("\n").slice(0, 6).join("\n      ")}`); }
}

try {
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://localhost:${site.address().port}`;
  // A private copy keeps this run apart from an installed extension and its port.
  await cp("dist", join(work, "server"), { recursive: true });
  await cp("node_modules", join(work, "node_modules"), { recursive: true });
  await writeFile(join(work, "package.json"), '{"type":"module"}');
  const worker = join(work, "server/extension/service-worker.js");
  await writeFile(worker, (await readFile(worker, "utf8")).replaceAll("127.0.0.1:8765", `127.0.0.1:${PORT}`));

  const cdp = await chrome();
  const { id: extensionId } = await cdp("Extensions.loadUnpacked", { path: join(work, "server/extension") });
  const { targetId } = await cdp("Target.createTarget", { url: `${origin}/` });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  const evaluate = async (expression) => (await cdp("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result.value;
  await sleep(1_000);

  const one = mcp("one"); await one.start();
  const find = async (query, role) => {
    const found = await one.call("page_find", { query, ...(role ? { role } : {}) });
    const node = found.matches?.flatMap((match) => match.snapshot.nodes)[0];
    assert.ok(node, `no match for ${query}: ${JSON.stringify(found).slice(0, 300)}`);
    return node;
  };
  let action = 0;
  const act = async (query, kind, extra = {}) => {
    const result = await one.call("page_act", { actionId: `a${++action}`, ref: (await find(query)).ref, kind, ...extra });
    assert.notEqual(result.status, "failed", JSON.stringify(result).slice(0, 400));
    return result;
  };
  const center = (id) => evaluate(`(() => { const r = document.querySelector(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const sequence = async (events) => {
    const sequenceId = `s${++action}`;
    const started = await one.call("page_input_sequence_start", { sequenceId, events });
    assert.notEqual(started.status, "failed", JSON.stringify(started).slice(0, 400));
    for (let i = 0; i < 100; i += 1) {
      const status = await one.call("page_input_sequence_status", { sequenceId });
      if (!["queued", "running"].includes(status.state ?? status.status)) { assert.equal(status.state ?? status.status, "completed", JSON.stringify(status).slice(0, 500)); return status; }
      await sleep(50);
    }
    throw new Error("sequence never finished");
  };

  let cursor;
  await check("debugs a localhost tab with no setup, including errors from before it connected", async () => {
    const report = await one.call("page_debug");
    assert.equal(report.tab?.title, "Fixture shop", JSON.stringify(report).slice(0, 400));
    assert.ok(report.issues.some((issue) => issue.message.includes("startup: missing config")), JSON.stringify(report.issues));
    assert.ok(!report.issues.some((issue) => issue.message.includes("just info")));
    cursor = report.cursor;
  });
  await check("clicks a broken button and reports the exception, request, response and visible error", async () => {
    await act("Save order", "click");
    await sleep(500);
    const report = await one.call("page_debug", { since: cursor });
    const text = JSON.stringify(report);
    const network = report.issues.find((issue) => issue.kind === "network");
    assert.equal(network?.request.status, 500, text.slice(0, 600));
    assert.match(network.request.responseBody, /orders\.total column does not exist/);
    assert.deepEqual(network.request.sentFields, ["email", "password"]);
    assert.ok(report.issues.some((issue) => issue.kind === "exception" && /reading 'id'/.test(issue.message) && issue.where?.includes(origin)), text.slice(0, 900));
    assert.ok(report.page.visibleErrors.some((item) => item.text === "Could not save your order"));
    for (const secret of ["hunter2", "supersecretvalue", "sk-abcdefghijklmnop"]) assert.ok(!text.includes(secret), `leaked ${secret}`);
    cursor = report.cursor;
  });
  await check("watches live and wakes when the user hits an error", async () => {
    const started = Date.now();
    const watching = one.call("page_debug", { since: cursor, waitMs: 15_000 });
    await sleep(1_000);
    await evaluate("setTimeout(() => { throw new Error('user clicked something broken') }, 0)");
    const report = await watching;
    assert.equal(report.newIssueWhileWaiting, true);
    assert.ok(report.issues.some((issue) => issue.message.includes("user clicked something broken")));
    assert.ok(Date.now() - started < 5_000);
  });
  await check("captures errors thrown while the page reloads", async () => {
    const reload = await one.call("page_reload");
    assert.equal(reload.status, "reloaded", JSON.stringify(reload));
    const report = await one.call("page_debug");
    assert.ok(report.issues.some((issue) => issue.message.includes("startup: missing config")), JSON.stringify(report).slice(0, 600));
    assert.ok(report.beforeLastReload > 0);
  });
  await check("clicks a button", async () => { await act("Count", "click"); assert.equal(await evaluate("count.textContent"), "1"); });
  await check("replaces text in a field", async () => { await act("Name", "fill", { value: "NEW" }); assert.equal(await evaluate("document.querySelector('#name').value"), "NEW"); });
  await check("plays on-screen piano keys", async () => {
    for (const note of ["C", "E", "D"]) await act(`Piano ${note}`, "click");
    assert.deepEqual(await evaluate("log.notes"), ["C", "E", "D"]);
  });
  await check("plays a timed keyboard melody with a chord", async () => {
    await evaluate("document.activeElement.blur(); log.keys = []");
    await sequence([
      { type: "keyDown", atMs: 0, key: "q" }, { type: "keyUp", atMs: 100, key: "q" },
      { type: "keyDown", atMs: 200, key: "w" }, { type: "keyDown", atMs: 200, key: "e" }, { type: "keyUp", atMs: 300, key: "w" }, { type: "keyUp", atMs: 300, key: "e" },
    ]);
    assert.deepEqual(await evaluate("log.keys"), ["q", "w", "e"]);
  });
  const drag = async (from, to) => {
    const a = await center(from); const b = await center(to);
    await sequence([
      { type: "mouseMove", atMs: 0, ...a }, { type: "mouseDown", atMs: 50, ...a, button: "left" },
      { type: "mouseMove", atMs: 150, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, { type: "mouseMove", atMs: 250, ...b }, { type: "mouseUp", atMs: 350, ...b, button: "left" },
    ]);
  };
  await check("drags with the pointer", async () => { await drag("#box", "#drop"); assert.equal(await evaluate("log.pointer"), "dropped"); });
  await check("drags an HTML5 draggable", async () => { await drag("#src", "#dst"); assert.equal(await evaluate("log.html5"), "card-1"); });

  let scale = 1;
  const use = async (name, extra = {}) => {
    const result = await one.call("page_computer", { action: name, ...extra });
    assert.equal(result.status, "ok", JSON.stringify(result).slice(0, 400));
    return result;
  };
  const at = async (id) => { const { x, y } = await center(id); return [Math.round(x * scale), Math.round(y * scale)]; };
  await check("computer: takes a screenshot", async () => {
    const shot = await use("screenshot");
    assert.ok(shot.picture?.length > 5_000 && shot.picture[0] === 0xff);
    scale = shot.screenshot.width / await evaluate("innerWidth");
    if (process.env.SHOT) await writeFile(process.env.SHOT, shot.picture);
  });
  await check("computer: click, double-click and right-click", async () => {
    const before = Number(await evaluate("count.textContent"));
    assert.ok((await use("left_click", { coordinate: await at("#ok") })).picture);
    assert.equal(Number(await evaluate("count.textContent")), before + 1);
    await use("double_click", { coordinate: await at("#dbl"), screenshot: false });
    await use("right_click", { coordinate: await at("#dbl"), screenshot: false });
    assert.deepEqual(await evaluate("[log.dbl, log.menu]"), [true, true]);
  });
  await check("computer: types real keys, accents and shortcuts", async () => {
    await use("left_click", { coordinate: await at("#area"), screenshot: false });
    await use("type", { text: "Hi! Caf\u00e9\nline 2", screenshot: false });
    assert.equal(await evaluate("area.value"), "Hi! Caf\u00e9\nline 2");
    await use("key", { text: process.platform === "darwin" ? "cmd+a" : "ctrl+a" });
    await use("type", { text: "new", screenshot: false });
    assert.equal(await evaluate("area.value"), "new");
  });
  await check("computer: drags an HTML5 card", async () => {
    await evaluate("log.html5 = ''");
    await use("left_click_drag", { start_coordinate: await at("#src"), coordinate: await at("#dst"), screenshot: false });
    assert.equal(await evaluate("log.html5"), "card-1");
  });
  await check("computer: plays a 24-note melody with correct order and timing", async () => {
    await evaluate("document.activeElement.blur(); log.keys = []; log.at = []; addEventListener('keydown', () => log.at.push(performance.now()))");
    const tune = "qqwqrewqqtrqwiyterwq5432".split("");
    const played = await use("play", { notes: tune.map((key, i) => ({ at: i * 120, hold: 90, key })) });
    assert.equal(played.played, 24);
    assert.equal(await evaluate("log.keys.join('')"), tune.join(""));
    const drift = await evaluate("Math.max(...log.at.map((t, i) => Math.abs(t - log.at[0] - i * 120)))");
    console.log(`      worst note timing error: ${drift.toFixed(1)}ms`);
    assert.ok(drift < 40, `drift ${drift}`);
  });
  await check("computer: plays on-screen keys on a timeline", async () => {
    await evaluate("log.notes = []");
    const spots = await Promise.all(["E", "D", "C"].map((note) => at(`[data-note=${note}]`)));
    await use("play", { notes: spots.map((coordinate, i) => ({ at: i * 150, coordinate })) });
    assert.deepEqual(await evaluate("log.notes"), ["E", "D", "C"]);
  });
  await check("computer: answers a confirm box", async () => {
    const clicked = await use("left_click", { coordinate: await at("#ask") });
    assert.equal(clicked.openDialog?.message, "Really delete?", JSON.stringify({ ...clicked, picture: undefined }));
    await use("dismiss_dialog", { screenshot: false });
    assert.equal(await evaluate("log.confirmed"), false);
  });
  await check("computer: scrolls and zooms", async () => {
    await use("scroll", { coordinate: [300, 300], scroll_direction: "down", scroll_amount: 5 });
    assert.ok(await evaluate("scrollY") > 300);
    await use("scroll", { coordinate: [300, 300], scroll_direction: "up", scroll_amount: 10, screenshot: false });
    assert.ok((await use("zoom", { region: [0, 0, 200, 150] })).screenshot.width > 600);
  });
  await check("computer: opens local pages but not other sites", async () => {
    await use("navigate", { url: `${origin}/other` });
    assert.equal(await evaluate("document.title"), "Other");
    const blocked = await one.call("page_computer", { action: "navigate", url: "https://example.com" });
    assert.equal(blocked.errorCode, "ORIGIN_NOT_ALLOWED", JSON.stringify(blocked));
    await use("go_back");
    assert.equal(await evaluate("document.title"), "Fixture shop");
  });
  // The popup page is the only place the extension accepts tab switches from.
  const popupTarget = await cdp("Target.createTarget", { url: `chrome-extension://${extensionId}/session.html`, background: true });
  const popupSession = (await cdp("Target.attachToTarget", { targetId: popupTarget.targetId, flatten: true })).sessionId;
  const inPopup = async (expression) => {
    const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, popupSession);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const control = (name, tabId) => inPopup(`chrome.runtime.sendMessage({ type: "session-control", action: ${JSON.stringify(name)}, tabId: ${tabId} })`);
  const iconTitle = (tabId) => inPopup(`chrome.action.getTitle({ tabId: ${tabId} })`);
  let home;
  await check("name: clicks, fills and selects in one call each, without a screenshot", async () => {
    const before = Number(await evaluate("count.textContent"));
    const clicked = await use("left_click", { target: "Count" });
    home = clicked.tabId;
    assert.equal(Number(await evaluate("count.textContent")), before + 1);
    await use("fill", { target: "Name", text: "Asha" });
    assert.equal(await evaluate("document.querySelector('#name').value"), "Asha");
    await use("select", { target: "Size", text: "Large" });
    assert.equal(await evaluate("size.value"), "l");
    const vague = await one.call("page_computer", { action: "left_click", target: "Piano" });
    assert.equal(vague.errorCode, "AMBIGUOUS_TARGET", JSON.stringify(vague).slice(0, 300));
    const missing = await one.call("page_computer", { action: "left_click", target: "Nonexistent" });
    assert.equal(missing.errorCode, "TARGET_NOT_FOUND");
  });
  await check("reads the page compactly and clicks by ref", async () => {
    const page = await one.call("page_read");
    const line = page.controls.split("\n").find((item) => item.includes('"Count"'));
    const before = Number(await evaluate("count.textContent"));
    await use("left_click", { ref: line.split(" ")[0] });
    assert.equal(Number(await evaluate("count.textContent")), before + 1);
    const old = JSON.stringify(await one.call("page_observe")).length;
    console.log(`      page_read ${JSON.stringify(page).length} bytes, the old page_observe ${old} bytes`);
  });
  await check("inspects a covered button and finds a handler's source", async () => {
    const covered = await one.call("page_inspect", { target: "Covered" });
    assert.ok(covered.problems?.some((problem) => problem.includes("i#cover")), JSON.stringify(covered).slice(0, 600));
    assert.ok(!covered.code.handlers.some((handler) => handler.includes("on the element")), JSON.stringify(covered.code));
    const save = await one.call("page_inspect", { target: "Save order" });
    assert.ok(save.code.handlers?.some((handler) => handler.startsWith("click on the element at http://localhost")), JSON.stringify(save.code));
    const facts = await one.call("page_debug", { include: ["requests", "storage", "performance"] });
    assert.ok(facts.performance?.elements > 10 && facts.storage && Array.isArray(facts.requests));
  });
  await check("follows a link that opens a new tab", async () => {
    const result = await use("left_click", { target: "Open report" });
    assert.ok(result.openedTab?.tabId, JSON.stringify({ ...result, picture: undefined }));
    assert.equal((await one.call("page_read")).title, "Other");
    await one.call("page_target_select", { tabId: home });
  });
  await check("the icon tells the truth as access changes", async () => {
    assert.match(await iconTitle(home), /can use this tab/);
    assert.equal((await control("disable", home)).ok, true); await sleep(300);
    assert.match(await iconTitle(home), /is off/);
    const refused = await one.call("page_computer", { action: "left_click", target: "Count", tabId: home });
    assert.equal(refused.errorCode, "TAB_NOT_AUTHORIZED", JSON.stringify(refused).slice(0, 300));
    assert.equal((await control("enable", home)).ok, true); await sleep(300);
    assert.match(await iconTitle(home), /can use this tab/);
  });
  await check("a tab the user switched on can go to other websites", async () => {
    const elsewhere = origin.replace("localhost", "shop.test");
    const moved = await use("navigate", { url: `${elsewhere}/` });
    assert.equal(await evaluate("location.hostname"), "shop.test", JSON.stringify({ ...moved, picture: undefined }));
    await use("left_click", { target: "Count" });
    assert.equal(await evaluate("count.textContent"), "1");
    assert.match(await iconTitle(home), /can use this tab/);
    const opened = await use("open_tab", { url: `${elsewhere}/other` });
    assert.notEqual(opened.tabId, home);
    await use("close_tab");
    const userTab = await one.call("page_computer", { action: "close_tab" });
    assert.equal(userTab.errorCode, "NOT_ALLOWED");
    await use("navigate", { url: `${origin}/` });
  });
  await check("a website the user never switched on stays out of reach", async () => {
    const { targetId: strangerId } = await cdp("Target.createTarget", { url: `${origin.replace("localhost", "bank.test")}/`, background: true }); await sleep(600);
    const stranger = await inPopup("chrome.tabs.query({ url: 'http://bank.test/*' }).then((tabs) => tabs[0].id)");
    assert.match(await iconTitle(stranger), /is off/);
    for (const [tool, args] of [["page_read", {}], ["page_debug", {}], ["page_computer", { action: "screenshot" }]]) {
      assert.equal((await one.call(tool, { ...args, tabId: stranger })).errorCode, "TAB_NOT_AUTHORIZED", tool);
    }
    await cdp("Target.closeTarget", { targetId: strangerId });
  });
  await check("keyboard control stays off until the user allows it", async () => {
    assert.equal((await one.call("computer_keys", { keys: "F19" })).errorCode, "KEYBOARD_OFF");
  });
  await check("look-only mode blocks clicks but not debugging, and activity is recorded", async () => {
    await inPopup("chrome.storage.local.set({ controlEnabled: false })");
    assert.equal((await one.call("page_computer", { action: "left_click", target: "Count" })).errorCode, "CONTROL_OFF");
    assert.equal((await one.call("page_debug")).active, true);
    await inPopup("chrome.storage.local.set({ controlEnabled: true })");
    const log = await inPopup("chrome.storage.session.get('activity').then((stored) => stored.activity)");
    assert.ok(log.some((entry) => entry.what === "Click “Count”" && entry.failed) && log.some((entry) => entry.what === "Checked for errors"), JSON.stringify(log.slice(-4)));
    assert.ok(!JSON.stringify(log).includes("Asha"), "typed text leaked into the activity log");
  });
  if (process.env.SHOTS) {
    // The real popup shows the tab behind it; point the page at the fixture tab instead.
    const picture = async (file, page, tabId, width, height) => {
      const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
      const { sessionId: view } = await cdp("Target.attachToTarget", { targetId, flatten: true });
      await cdp("Page.enable", {}, view);
      await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false }, view);
      if (process.env.DARK) await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] }, view);
      if (tabId) await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `if (globalThis.chrome?.tabs) chrome.tabs.query = async () => [{ id: ${tabId} }];` }, view);
      await cdp("Page.navigate", { url: `chrome-extension://${extensionId}/${page}` }, view); await sleep(900);
      const { data } = await cdp("Page.captureScreenshot", { format: "png" }, view);
      await writeFile(join(process.env.SHOTS, file), Buffer.from(data, "base64"));
      await cdp("Target.closeTarget", { targetId });
    };
    await picture("popup-on.png", "session.html", home, 340, 300);
    await control("disable", home); await picture("popup-off.png", "session.html", home, 340, 300); await control("enable", home);
    await picture("settings.png", "options.html", undefined, 760, 1500);
  }
  await cdp("Target.activateTarget", { targetId });
  await check("hard controls work by name in one page_steps call", async () => {
    await one.call("page_target_select", { tabId: home });
    await use("navigate", { url: `${origin}/hard`, screenshot: false });
    const result = await one.call("page_steps", { steps: [
      { action: "fill", target: "Full name", text: "Asha Rao" }, { action: "select", target: "Country", text: "India" }, { action: "left_click", target: "I agree" }, { action: "left_click", target: "Submit form" },
      { action: "left_click", target: "Priority" }, { action: "left_click", target: "High" }, { action: "mouse_move", target: "Account" }, { action: "left_click", target: "Archive account" },
      { action: "left_click", target: "Open settings" },
    ] });
    assert.equal(result.stepsDone, 9, JSON.stringify({ ...result, picture: undefined }));
    assert.ok(result.picture);
    const log = await evaluate("log");
    assert.deepEqual(log.form, { name: "Asha Rao", country: "India", terms: "on" });
    assert.deepEqual([log.submits, log.priority, log.archived], [1, "High", true]);
  });
  await check("a coordinate still works after the tab is switched off and on, but not after a resize", async () => {
    const shot = await use("screenshot", { tabId: home });
    const spot = await evaluate("(() => { const r = nav.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()");
    const coordinate = spot.map((value) => Math.round(value * shot.screenshot.width / 1200));
    await evaluate("window.pressed = 0; nav.addEventListener('click', () => { pressed += 1; })");
    await control("disable", home); await control("enable", home);
    await use("left_click", { tabId: home, coordinate, screenshot: false });
    assert.equal(await evaluate("pressed"), 1);
    await cdp("Emulation.setDeviceMetricsOverride", { width: 700, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    const stale = await one.call("page_computer", { action: "left_click", tabId: home, coordinate });
    await cdp("Emulation.clearDeviceMetricsOverride", {}, sessionId);
    assert.equal(stale.errorCode, "SCREENSHOT_OUTDATED", JSON.stringify(stale).slice(0, 300));
    assert.equal(await evaluate("pressed"), 1);
  });
  await check("typing continues while the page rewrites its own address", async () => {
    const result = await one.call("page_steps", { steps: [{ action: "left_click", target: "Comment" }, { action: "type", text: "This is " }, { action: "key", text: process.platform === "darwin" ? "cmd+b" : "ctrl+b" }, { action: "type", text: "urgent and important" }] });
    assert.equal(result.stepsDone, 4, JSON.stringify({ ...result, picture: undefined }));
    assert.equal(await evaluate("rt.innerText"), "This is urgent and important");
    assert.match(await evaluate("rt.innerHTML"), /<b>urgent/);
  });
  await check("typing never presses a focused button, and later steps do not run", async () => {
    await evaluate("document.querySelector('#f button').focus()");
    const result = await one.call("page_steps", { steps: [{ action: "type", text: "a b c" }, { action: "left_click", target: "Open settings" }] });
    assert.deepEqual([result.errorCode, result.failedStep, result.stepsDone], ["NOT_IN_A_FIELD", 1, 0], JSON.stringify({ ...result, picture: undefined }));
    assert.equal(await evaluate("log.submits"), 1);
  });
  await check("clicks inside embedded frames by name, including another site's", async () => {
    const ambiguous = await one.call("page_computer", { action: "left_click", target: "Pay now" });
    assert.equal(ambiguous.errorCode, "AMBIGUOUS_TARGET", JSON.stringify(ambiguous).slice(0, 300));
    const refs = (await one.call("page_read", { tabId: home, query: "Pay now" })).controls.split("\n").map((line) => line.split(" ")[0]);
    const site = {};
    for (const ref of refs) {
      await evaluate("log.frames = []");
      await use("left_click", { ref, screenshot: false });
      await sleep(150);
      site[await evaluate("log.frames.join()")] = ref;
    }
    assert.deepEqual(Object.keys(site).sort(), ["localhost", "other.test"]);
    // Scrolling to a distant frame and clicking at once used to miss now and then.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await evaluate(`scrollTo(0, ${attempt % 2 ? 0 : 400}); log.frames = []`);
      await use("left_click", { ref: site["other.test"], screenshot: false });
      await sleep(100);
      assert.deepEqual(await evaluate("log.frames"), ["other.test"], `attempt ${attempt}`);
    }
    await use("navigate", { url: `${origin}/`, screenshot: false });
  });
  await check("a second editor works at the same time", async () => {
    const two = mcp("two"); await two.start();
    const report = await two.call("page_debug");
    assert.equal(report.tab?.title, "Fixture shop", JSON.stringify(report).slice(0, 400));
    one.child.stdin.end(); await sleep(500);
    const after = await two.call("page_debug");
    assert.equal(after.tab?.title, "Fixture shop", JSON.stringify(after).slice(0, 400));
    one.call = two.call;
  });
  await check("the icon turns amber when the last editor closes", async () => {
    const lonely = mcp("three"); await lonely.start();
    assert.match(await iconTitle(home), /can use this tab/);
    for (const child of children.slice(1)) child.kill();
    await sleep(700);
    assert.match(await iconTitle(home), /no editor is connected/);
    const back = mcp("four"); await back.start();
    const started = Date.now();
    assert.equal((await back.call("page_read")).title, "Fixture shop");
    console.log(`      a new editor was working after ${Date.now() - started}ms`);
    assert.match(await iconTitle(home), /can use this tab/);
    one.call = back.call;
  });
  await check("clicks while another tab is in front", async () => {
    const before = Number(await evaluate("count.textContent"));
    const tabId = home;
    const started = Date.now();
    const other = await cdp("Target.createTarget", { url: `${origin}/other` });
    await cdp("Target.activateTarget", { targetId: other.targetId }); await sleep(500);
    const result = await one.call("page_computer", { action: "left_click", tabId, target: "Count" });
    assert.equal(result.status, "ok", JSON.stringify(result).slice(0, 400));
    assert.equal(Number(await evaluate("count.textContent")), before + 1);
    assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started}ms`);
  });
} finally {
  for (const child of children) child.kill();
  site.close();
  await sleep(500);
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
const failed = results.filter((passed) => !passed).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed || results.length === 0 ? 1 : 0);
