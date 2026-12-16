export interface TabSession {
  tabId: number;
  origin: string | null;
  authorizedAt: string;
  epoch: string;
  /** "tab": the user switched this tab on, so access follows it to any site.
   * "local": switched on automatically, and only while it shows a local page.
   * "all": covered by the main switch, for as long as that is on. */
  scope: AccessScope;
}
export type AccessScope = "tab" | "local" | "all";

export interface TabSessionMetadata {
  title: string;
  url: string | null;
  windowId: number;
  active: boolean;
  discarded: boolean;
  frozen: boolean;
}

export interface TabSessionList {
  selectedTabId: number | null;
  tabs: Array<TabSession & TabSessionMetadata>;
}

export interface TabSessionManagerOptions {
  /** Settles before anything is restored, so old access is judged by the current settings. */
  ready?: () => Promise<unknown>;
  /** A reason that overrides every grant, such as a blocked site. */
  denied?: (url: string | undefined) => string | undefined;
  /** Whether the main switch covers this page. */
  covered?: (url: string | undefined) => boolean;
  onRevoke?: (session: TabSession, reason: string) => Promise<void> | void;
  /** Access or selection changed for this tab. */
  onChange?: (tabId: number) => Promise<void> | void;
}

interface Revocation {
  tabId: number;
  reason: string;
  revokedAt: string;
}

interface StoredRegistry {
  version: 1;
  selectedTabId: number | null;
  tabs: TabSession[];
  revocations: Revocation[];
}

const REGISTRY_KEY = "godsHandTabSessions";
const LEGACY_SESSION_KEY = "godsHandSession";
const LEGACY_AUTHORIZED_TAB_KEY = "godsHandAuthorizedTab";
const MAX_REVOCATIONS = 100;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validTabId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
}

function requireTabId(value: number): void {
  if (!validTabId(value)) throw sessionError("INVALID_TAB_ID", "A valid Chrome tab ID is required");
}

function sessionError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function originFromUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.origin === "null" ? null : url.origin;
  } catch {
    return null;
  }
}

/** Development servers on this machine. Matches the manifest's host permissions. */
export function isLocalUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    const { protocol, hostname } = new URL(value);
    return (protocol === "http:" || protocol === "https:") && (hostname === "localhost" || hostname === "127.0.0.1" || (protocol === "http:" && hostname.endsWith(".localhost")));
  } catch {
    return false;
  }
}

function validOrigin(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length <= 2048 && originFromUrl(value) === value);
}

