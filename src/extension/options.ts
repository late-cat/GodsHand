import { ACTIVITY_KEY, DEFAULT_SETTINGS, readSettings, type Activity } from "./settings.js";
import { siteName } from "./access.js";
import { ask, host, type Overview } from "./session-client.js";

const element = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const switches = ["on", "autoLocalhost", "controlEnabled", "screenshotsEnabled", "ghostCursor", "rewindEnabled", "volumeEnabled", "keyboardEnabled"] as const;
const command = { command: "npx", args: ["-y", "godshand"] };
const json = (key: string, extra = {}): string => JSON.stringify({ [key]: { "gods-hand": { ...extra, ...command } } }, null, 2);

const editors: Array<{ name: string; step: string; snippet: string; after: string }> = [
  { name: "Any editor", step: "Run this in a terminal. It finds the editors on this computer and connects them.", snippet: "npx -y godshand setup", after: "Then restart your editor." },
  { name: "VS Code", step: "Run this in a terminal.", snippet: "npx -y godshand setup vscode", after: "Then restart VS Code and use Agent mode in Copilot Chat." },
  { name: "Cursor", step: "Run this in a terminal.", snippet: "npx -y godshand setup cursor", after: "Then restart Cursor." },
  { name: "Antigravity", step: "Run this in a terminal.", snippet: "npx -y godshand setup antigravity", after: "Then quit Antigravity completely and open it again. It also adds the /gh command." },
  { name: "Claude Code", step: "Run this in a terminal. It also adds the /gh command.", snippet: "npx -y godshand setup claude-code", after: "Then start a new session and type /gh followed by what you need." },
  { name: "Other", step: "Add this to your editor's MCP settings.", snippet: json("mcpServers"), after: "Requires Node.js 20 or newer." },
];

function toast(message: string): void {
  element("status").textContent = message;
  setTimeout(() => { if (element("status").textContent === message) element("status").textContent = ""; }, 2_000);
}

function pickEditor(index: number): void {
  const editor = editors[index]!;
  element("editors").replaceChildren(...editors.map(({ name }, position) => {
    const button = document.createElement("button");
    button.textContent = name;
    button.setAttribute("aria-pressed", String(position === index));
    button.onclick = () => pickEditor(position);
    return button;
  }));
  element("step").textContent = editor.step;
  element("snippet").textContent = editor.snippet;
  element("after").textContent = editor.after;
}

function row(title: string, detail: string, action: string, run: () => Promise<unknown>): HTMLElement {
  const line = document.createElement("div");
  line.className = "row";
  const words = document.createElement("span");
  const name = document.createElement("b");
  name.className = "cut";
  name.textContent = title;
  const small = document.createElement("small");
  small.textContent = detail;
  words.append(name, small);
  const button = document.createElement("button");
  button.className = "btn";
  button.textContent = action;
  button.setAttribute("aria-label", `${action}: ${title}`);
  button.onclick = () => { void run().then(refresh).catch((error: Error) => toast(error.message)); };
  line.append(words, button);
  return line;
}

let shown = "";
async function refresh(): Promise<void> {
  const view = await ask<Overview>("overview");
  const stored = await chrome.storage.session.get({ [ACTIVITY_KEY]: [] });
  const activity = stored[ACTIVITY_KEY] as Activity[];
  // Rebuilding unchanged rows would drop keyboard focus and scroll position.
  const signature = JSON.stringify([view, activity]);
  if (signature === shown) return;
  shown = signature;

  const count = view.tabs.length;
  document.body.dataset.access = view.connected ? "ready" : "waiting";
  const all = view.mode === "all";
  if (all) document.body.dataset.access = !view.on ? "off" : view.connected ? "ready" : "waiting";
  for (const part of document.querySelectorAll<HTMLElement>("[data-mode]")) part.hidden = part.dataset.mode !== view.mode;
  for (const choice of document.querySelectorAll<HTMLInputElement>("input[name=access]")) choice.checked = choice.value === view.mode;
  element<HTMLInputElement>("on").checked = view.on;
  const { ownSites } = await readSettings();
  element("owned").replaceChildren(...ownSites.map((site) => row(site, "", "Remove", () => chrome.storage.local.set({ ownSites: ownSites.filter((name) => name !== site) }))));
  element("blocked").replaceChildren(...view.blocked.map((site) => row(site, "", "Allow", () => chrome.storage.local.set({ blockedSites: view.blocked.filter((name) => name !== site) }))));
  element("summary").textContent = all ? `${view.on ? "On" : "Off"}. ${view.connected ? "Connected to your editor." : "No editor is connected."}` : `${view.connected ? "Connected to your editor" : "No editor is connected"}. ${count === 0
    ? "Click the Gods Hand icon on a tab to switch it on." : `${count} ${count === 1 ? "tab is" : "tabs are"} switched on.`}`;
  element("tabs").replaceChildren(...(all ? [] : view.tabs).map((tab) => row(tab.title, host(tab.url), "Switch off", () => ask("disable", tab.tabId))));

  const log = document.createElement("div");
  log.className = activity.length ? "log" : "empty";
  if (activity.length === 0) log.textContent = "Nothing yet. What your editor does in your tabs is listed here until you close Chrome.";
  for (const item of [...activity].reverse()) {
    const time = document.createElement("time");
    time.textContent = new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const what = document.createElement("span");
    what.textContent = item.where ? `${item.what} · ${item.where}` : item.what;
    what.title = what.textContent;
    const outcome = document.createElement("i");
    outcome.textContent = item.failed ? "Failed" : "";
    log.append(time, what, outcome);
  }
  element("activity").replaceChildren(log);
}

