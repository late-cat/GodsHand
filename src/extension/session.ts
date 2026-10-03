import type { TabSession, TabSessionMetadata } from "./session-manager.js";

type GrantedTab = TabSession & TabSessionMetadata;
type SessionAction = "status" | "enable" | "disable" | "select" | "list";

function control<T extends HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error("GodsHand session popup is incomplete");
  return element;
}

const activeTitle = control("#active-title");
const activeDetail = control("#active-detail");
const activeAccess = control("#active-access");
const activeReason = control("#active-reason");
const selectedTitle = control("#selected-title");
const selectedDetail = control("#selected-detail");
const grantedTabs = control("#granted-tabs");
const grantedEmpty = control("#granted-empty");
const status = control("#status");
const enableButton = control<HTMLButtonElement>("#enable");
const disableButton = control<HTMLButtonElement>("#disable");
const refreshButton = control<HTMLButtonElement>("#refresh");

let busy = false;
let activeTabId: number | null = null;
let activeEnabled: boolean | null = null;
let selectedTabId: number | null = null;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tabId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
}

function bounded(value: unknown, fallback: string, limit = 256): string {
  return typeof value === "string" && value.length > 0 ? value.slice(0, limit) : fallback;
}

function origin(value: string | undefined | null): string {
  try {
    const result = value ? new URL(value).origin : "null";
    return result === "null" ? "Origin unavailable" : result;
  } catch {
    return "Origin unavailable";
  }
}

function reasonText(value: unknown): string {
  switch (value) {
    case "NOT_ENABLED": return "Enable this tab to grant access.";
    case "USER_DISABLED": return "Access was disabled for this tab.";
    case "ORIGIN_CHANGED": return "The origin changed. Enable this tab again to restore access.";
    case "ORIGIN_UNAVAILABLE": return "The tab's web origin is unavailable. Open a readable web page and enable it again.";
    case "TAB_CLOSED": return "The tab is no longer available.";
    case "NO_SELECTED_TAB": return "Select a tab that already has access.";
    default: return bounded(value, "");
  }
}

async function request(action: SessionAction, target?: number): Promise<Record<string, unknown>> {
  const response: unknown = await chrome.runtime.sendMessage({
    type: "session-control",
    action,
    ...(target === undefined ? {} : { tabId: target }),
  });
  if (!record(response) || response.ok !== true) {
    throw new Error(record(response) ? bounded(response.error, "Session control is unavailable") : "Session control is unavailable");
  }
  return response;
}

function parseGranted(value: unknown): GrantedTab | undefined {
  if (!record(value) || !tabId(value.tabId) || typeof value.authorizedAt !== "string" || typeof value.epoch !== "string") return;
  return {
    tabId: value.tabId,
    origin: typeof value.origin === "string" ? value.origin.slice(0, 2048) : null,
    authorizedAt: value.authorizedAt.slice(0, 64),
    epoch: value.epoch.slice(0, 128),
    title: bounded(value.title, `Tab ${value.tabId}`),
    url: typeof value.url === "string" ? value.url.slice(0, 2048) : null,
    windowId: typeof value.windowId === "number" ? value.windowId : -1,
    active: value.active === true,
    discarded: value.discarded === true,
    frozen: value.frozen === true,
  };
}

function updateControls(): void {
  refreshButton.disabled = busy;
  enableButton.disabled = busy || activeTabId === null || activeEnabled !== false;
  disableButton.disabled = busy || activeTabId === null || activeEnabled !== true;
  for (const button of grantedTabs.querySelectorAll<HTMLButtonElement>("button")) {
    button.disabled = busy || Number(button.dataset.tabId) === selectedTabId;
  }
}

function showGranted(tabs: GrantedTab[]): void {
  grantedTabs.replaceChildren();
  grantedEmpty.hidden = tabs.length > 0;
  grantedEmpty.textContent = "No tabs have access. Enable the browser-active tab to begin.";
  for (const tab of tabs) {
    const item = document.createElement("li");
    const heading = document.createElement("div");
    heading.className = "tab-heading";
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = tab.title;
    const select = document.createElement("button");
    select.type = "button";
    select.dataset.tabId = String(tab.tabId);
    select.textContent = tab.tabId === selectedTabId ? "Selected" : "Select";
    select.setAttribute("aria-label", tab.tabId === selectedTabId ? `Selected control tab: ${tab.title}` : `Select control tab: ${tab.title}`);
    select.addEventListener("click", () => { void perform("select", tab.tabId); });
    heading.append(title, select);
    const detail = document.createElement("p");
    detail.className = "detail";
    detail.textContent = `Tab ${tab.tabId} · ${tab.origin ?? origin(tab.url)}`;
    const access = document.createElement("p");
    access.className = "detail";
    const labels = ["Access enabled"];
    if (tab.tabId === activeTabId) labels.push("browser-active");
    if (tab.tabId === selectedTabId) labels.push("control target");
    if (tab.discarded || tab.frozen) labels.push("suspended; resume manually");
    access.textContent = labels.join(" · ");
    item.append(heading, detail, access);
    grantedTabs.append(item);
  }
}

