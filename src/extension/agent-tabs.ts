/**
 * Tabs the agent opened. They sit together in their own tab group, so the user can
 * tell them from their own tabs. Kept in session storage because Chrome stops this
 * worker between tasks.
 */
const KEY = "agentTabs";
let state: { ids: number[]; group: number | null; from: Record<number, number> } = { ids: [], group: null, from: {} };
let loading: Promise<void> | undefined;

function load(): Promise<void> {
  loading ??= chrome.storage.session.get(KEY).then((stored) => {
    const saved = stored[KEY] as Partial<typeof state> | undefined;
    if (Array.isArray(saved?.ids)) state = { ids: saved.ids, group: typeof saved.group === "number" ? saved.group : null, from: saved.from ?? {} };
  });
  return loading;
}
const save = (): Promise<void> => chrome.storage.session.set({ [KEY]: state });

export async function isAgentTab(tabId: number): Promise<boolean> { await load(); return state.ids.includes(tabId); }

export async function forgetAgentTab(tabId: number): Promise<void> {
  await load();
  if (!state.ids.includes(tabId)) return;
  state.ids = state.ids.filter((id) => id !== tabId);
  delete state.from[tabId];
  await save();
}

/** The tab the agent was in when it opened this one, to go back to after closing it. */
export async function cameFrom(tabId: number): Promise<number | undefined> { await load(); return state.from[tabId]; }

/** Grouping is only for tidiness, so a failure there never stops the work. */
export async function addAgentTab(tabId: number, from?: number | null): Promise<void> {
  await load();
  if (typeof from === "number") state.from[tabId] = from;
  state.ids = [...state.ids.filter((id) => id !== tabId), tabId].slice(-200);
  try {
    if (state.group !== null) await chrome.tabs.group({ tabIds: [tabId], groupId: state.group }).catch(() => { state.group = null; });
    // After an update this worker has forgotten its group, but the tabs are still in it.
    if (state.group === null) {
      const [existing] = await chrome.tabGroups.query({ title: "Gods Hand", windowId: (await chrome.tabs.get(tabId)).windowId });
      if (existing) { await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id }); state.group = existing.id; }
    }
    if (state.group === null) {
      const { windowId } = await chrome.tabs.get(tabId);
      state.group = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
      await chrome.tabGroups.update(state.group, { title: "Gods Hand", color: "grey" });
    }
  } catch { /* For example an app window, which has no groups. */ }
  await save();
}

/** Opens next to the agent's other tabs, else in the window last used, else in a new window. */
export async function openAgentTab(url: string, from?: number | null): Promise<chrome.tabs.Tab & { newWindow?: true }> {
  await load();
  const group = state.group === null ? undefined : await chrome.tabGroups.get(state.group).catch(() => undefined);
  const windowId = group?.windowId ?? (await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined))?.id;
  let tab = windowId === undefined ? undefined : await chrome.tabs.create({ url, windowId, active: false }).catch(() => undefined);
  // Creating a tab in front also raises the window over other apps; choosing it afterwards does not.
  if (tab?.id !== undefined) await chrome.tabs.update(tab.id, { active: true }).catch(() => undefined);
  const alone = tab === undefined;
  tab ??= (await chrome.windows.create({ url, focused: false }))?.tabs?.[0];
  if (tab?.id === undefined) throw Object.assign(new Error("Chrome could not open a new tab"), { code: "TAB_NOT_OPENED", inputMayHaveBeenDispatched: false });
  await addAgentTab(tab.id, from);
  return alone ? { ...tab, newWindow: true } : tab;
}