async function load(): Promise<void> {
  const settings = await readSettings();
  for (const key of switches) {
    const input = element<HTMLInputElement>(key);
    input.checked = settings[key];
    input.onchange = () => { void chrome.storage.local.set({ [key]: input.checked }).then(() => toast("Saved")); };
  }
  for (const choice of document.querySelectorAll<HTMLInputElement>("input[name=access]")) {
    choice.onchange = () => { void chrome.storage.local.set({ access: choice.value }).then(refresh).then(() => toast("Saved")); };
  }
  element<HTMLFormElement>("own").onsubmit = (event) => {
    event.preventDefault();
    const field = element<HTMLInputElement>("ownSite");
    const typed = field.value.trim();
    const site = siteName(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`);
    if (!site || !site.includes(".")) { toast("Type a site such as myshop.com"); return; }
    void readSettings().then(({ ownSites }) => chrome.storage.local.set({ ownSites: [...new Set([...ownSites, site])] })).then(refresh).then(() => { field.value = ""; toast(`${site} is listed as yours`); });
  };
  element<HTMLFormElement>("block").onsubmit = (event) => {
    event.preventDefault();
    const field = element<HTMLInputElement>("blockSite");
    const typed = field.value.trim();
    const site = siteName(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`);
    if (!site || !/[.]|^localhost$/.test(site)) { toast("Type a site such as mybank.com"); return; }
    void readSettings().then(({ blockedSites }) => chrome.storage.local.set({ blockedSites: [...new Set([...blockedSites, site])] })).then(refresh).then(() => { field.value = ""; toast(`${site} is blocked`); });
  };
  const address = element<HTMLInputElement>("bridgeUrl");
  address.value = settings.bridgeUrl;
  address.onchange = () => {
    const value = address.value.trim() || DEFAULT_SETTINGS.bridgeUrl;
    if (!/^ws:\/\/127\.0\.0\.1:\d{1,5}\/bridge$/.test(value)) { toast("Not saved. Use ws://127.0.0.1:8765/bridge with your port"); return; }
    address.value = value;
    void chrome.storage.local.set({ bridgeUrl: value }).then(() => chrome.runtime.sendMessage({ type: "config-updated" })).then(() => toast("Saved"));
  };
  element("version").textContent = chrome.runtime.getManifest().version;
  element("extension-id").textContent = chrome.runtime.id;
  const shortcut = (await chrome.commands.getAll()).find(({ name }) => name === "toggle-tab")?.shortcut;
  element("shortcut").textContent = shortcut ? `${shortcut} turns Gods Hand on or off` : "Not set. Use it to turn Gods Hand on or off";
  element("shortcuts").onclick = () => { void chrome.tabs.create({ url: "chrome://extensions/shortcuts" }); };
  element("copy").onclick = () => { void navigator.clipboard.writeText(element("snippet").textContent ?? "").then(() => toast("Copied")); };
}

pickEditor(0);
void load().then(refresh).catch((error: Error) => toast(error.message));
setInterval(() => { void refresh().catch(() => undefined); }, 1_500);