function validTime(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function storedSession(value: unknown, legacy = false): TabSession | undefined {
  if (!record(value) || !validTabId(value.tabId) || !validOrigin(value.origin) || !validTime(value.authorizedAt)) return;
  if (legacy && value.enabled !== true) return;
  if (!legacy && (typeof value.epoch !== "string" || value.epoch.length === 0 || value.epoch.length > 128)) return;
  return {
    tabId: value.tabId,
    origin: value.origin,
    authorizedAt: value.authorizedAt,
    epoch: legacy ? crypto.randomUUID() : value.epoch as string,
    scope: value.scope === "local" || value.scope === "all" ? value.scope : "tab",
  };
}

function tabMetadata(tab: chrome.tabs.Tab): TabSessionMetadata {
  let url: string | null = null;
  try {
    if (tab.url) {
      const parsed = new URL(tab.url);
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      url = parsed.href.slice(0, 2048);
    }
  } catch {
    // An unavailable URL is distinct from an empty but authorized page.
  }
  return {
    title: (tab.title || `Tab ${tab.id ?? ""}`).slice(0, 256),
    url,
    windowId: tab.windowId,
    active: tab.active === true,
    discarded: tab.discarded === true,
    frozen: tab.frozen === true,
  };
}

/** One instance per worker. Public async operations are serialized after a single restore. */
export class TabSessionManager {
  private readonly sessions = new Map<number, TabSession>();
  private readonly revocations = new Map<number, Revocation>();
  private readonly onRevoke: TabSessionManagerOptions["onRevoke"];
  private readonly onChange: TabSessionManagerOptions["onChange"];
  private readonly options: TabSessionManagerOptions;
  private restorePromise: Promise<void> | undefined;
  private restored = false;
  private transitionTail: Promise<void> = Promise.resolve();
  private selection: number | null = null;

  constructor(options: TabSessionManagerOptions = {}) {
    this.options = options;
    this.onRevoke = options.onRevoke;
    this.onChange = options.onChange;
    // Register synchronously so MV3 can wake the worker for these lifecycle events.
    chrome.tabs.onRemoved.addListener((tabId) => {
      void this.disable(tabId, "TAB_CLOSED").catch(() => undefined);
    });
    chrome.tabs.onUpdated.addListener((tabId, change) => {
      if (change.url === undefined && change.status !== "complete") return;
      void this.transition(async () => {
        const session = this.sessions.get(tabId);
        if (!session) return;
        if (change.url !== undefined && session.scope === "local" && !isLocalUrl(change.url)) {
          await this.revoke(session, "ORIGIN_CHANGED");
        } else {
          await this.validate(session);
        }
      }).catch(() => undefined);
    });
  }

  get selectedTabId(): number | null {
    return this.selection;
  }

  initialise(): Promise<void> {
    this.restorePromise ??= this.restore();
    return this.restorePromise;
  }

  /** Enable adds access; it selects the tab only when there is no selected target. */
  enable(tabId: number, scope: AccessScope = "tab"): Promise<TabSession> {
    return this.transition(async () => {
      requireTabId(tabId);
      const existing = this.sessions.get(tabId);
      if (existing && await this.validate(existing)) {
        if (scope === "tab" && existing.scope !== "tab") { existing.scope = "tab"; await this.persist(); }
        return { ...existing };
      }
      let tab: chrome.tabs.Tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        throw sessionError("TAB_CLOSED", "The tab is no longer available");
      }
      const origin = originFromUrl(tab.url);
      if (!origin) throw sessionError("ORIGIN_UNAVAILABLE", "Open the toolbar on a readable web page before enabling access");
      if (tab.pendingUrl && originFromUrl(tab.pendingUrl) !== origin) {
        throw sessionError("TAB_NAVIGATING", "Wait for navigation to finish before enabling this tab");
      }
      const session: TabSession = { tabId, origin, authorizedAt: new Date().toISOString(), epoch: crypto.randomUUID(), scope };
      const previousSelection = this.selection;
      const previousRevocation = this.revocations.get(tabId);
      this.sessions.set(tabId, session);
      this.revocations.delete(tabId);
      if (this.selection === null) this.selection = tabId;
      try {
        await this.persist();
      } catch (error) {
        this.sessions.delete(tabId);
        this.selection = previousSelection;
        if (previousRevocation) this.revocations.set(tabId, previousRevocation);
        throw error;
      }
      await this.badge(tabId);
      return { ...session };
    });
  }

  disable(tabId: number, reason = "USER_DISABLED"): Promise<void> {
    return this.transition(async () => {
      requireTabId(tabId);
      const session = this.sessions.get(tabId);
      if (session) await this.revoke(session, reason);
      else await this.badge(tabId);
    });
  }

  /** Selection never creates access and never activates a browser tab. */
  select(tabId: number): Promise<TabSession> {
    return this.transition(async () => {
      requireTabId(tabId);
      const session = await this.resolveCurrent(tabId);
      if (this.selection !== tabId) {
        const previousSelection = this.selection;
        this.selection = tabId;
        try {
          await this.persist();
        } catch (error) {
          this.selection = previousSelection;
          throw error;
        }
        await Promise.all([this.badge(tabId), ...(previousSelection === null ? [] : [this.badge(previousSelection)])]);
      }
      return { ...session };
    });
  }

  /** Applies changed settings to tabs that already have access. */
  recheck(): Promise<void> {
    return this.transition(async () => { for (const session of [...this.sessions.values()]) await this.validate(session); });
  }

  resolve(tabId?: number): Promise<TabSession> {
    return this.transition(async () => ({ ...await this.resolveCurrent(tabId) }));
  }

  /** Tabs the user explicitly turned off stay off until they turn them on again. */
  async blockedByUser(tabId: number): Promise<boolean> {
    await this.initialise();
    return ["USER_DISABLED", "DEBUGGER_DETACHED"].includes(this.revocations.get(tabId)?.reason ?? "");
  }

  /** Synchronous snapshot only; runtime operations must use resolve to revalidate access. */
  get(tabId?: number): TabSession | undefined {
    if (!this.restored) return;
    const target = tabId ?? this.selection;
    const session = target === null ? undefined : this.sessions.get(target);
    return session ? { ...session } : undefined;
  }

  /** Lists granted tabs only, with bounded metadata; it never enumerates all browser tabs. */
  list(): Promise<TabSessionList> {
    return this.transition(async () => {
      const tabs: TabSessionList["tabs"] = [];
      for (const session of [...this.sessions.values()]) {
        const tab = await this.validate(session);
        if (tab) tabs.push({ ...session, ...tabMetadata(tab) });
      }
      return { selectedTabId: this.selection, tabs };
    });
  }

  status(tabId?: number): Promise<Record<string, unknown>> {
    return this.transition(async () => {
      if (tabId !== undefined) requireTabId(tabId);
      const target = tabId ?? this.selection;
      let session = target === null ? undefined : this.sessions.get(target);
      let tab: chrome.tabs.Tab | undefined;
      if (session) {
        tab = await this.validate(session);
        if (!tab) session = undefined;
      } else if (target !== null) {
        try { tab = await chrome.tabs.get(target); } catch { /* Closed or inaccessible tab. */ }
      }
      const revocation = target === null ? undefined : this.revocations.get(target);
      const latest = [...this.revocations.values()].at(-1);
      const disabledReason = session ? null : revocation?.reason ?? (target === null ? "NO_SELECTED_TAB" : tab ? "NOT_ENABLED" : "TAB_CLOSED");
      return {
        enabled: session !== undefined,
        tabId: target,
        selectedTabId: this.selection,
        selected: session !== undefined && this.selection === target,
        origin: session?.origin ?? null,
        authorizedAt: session?.authorizedAt ?? null,
        epoch: session?.epoch ?? null,
        disabledReason,
        lastRevocationReason: revocation?.reason ?? (target === null ? latest?.reason ?? null : null),
        revokedAt: revocation?.revokedAt ?? null,
        lastRevocation: latest ? { ...latest } : null,
        tab: tab ? tabMetadata(tab) : null,
      };
    });
  }

  private transition<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.transitionTail.then(async () => {
      await this.initialise();
      return operation();
    });
    this.transitionTail = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private async restore(): Promise<void> {
    await this.options.ready?.();
    const [stored, local] = await Promise.all([
      chrome.storage.session.get([REGISTRY_KEY, LEGACY_SESSION_KEY, LEGACY_AUTHORIZED_TAB_KEY]),
      chrome.storage.local.get(LEGACY_AUTHORIZED_TAB_KEY),
    ]);
    const registry: unknown = stored[REGISTRY_KEY];
    if (Object.hasOwn(stored, REGISTRY_KEY)) {
      // Presence, including an empty/corrupt registry, prevents stale legacy grants from returning.
      if (record(registry) && registry.version === 1 && Array.isArray(registry.tabs)) {
        for (const value of registry.tabs) {
          const session = storedSession(value);
          if (session && !this.sessions.has(session.tabId)) this.sessions.set(session.tabId, session);
        }
        if (validTabId(registry.selectedTabId) && this.sessions.has(registry.selectedTabId)) this.selection = registry.selectedTabId;
        if (Array.isArray(registry.revocations)) {
          for (const value of registry.revocations.slice(-MAX_REVOCATIONS)) {
            if (!record(value) || !validTabId(value.tabId) || typeof value.reason !== "string" || !validTime(value.revokedAt)) continue;
            this.rememberRevocation({ tabId: value.tabId, reason: value.reason.slice(0, 256), revokedAt: value.revokedAt });
          }
        }
      }
    } else {
      // Local preferences alone cannot establish a current-browser grant. A live legacy
      // session is required; matching local metadata may repair its missing origin only.
      const value: unknown = Object.hasOwn(stored, LEGACY_SESSION_KEY) ? stored[LEGACY_SESSION_KEY] : stored[LEGACY_AUTHORIZED_TAB_KEY];
      const session = storedSession(value, true);
      const preference = storedSession(local[LEGACY_AUTHORIZED_TAB_KEY], true);
      if (session) {
        if (session.origin === null && preference?.tabId === session.tabId && preference.authorizedAt === session.authorizedAt) {
          session.origin = preference.origin;
        }
        this.sessions.set(session.tabId, session);
        this.selection = session.tabId;
      }
    }

    const revoked: Array<{ session: TabSession; reason: string }> = [];
    for (const session of [...this.sessions.values()]) {
      let tab: chrome.tabs.Tab | undefined;
      try { tab = await chrome.tabs.get(session.tabId); } catch { /* Closed since the last worker. */ }
      const reason = tab ? this.invalidReason(session, tab) : "TAB_CLOSED";
      if (reason) {
        this.sessions.delete(session.tabId);
        if (this.selection === session.tabId) this.selection = null;
        this.rememberRevocation({ tabId: session.tabId, reason, revokedAt: new Date().toISOString() });
        revoked.push({ session, reason });
      } else {
        this.revocations.delete(session.tabId);
      }
    }
    await this.persist();
    await Promise.allSettled([
      chrome.storage.session.remove([LEGACY_SESSION_KEY, LEGACY_AUTHORIZED_TAB_KEY]),
      chrome.storage.local.remove(LEGACY_AUTHORIZED_TAB_KEY),
    ]);
    await Promise.all([...this.sessions.keys(), ...this.revocations.keys()].map((tabId) => this.badge(tabId)));
    for (const entry of revoked) await this.onRevoke?.({ ...entry.session }, entry.reason);
    this.restored = true;
  }

  private async persist(): Promise<void> {
    const state: StoredRegistry = {
      version: 1,
      selectedTabId: this.selection,
      tabs: [...this.sessions.values()].map((session) => ({ ...session })),
      revocations: [...this.revocations.values()].map((revocation) => ({ ...revocation })),
    };
    await chrome.storage.session.set({ [REGISTRY_KEY]: state });
  }

  private invalidReason(session: TabSession, tab: chrome.tabs.Tab): string | undefined {
    const denied = this.options.denied?.(tab.url) ?? (tab.pendingUrl ? this.options.denied?.(tab.pendingUrl) : undefined);
    if (denied) return denied;
    if (session.scope === "tab") return;
    if (!originFromUrl(tab.url)) return "ORIGIN_UNAVAILABLE";
    if (session.scope === "all") return this.options.covered?.(tab.url) ? undefined : "SWITCHED_OFF";
    return isLocalUrl(tab.url) && (!tab.pendingUrl || isLocalUrl(tab.pendingUrl)) ? undefined : "ORIGIN_CHANGED";
  }

  private async validate(session: TabSession): Promise<chrome.tabs.Tab | undefined> {
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(session.tabId);
    } catch {
      await this.revoke(session, "TAB_CLOSED");
      return;
    }
    const origin = originFromUrl(tab.url);
    if (origin && origin !== session.origin && (session.scope !== "local" || isLocalUrl(origin))) {
      session.origin = origin;
      await this.persist();
    }
    const reason = this.invalidReason(session, tab);
    if (reason) {
      await this.revoke(session, reason);
      return;
    }
    return tab;
  }

  private async resolveCurrent(tabId?: number): Promise<TabSession> {
    if (tabId !== undefined) requireTabId(tabId);
    const target = tabId ?? this.selection;
    if (target === null) throw sessionError("SESSION_NOT_AUTHORIZED", this.options.covered?.("https://example.com/") ? "No web page is open. Open one with page_computer, action open_tab and a full url" : "No tab is switched on. Ask the user to open the page, click the Gods Hand icon and switch it on");
    const session = this.sessions.get(target);
    if (!session || !await this.validate(session)) {
      const reason = this.revocations.get(target)?.reason ?? "NOT_ENABLED";
      if (reason === "TAB_CLOSED") throw sessionError("TAB_CLOSED", "That tab was closed. Leave out tabId to use the tab that is open now");
      throw sessionError("TAB_NOT_AUTHORIZED", `This tab is switched off (${reason}). Ask the user to click the Gods Hand icon on it and switch it on`);
    }
    return session;
  }

  private rememberRevocation(revocation: Revocation): void {
    this.revocations.delete(revocation.tabId);
    this.revocations.set(revocation.tabId, revocation);
    while (this.revocations.size > MAX_REVOCATIONS) {
      const oldest = this.revocations.keys().next().value;
      if (oldest !== undefined) this.revocations.delete(oldest);
    }
  }

  private async revoke(session: TabSession, reason: string): Promise<void> {
    this.sessions.delete(session.tabId);
    if (this.selection === session.tabId) this.selection = null;
    const boundedReason = reason.trim().slice(0, 256) || "USER_DISABLED";
    this.rememberRevocation({ tabId: session.tabId, reason: boundedReason, revokedAt: new Date().toISOString() });
    try {
      await this.persist();
    } finally {
      // Cleanup still happens if persistence fails. In-memory access is already revoked.
      await this.badge(session.tabId);
      await this.onRevoke?.({ ...session }, boundedReason);
    }
  }

  private async badge(tabId: number): Promise<void> {
    await this.onChange?.(tabId);
  }
}
