// Installs one version into a clean home and browser, then starts a newer server and
// checks that the extension brings itself up to date and stays switched on.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = "18766";
const work = await mkdtemp(join(tmpdir(), "gods-hand-update-"));
const home = join(work, "home");
const env = { PATH: process.env.PATH, HOME: home, GODS_HAND_BRIDGE_PORT: PORT , GODS_HAND_OPEN_CHROME: "0"};
const children = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function release(version) {
  const folder = join(work, version);
  await cp("dist", join(folder, "dist"), { recursive: true });
  await cp("skills", join(folder, "skills"), { recursive: true });
  await cp("node_modules", join(folder, "node_modules"), { recursive: true });
  await writeFile(join(folder, "package.json"), JSON.stringify({ ...JSON.parse(await readFile("package.json", "utf8")), version }));
  const manifest = join(folder, "dist/extension/manifest.json");
  await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest, "utf8")), version }));
  const worker = join(folder, "dist/extension/service-worker.js");
  await writeFile(worker, (await readFile(worker, "utf8")).replaceAll("127.0.0.1:8765", `127.0.0.1:${PORT}`));
  return join(folder, "dist/main.js");
}

function server(main) {
  const child = spawn(process.execPath, [main], { env, stdio: ["pipe", "pipe", "ignore"] });
  children.push(child);
  let buffer = ""; let id = 0; const pending = new Map();
  child.stdout.on("data", (data) => { buffer += data; for (let end; (end = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(end + 1)) { const message = JSON.parse(buffer.slice(0, end)); pending.get(message.id)?.(message); } });
  const rpc = (method, params) => new Promise((resolve) => { pending.set(++id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
  return {
    start: async () => { await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "update", version: "1" } }); child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); },
    call: async (name, args = {}) => JSON.parse((await rpc("tools/call", { name, arguments: args })).result.content[0].text),
  };
}

try {
  const [older, newer] = [await release("1.0.0"), await release("1.1.0")];
  console.log(execFileSync(process.execPath, [older, "setup", "cursor"], { env, encoding: "utf8" }));
  const folder = join(home, "gods-hand-extension");
  const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", `--user-data-dir=${join(work, "profile")}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  children.push(chrome);
  let buffer = ""; let id = 0; const pending = new Map();
  chrome.stdio[4].on("data", (data) => { buffer += data; for (let end; (end = buffer.indexOf("\0")) >= 0; buffer = buffer.slice(end + 1)) { const message = JSON.parse(buffer.slice(0, end)); pending.get(message.id)?.(message); } });
  const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => { pending.set(++id, (message) => (message.error ? reject(new Error(message.error.message)) : resolve(message.result))); chrome.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`); });
  // Chrome stops extensions loaded from a folder while Developer mode is off, so switch it on as the user does.
  const manager = await cdp("Target.createTarget", { url: "chrome://extensions" });
  const managerSession = (await cdp("Target.attachToTarget", { targetId: manager.targetId, flatten: true })).sessionId; await sleep(1_000);
  const manage = async (expression) => (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, managerSession)).result.value;
  await manage("chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })");
  const { id: extension } = await cdp("Extensions.loadUnpacked", { path: folder });
  const inside = async (expression) => {
    const { targetId } = await cdp("Target.createTarget", { url: `chrome-extension://${extension}/session.html`, background: true });
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true }); await sleep(400);
    const { result } = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    await cdp("Target.closeTarget", { targetId });
    return result.value;
  };
  await sleep(1_000);
  await inside("chrome.storage.local.set({ on: true, blockedSites: ['bank.com'] })");
  const first = server(older); await first.start();
  assert.ok(Array.isArray((await first.call("page_tabs_list")).tabs), "the folder's extension is accepted");
  console.log("ok    the extension from the folder connects, with no ID to copy");
  assert.equal(await inside("chrome.runtime.getManifest().version"), "1.0.0");

  const started = Date.now();
  const second = server(newer); await second.start();
  let version;
  while (version !== "1.1.0" && Date.now() - started < 90_000) { await sleep(3_000); version = await inside("chrome.runtime.getManifest().version").catch(() => undefined); if (process.env.VERBOSE) console.log(Math.round((Date.now() - started) / 1_000), version, (await cdp("Target.getTargets")).targetInfos.filter(({ url }) => url.startsWith("chrome-extension")).map(({ type, url }) => `${type} ${url.slice(-30)}`).join(" | ")); }
  if (version !== "1.1.0") console.log(await manage(`chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true, includeTerminated: true }).then((all) => JSON.stringify(all.map(({ name, version, state, location, disableReasons, manifestErrors, runtimeErrors }) => ({ name, version, state, location, disableReasons, manifestErrors, runtimeErrors }))))`));
  assert.equal(version, "1.1.0", "the extension did not update itself");
  console.log(`ok    it updated itself ${Math.round((Date.now() - started) / 1_000)} seconds after a newer server started`);
  assert.deepEqual(await inside("chrome.storage.local.get(['on', 'blockedSites'])"), { on: true, blockedSites: ["bank.com"] });
  for (const [name, editor] of [["new", second], ["old", first]]) assert.ok(Array.isArray((await editor.call("page_tabs_list")).tabs), `${name} editor works`);
  console.log("ok    it is still on, kept its blocked sites, and both editors work");
} finally {
  for (const child of children) child.kill("SIGKILL");
  await sleep(500);
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
