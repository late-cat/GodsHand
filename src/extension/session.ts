import { ask, host, type Overview } from "./session-client.js";

const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const toggle = element<HTMLButtonElement>("toggle");
let current: Overview["current"] = null;
let busy = false;
let view: Overview | undefined;

/** One switch for everything, and a way to keep the agent away from the site in view. */
function showAll(view: Overview): void {
  element("state").textContent = !view.on ? "Off" : view.connected ? "Connected to your editor" : "No editor connected";
  element("title").textContent = view.on ? "Gods Hand is on" : "Gods Hand is off";
  element("detail").textContent = view.on ? "Your editor can open and use any website" : "Your editor can't see or use Chrome";
  toggle.setAttribute("aria-checked", String(view.on));
  toggle.setAttribute("aria-label", "Let my editor use Chrome");
  toggle.disabled = busy;
  element("connect").hidden = view.connected || !view.on;
  element("others").hidden = true;
  const site = current?.site ?? "";
  element("site").hidden = !site || !view.on;
  element("siteText").textContent = current?.blocked ? `${site} is blocked` : site;
  element("siteAction").textContent = current?.blocked ? "Allow" : "Block this site";
}

async function blockSite(): Promise<void> {
  if (!view || !current?.site) return;
  const { site, blocked } = current;
  // Allowing a page also has to lift a block on the site above it.
  const sites = blocked ? view.blocked.filter((name) => name !== site && !site.endsWith(`.${name}`)) : [...view.blocked, site];
  await chrome.storage.local.set({ blockedSites: sites });
  await refresh();
}

function show(next: Overview): void {
  view = next;
  current = view.current;
  const access = current?.access ?? "off";
  document.body.dataset.access = access;
  if (view.mode === "all") { showAll(view); return; }
  element("site").hidden = true;
  element("state").textContent = !view.connected ? "No editor connected" : access === "ready" ? "Your editor can use this tab" : "Connected to your editor";
  element("title").textContent = current?.webPage ? host(current.url) : "This page can't be used";
  element("detail").textContent = !current?.webPage ? "Open a website to switch it on"
    : access === "off" ? "Off. Your editor can't see this tab"
      : current.automatic ? "On automatically for localhost" : "On for any site you open in this tab";
  toggle.setAttribute("aria-checked", String(access !== "off"));
  toggle.setAttribute("aria-label", `Let my editor use ${element("title").textContent}`);
  toggle.disabled = busy || !current?.webPage;
  element("connect").hidden = view.connected;

  const others = view.tabs.filter((tab) => tab.tabId !== current?.tabId);
  element("others").hidden = others.length === 0;
  element("tabs").replaceChildren(...others.map((tab) => {
    const row = document.createElement("div");
    row.className = "tab";
    const open = document.createElement("button");
    const name = document.createElement("b");
    name.textContent = tab.title;
    open.append(name);
    open.title = `Go to ${host(tab.url)}`;
    open.onclick = () => { void chrome.tabs.update(tab.tabId, { active: true }).then(async (found) => { if (found) await chrome.windows.update(found.windowId, { focused: true }); }); };
    const off = document.createElement("button");
    off.className = "icon";
    off.textContent = "✕";
    off.title = "Switch off";
    off.setAttribute("aria-label", `Switch off ${tab.title}`);
    off.onclick = () => { void change("disable", tab.tabId); };
    row.append(open, off);
    return row;
  }));
}

async function refresh(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  show(await ask<Overview>("overview", tab?.id));
}

async function change(action: "enable" | "disable", tabId: number): Promise<void> {
  if (busy) return;
  busy = true;
  toggle.disabled = true;
  element("message").textContent = "";
  try { await ask(action, tabId); }
  catch (error) { element("message").textContent = (error as Error).message; }
  finally { busy = false; await refresh().catch(() => undefined); }
}

toggle.onclick = () => {
  if (view?.mode === "all") { void chrome.storage.local.set({ on: !view.on }).then(refresh); return; }
  if (current) void change(current.access === "off" ? "enable" : "disable", current.tabId);
};
element("siteAction").onclick = () => { void blockSite(); };
element("settings").onclick = () => { void chrome.runtime.openOptionsPage(); };
element("how").onclick = () => { void chrome.runtime.openOptionsPage(); };
const failed = (error: unknown): void => { element("message").textContent = (error as Error).message; };
void refresh().catch(failed);
// An editor can connect or drop while the popup is open.
setInterval(() => { if (!busy) void refresh().catch(failed); }, 1_500);