async function readState(): Promise<void> {
  const current = (await chrome.tabs.query({ active: true, currentWindow: true })).find((tab) => tabId(tab.id));
  activeTabId = current?.id ?? null;
  activeEnabled = null;
  activeTitle.textContent = current ? bounded(current.title, `Tab ${activeTabId}`) : "No browser-active tab";
  activeDetail.textContent = current ? `Tab ${activeTabId} · ${origin(current.url)}` : "";
  activeAccess.textContent = "Access status unavailable";
  activeAccess.removeAttribute("data-enabled");
  activeReason.textContent = "";
  const [access, listing] = await Promise.all([
    activeTabId === null ? Promise.resolve(null) : request("status", activeTabId),
    request("list"),
  ]);
  if (!Array.isArray(listing.tabs) || (listing.selectedTabId !== null && !tabId(listing.selectedTabId))) {
    throw new Error("The granted-tab list is unavailable");
  }
  if (access && (typeof access.enabled !== "boolean" || access.tabId !== activeTabId)) {
    throw new Error("The active tab's access status is unavailable");
  }
  selectedTabId = listing.selectedTabId as number | null;
  const tabs = listing.tabs.flatMap((value: unknown) => {
    const tab = parseGranted(value);
    return tab ? [tab] : [];
  });
  const selected = tabs.find((tab) => tab.tabId === selectedTabId);
  if (selectedTabId !== null && !selected) throw new Error("The selected control tab is unavailable. Refresh to inspect the current state.");
  selectedTitle.textContent = selected ? selected.title : "No control tab selected";
  selectedDetail.textContent = selected ? `Tab ${selected.tabId} · ${selected.origin ?? origin(selected.url)} · access enabled` : "Select a granted tab below.";
  if (access) {
    activeEnabled = access.enabled === true;
    activeAccess.textContent = activeEnabled ? "Access enabled" : "Access disabled";
    activeAccess.dataset.enabled = String(activeEnabled);
    const suspended = record(access.tab) && (access.tab.discarded === true || access.tab.frozen === true);
    activeReason.textContent = activeEnabled
      ? suspended ? "This tab is suspended. Resume it manually before sending requests." : ""
      : reasonText(access.disabledReason ?? access.lastRevocationReason);
  } else {
    activeAccess.textContent = "No tab available";
  }
  showGranted(tabs);
}

function showUnavailable(error: unknown): void {
  activeEnabled = null;
  selectedTabId = null;
  activeAccess.textContent = "Access status unavailable";
  activeAccess.removeAttribute("data-enabled");
  activeReason.textContent = "";
  selectedTitle.textContent = "Control target unavailable";
  selectedDetail.textContent = "";
  grantedTabs.replaceChildren();
  grantedEmpty.hidden = false;
  grantedEmpty.textContent = "Unable to read granted tabs. Refresh to inspect the current state.";
  status.textContent = error instanceof Error ? error.message.slice(0, 256) : "Unable to read session state";
}

async function refresh(): Promise<void> {
  if (busy) return;
  busy = true;
  updateControls();
  try {
    await readState();
    status.textContent = "Tab access refreshed.";
  } catch (error) {
    showUnavailable(error);
  } finally {
    busy = false;
    updateControls();
  }
}

async function perform(action: "enable" | "disable" | "select", target: number): Promise<void> {
  if (busy) return;
  busy = true;
  updateControls();
  status.textContent = "Updating tab access…";
  try {
    await request(action, target);
    // Re-read actual access/selection before claiming an operation completed.
    const confirmed = await request(action === "select" ? "list" : "status", action === "select" ? undefined : target);
    if (action === "select" ? confirmed.selectedTabId !== target : confirmed.tabId !== target || confirmed.enabled !== (action === "enable")) {
      throw new Error("The requested state could not be confirmed. Refresh before continuing.");
    }
    await readState();
    status.textContent = action === "select" ? "Control tab selected." : action === "enable" ? "Tab access enabled." : "Tab access disabled.";
  } catch (error) {
    // Inspect after a failed/ambiguous response; never replay the action automatically.
    try { await readState(); } catch { showUnavailable(error); }
    status.textContent = `${error instanceof Error ? error.message.slice(0, 200) : "Could not confirm the operation"} Refresh before continuing.`;
  } finally {
    busy = false;
    updateControls();
  }
}

enableButton.addEventListener("click", () => { if (activeTabId !== null) void perform("enable", activeTabId); });
disableButton.addEventListener("click", () => { if (activeTabId !== null) void perform("disable", activeTabId); });
refreshButton.addEventListener("click", () => { void refresh(); });
window.addEventListener("focus", () => { void refresh(); });
void refresh();
