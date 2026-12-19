import { auditTraffic, type Exchange } from "./traffic-audit.js";
import { redactSecrets, redactUrl } from "../observation/redaction.js";
import { readJson, saysItFailed } from "../observation/soft-failure.js";
import { privateFields } from "../observation/safety.js";

/** What one debugger connection needs; kept narrow so capture can be tested without Chrome. */
export interface DebugTransport {
  send(tabId: number, method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface DebugIssue {
  seq: number;
  kind: "exception" | "console" | "browser" | "network";
  level: "error" | "warning" | "info";
  message: string;
  count: number;
  at: string;
  /** Comes from an advert, a tracker or a blocker rather than the site. */
  noise?: string;
  /** Page load this belongs to; lower than the current one means before the last reload. */
  load: number;
  where?: string;
  stack?: string[];
  request?: FailedRequest;
}

export interface FailedRequest {
  method: string;
  url: string;
  type?: string;
  status?: number;
  failure?: string;
  durationMs?: number;
  startedBy?: string[];
  /** Field names only: request bodies regularly hold passwords and personal data. */
  sentFields?: string[];
  responseBody?: string;
}

interface TrackedRequest extends FailedRequest { startedAt: number; load: number; json?: boolean }
interface TabCapture {
  startedAt: string;
  softChecks?: number;
  exposed?: Map<string, string[]>;
  load: number;
  issues: DebugIssue[];
  requests: Map<string, TrackedRequest>;
  /** One line per finished request, oldest first. */
  finished: string[];
  exchanges: Exchange[];
  /** Counts of listeners and elements, to see whether they only ever grow. */
  counts: Array<{ at: number; load: number; listeners: number; nodes: number }>;
  /** Set while errors the page catches itself are being watched. */
  hunting?: { until: number; pauses: number; timer: ReturnType<typeof setTimeout> };
  scripts: Map<string, string>;
  lastDocumentRequest?: string;
  mainFrame?: string;
  /** The page being loaded in place of this one. */
  leaving?: { id: string; at: number };
  waiters: Set<() => void>;
  dialog?: { type: string; message: string };
  site: string;
  /** When the page last sent or received something, ignoring adverts. */
  traffic: number;
}

export function isAdHost(url: string): boolean {
  try { return AD_HOSTS.test(new URL(url).hostname); } catch { return false; }
}

type SiteOf = (url: string) => string;
const AD_HOSTS = /(^|\.)(doubleclick|googlesyndication|googleadservices|googletagmanager|googletagservices|google-analytics|adservice|adnxs|adsrvr|amazon-adsystem|criteo|taboola|outbrain|pubmatic|rubiconproject|openx|casalemedia|scorecardresearch|quantserve|moatads|adsafeprotected|smartadserver|yieldmo|sharethrough|3lift|bidswitch|id5-sync|hotjar|clarity|segment|mixpanel|chartbeat|newrelic|nr-data|demdex|everesttech|ads?|adserver|tracking|analytics|pixel)\./i;

const MAX_ISSUES = 300;
const MAX_REQUESTS = 500;
const MAX_MESSAGE = 1_500;
const MAX_BODY = 2_000;
const STACK_LINES = 8;
const SLOW_REQUEST_MS = 5_000;

type Json = Record<string, unknown>;
const record = (value: unknown): Json => (typeof value === "object" && value !== null ? value as Json : {});
const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
const clip = (value: string, limit: number): string => (value.length > limit ? `${value.slice(0, limit)}…` : value);
const clean = (value: string, limit = MAX_MESSAGE): string => clip(redactSecrets(value), limit);

function remoteText(value: unknown): string {
  const item = record(value);
  if (item.type === "string") return String(item.value ?? "");
  if (item.subtype === "error") return text(item.description) ?? "Error";
  const preview = record(item.preview);
  if (Array.isArray(preview.properties)) {
    const isArray = preview.subtype === "array";
    const parts = preview.properties.map((raw) => {
      const property = record(raw);
      return isArray ? String(property.value ?? property.type) : `${String(property.name)}: ${String(property.value ?? property.type)}`;
    });
    if (preview.overflow === true) parts.push("…");
    return isArray ? `[${parts.join(", ")}]` : `{${parts.join(", ")}}`;
  }
  if ("value" in item) return JSON.stringify(item.value) ?? "undefined";
  return text(item.description) ?? text(item.unserializableValue) ?? String(item.type ?? "");
}

/** Applies console format specifiers, so `%c` styling does not bury the message. */
export function formatConsoleArguments(values: unknown[]): string {
  const rest = [...values];
  const first = record(rest[0]);
  if (first.type !== "string" || !/%[sdifoOc]/.test(String(first.value))) return rest.map(remoteText).join(" ");
  rest.shift();
  const head = String(first.value).replace(/%([sdifoOc%])/g, (match, kind: string) => {
    if (kind === "%") return "%";
    if (rest.length === 0) return match;
    const value = remoteText(rest.shift());
    return kind === "c" ? "" : value;
  });
  return [head, ...rest.map(remoteText)].join(" ");
}

function location(url: unknown, line: unknown, column: unknown): string | undefined {
  const source = text(url);
  if (!source) return undefined;
  // CDP positions are zero-based; editors and stack traces are one-based.
  return `${redactUrl(source)}${typeof line === "number" ? `:${line + 1}${typeof column === "number" ? `:${column + 1}` : ""}` : ""}`;
}

function frames(stackTrace: unknown): string[] {
  const lines: string[] = [];
  let current = record(stackTrace);
  while (lines.length < STACK_LINES) {
    for (const raw of Array.isArray(current.callFrames) ? current.callFrames : []) {
      const frame = record(raw);
      // The recorder wraps fetch and console on localhost; the caller is the frame after it.
      if (String(frame.url ?? "").startsWith("chrome-extension://")) continue;
      const at = location(frame.url, frame.lineNumber, frame.columnNumber);
      if (at && lines.length < STACK_LINES) lines.push(`${text(frame.functionName) ?? "(anonymous)"} (${at})`);
    }
    if (!current.parent) break;
    current = record(current.parent);
    lines.push(`— ${text(current.description) ?? "async"} —`);
  }
  return lines;
}

function fieldNames(postData: unknown): string[] | undefined {
  const body = text(postData);
  if (!body) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null) return Object.keys(Array.isArray(parsed) ? record(parsed[0]) : parsed).slice(0, 40);
  } catch { /* Not JSON. */ }
  return /^[\w.%[\]-]+=/.test(body) ? [...new Set(new URLSearchParams(body).keys())].slice(0, 40) : undefined;
}

/** Records what the DevTools Console and Network panels would show for a tab. */
export class DebugCapture {
  private readonly tabs = new Map<number, TabCapture>();
  private readonly starting = new Map<number, Promise<void>>();
  private seq = 0;

  public constructor(private readonly transport: DebugTransport) {}

  public isActive(tabId: number): boolean { return this.tabs.has(tabId); }
  /** Patterns across requests, and things that only grow. */
  public async silent(tabId: number, siteOf: SiteOf): Promise<string[]> {
    const tab = this.tabs.get(tabId);
    if (!tab) return [];
    await this.count(tabId, tab);
    const found = auditTraffic(tab.exchanges, (url) => !tab.site || siteOf(url) === tab.site);
    const [first, last] = [tab.counts.find(({ load }) => load === tab.load), tab.counts.at(-1)];
    if (first && last && last.at - first.at > 3_000) {
      const [listeners, nodes, seconds] = [last.listeners - first.listeners, last.nodes - first.nodes, (last.at - first.at) / 1_000];
      // A page that is still building itself grows too, so look whether it goes on.
      let growing = listeners > 500 && listeners / seconds > 20;
      if (growing) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await this.count(tabId, tab);
        growing = tab.counts.at(-1)!.listeners - last.listeners > 30;
      }
      if (growing) found.push(`Memory leak: ${listeners} more event listeners and ${Math.max(0, nodes)} more elements than ${Math.round(seconds)}s ago. Something creates them repeatedly and never removes them, for example in a timer or on every render`);
    }
    return found;
  }

  private async count(tabId: number, tab: TabCapture): Promise<void> {
    try {
      await this.transport.send(tabId, "Performance.enable");
      const { metrics } = await this.transport.send(tabId, "Performance.getMetrics") as { metrics: Array<{ name: string; value: number }> };
      const value = (name: string): number => metrics.find((metric) => metric.name === name)?.value ?? 0;
      tab.counts.push({ at: Date.now(), load: tab.load, listeners: value("JSEventListeners"), nodes: value("Nodes") });
      if (tab.counts.length > 50) tab.counts.splice(1, 1);
    } catch { /* Only this check is missing then. */ }
  }

  /**
   * Reports errors that the page's own code catches and hides. Chrome pauses at each one
   * for a moment, which slows a page down, so it lasts a minute or a hundred errors.
   */
  public async hunt(tabId: number): Promise<boolean> {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    if (tab.hunting) return true;
    await this.transport.send(tabId, "Debugger.enable");
    await this.transport.send(tabId, "Debugger.setPauseOnExceptions", { state: "all" });
    tab.hunting = { until: Date.now() + 60_000, pauses: 0, timer: setTimeout(() => { void this.endHunt(tabId); }, 60_000) };
    return false;
  }

  public isHunting(tabId: number): boolean { return this.tabs.get(tabId)?.hunting !== undefined; }

  public async endHunt(tabId: number): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab?.hunting) return;
    clearTimeout(tab.hunting.timer);
    delete tab.hunting;
    await this.transport.send(tabId, "Debugger.disable").catch(() => undefined);
  }

  private onPaused(tabId: number, tab: TabCapture, params: Json): void {
    void this.transport.send(tabId, "Debugger.resume").catch(() => undefined);
    const data = record(params.data);
    if (!["exception", "promiseRejection"].includes(String(params.reason)) || data.uncaught === true) return;
    const [frame] = Array.isArray(params.callFrames) ? params.callFrames.map(record) : [];
    const place = record(frame?.location);
    const url = text(frame?.url) ?? tab.scripts.get(String(place.scriptId));
    const what = (text(data.description) ?? text(data.value) ?? "an error").split("\n")[0]!;
    this.add(tab, { kind: "exception", level: "warning", load: tab.load, message: clean(`Caught and hidden by the page's own code: ${what}`),
      ...(url ? { where: `${text(frame?.functionName) ?? "(anonymous)"} (${redactUrl(url)}:${Number(place.lineNumber) + 1}:${Number(place.columnNumber) + 1})` } : {}) });
    if (tab.hunting && (tab.hunting.pauses += 1) >= 100) void this.endHunt(tabId);
  }

  /** What the page asked its own server for and got, on this load: the addresses worth asking again without a sign-in. */
  public asked(tabId: number, origin: string): string[] {
    const urls = (this.tabs.get(tabId)?.exchanges ?? []).filter(({ method, url, type, status }) => method === "GET" && status === 200 && ["Fetch", "XHR"].includes(type ?? "") && url.startsWith(`${origin}/`) && !/redacted/.test(url)).map(({ url }) => url);
    const byPath = new Map(urls.map((url) => [url.split("?")[0], url]));
    return [...byPath.values()].slice(-8);
  }
  public exposed(tabId: number): Array<[string, string[]]> { return [...this.tabs.get(tabId)?.exposed ?? []]; }
  public requests(tabId: number): string[] { return [...this.tabs.get(tabId)?.finished ?? []]; }
  public scriptUrl(tabId: number, scriptId: string): string | undefined { return this.tabs.get(tabId)?.scripts.get(scriptId); }
  /**
   * Apps that run on a server redraw after it answers. If the page has been talking
   * since the action, give it a moment of silence, but never hold up a chatty one.
   */
  public async quiet(tabId: number, since: number, limitMs = 2_500): Promise<void> {
    const end = Date.now() + limitMs;
    for (;;) {
      const tab = this.tabs.get(tabId);
      const last = tab?.traffic ?? 0;
      // Silence while a question is still unanswered is not the end of it.
      // A link was followed: what the agent wants to see is the next page, not this one.
      const leaving = (tab?.leaving?.at ?? 0) >= since;
      const unanswered = leaving || [...tab?.requests.values() ?? []].some((request) => request.startedAt >= since && ["Fetch", "XHR"].includes(request.type ?? "") && !isAdHost(request.url));
      if (last < since || Date.now() >= end + (leaving ? 5_000 : 0) || (!unanswered && Date.now() - last > 300)) return;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }
  /**
   * A form or a link asks for its page within a few milliseconds of the click. When that
   * happened, this waits for the new page, so the next step does not act on the old one.
   */
  public async arrived(tabId: number, since: number, limitMs = 8_000): Promise<boolean> {
    const leaving = (): boolean => (this.tabs.get(tabId)?.leaving?.at ?? 0) >= since;
    const started = Date.now();
    const load = this.tabs.get(tabId)?.load;
    while (!leaving() && this.tabs.get(tabId)?.load === load && Date.now() - started < 120) await new Promise((resolve) => setTimeout(resolve, 15));
    if (!leaving() && this.tabs.get(tabId)?.load === load) return false;
    while (leaving() && Date.now() - started < limitMs) await new Promise((resolve) => setTimeout(resolve, 30));
    return true;
  }
  public setSite(tabId: number, site: string): void { const tab = this.tabs.get(tabId); if (tab && site) tab.site = site; }
  public dialog(tabId: number): { type: string; message: string } | undefined { return this.tabs.get(tabId)?.dialog; }
  public get cursor(): number { return this.seq; }

  /** Chrome replays the messages it already holds, so errors from before this call are included. */
  public async start(tabId: number): Promise<void> {
    if (this.tabs.has(tabId) && !this.starting.has(tabId)) return;
    const pending = this.starting.get(tabId);
    if (pending) return pending;
    const work = (async () => {
      this.tabs.set(tabId, { startedAt: new Date().toISOString(), load: 1, issues: [], requests: new Map(), site: "", traffic: 0, finished: [], exchanges: [], counts: [], scripts: new Map(), waiters: new Set() });
      try {
        await this.transport.send(tabId, "Network.enable", { maxPostDataSize: 16_384 });
        await this.transport.send(tabId, "Page.enable");
        const tree = record(await this.transport.send(tabId, "Page.getFrameTree"));
        const mainFrame = text(record(record(tree.frameTree).frame).id);
        if (mainFrame !== undefined) this.tabs.get(tabId)!.mainFrame = mainFrame;
        await this.transport.send(tabId, "Runtime.enable");
        await this.transport.send(tabId, "Log.enable");
        const started = this.tabs.get(tabId);
        if (started) void this.count(tabId, started);
      } catch (error) {
        this.stop(tabId);
        throw error;
      }
    })().finally(() => this.starting.delete(tabId));
    this.starting.set(tabId, work);
    return work;
  }

  public stop(tabId: number): void {
    const tab = this.tabs.get(tabId);
    this.tabs.delete(tabId);
    for (const wake of tab?.waiters ?? []) wake();
  }

  private siteOf: SiteOf = () => "";

  /** Names the outsider behind an issue, or nothing when it could be the site's own fault. */
  private outsider(tab: TabCapture, issue: { where?: string; message: string; request?: FailedRequest }): string | undefined {
    const address = issue.request?.url ?? /https?:\/\/[^\s)]+/.exec(issue.where ?? "")?.[0];
    if (!address) return undefined;
    let host = "";
    try { host = new URL(address).hostname; } catch { return undefined; }
    if (AD_HOSTS.test(host) || /BLOCKED_BY_CLIENT/.test(`${issue.message} ${issue.request?.failure ?? ""}`)) return host;
    if (!tab.site || this.siteOf(address) === tab.site) return undefined;
    // The site's own code calling another service is the site's business.
    const caller = /https?:\/\/[^\s)]+/.exec(issue.request?.startedBy?.[0] ?? "")?.[0];
    if (issue.request) return caller && this.siteOf(caller) === tab.site ? undefined : ["Fetch", "XHR", "Script", "Stylesheet"].includes(issue.request.type ?? "") && !caller ? undefined : host;
    return undefined;
  }

  public handle(tabId: number, method: string, params: Json, siteOf?: SiteOf): void {
    if (siteOf) this.siteOf = siteOf;
    const talking = this.tabs.get(tabId);
    if (talking && (/^Network\.webSocketFrame(Sent|Received)$/.test(method) || (method === "Network.requestWillBeSent" && !isAdHost(String(record(params.request).url ?? "")))
      || (/^Network\.loading(Finished|Failed)$/.test(method) && talking.requests.has(String(params.requestId))))) talking.traffic = Date.now();
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    switch (method) {
      case "Runtime.consoleAPICalled": return this.onConsole(tab, params);
      case "Debugger.scriptParsed": if (text(params.url)) tab.scripts.set(String(params.scriptId), String(params.url)); return;
      case "Debugger.paused": return this.onPaused(tabId, tab, params);
      case "Runtime.exceptionThrown": return this.onException(tab, params);
      case "Log.entryAdded": return this.onLog(tab, record(params.entry));
      case "Runtime.executionContextsCleared": return this.onNewDocument(tab);
      case "Page.javascriptDialogOpening": tab.dialog = { type: String(params.type), message: clean(String(params.message ?? ""), 500) }; return;
      case "Page.javascriptDialogClosed": delete tab.dialog; return;
      case "Network.requestWillBeSent": return this.onRequest(tab, params);
      case "Network.responseReceived": return this.onResponse(tab, params);
      case "Network.loadingFailed": return this.onFailed(tab, params);
      case "Network.loadingFinished": return void this.onFinished(tabId, tab, params);
    }
  }

  public read(tabId: number, options: { since?: number | undefined; includeLogs?: boolean | undefined; limit?: number | undefined } = {}): Json {
    const tab = this.tabs.get(tabId);
    if (!tab) return { active: false, issues: [], pendingRequests: [], cursor: this.seq };
    const limit = options.limit ?? 30;
    const matching = tab.issues.filter((issue) => issue.seq > (options.since ?? 0) && (options.includeLogs || issue.level !== "info"));
    const loud = (issue: DebugIssue): boolean => options.includeLogs === true || issue.noise === undefined;
    // After a reload the old page's errors are history, unless the caller asked for everything since a point.
    const recent = options.since === undefined ? matching.filter((issue) => issue.load === tab.load) : matching;
    const current = recent.filter(loud);
    const hosts = new Map<string, number>();
    for (const issue of recent) if (!loud(issue)) hosts.set(issue.noise!, (hosts.get(issue.noise!) ?? 0) + issue.count);
    const now = Date.now();
    return {
      active: true,
      watchingSince: tab.startedAt,
      cursor: this.seq,
      ...(tab.dialog === undefined ? {} : { openDialog: tab.dialog }),
      issues: [...current].sort((a, b) => b.seq - a.seq).slice(0, limit),
      omitted: Math.max(0, current.length - limit),
      beforeLastReload: matching.length - recent.length,
      ...(hosts.size ? { adsAndTrackers: `${[...hosts.values()].reduce((sum, count) => sum + count, 0)} errors from ${[...hosts.keys()].slice(0, 4).join(", ")}${hosts.size > 4 ? ` and ${hosts.size - 4} more` : ""} are left out. They are rarely the cause; includeLogs shows them` } : {}),
      pendingRequests: [...tab.requests.values()]
        .filter((request) => request.load === tab.load && now - request.startedAt > SLOW_REQUEST_MS && !["EventSource", "WebSocket"].includes(request.type ?? ""))
        .slice(0, 10)
        .filter((request) => !AD_HOSTS.test(new URL(request.url).hostname)).map(({ startedAt, load: _load, ...request }) => ({ ...request, waitingMs: now - startedAt })),
    };
  }

  /** Resolves when an error or warning newer than `since` arrives, or on timeout. */
  public async waitForIssue(tabId: number, since: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const found = (): boolean => this.tabs.get(tabId)?.issues.some((issue) => issue.seq > since && issue.level !== "info" && issue.noise === undefined) === true;
    const deadline = Date.now() + timeoutMs;
    while (!found()) {
      const tab = this.tabs.get(tabId);
      const remaining = deadline - Date.now();
      if (!tab || remaining <= 0 || signal?.aborted) return false;
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(timer); tab.waiters.delete(done); signal?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, remaining);
        tab.waiters.add(done);
        signal?.addEventListener("abort", done, { once: true });
      });
    }
    return true;
  }

  private add(tab: TabCapture, issue: Omit<DebugIssue, "seq" | "count" | "at" | "load"> & { at?: number | undefined; load?: number }): void {
    const { at, load = tab.load, ...told } = issue;
    // Browsers ask for this by themselves, and most pages in development have none.
    if (/\/favicon\.ico(\?|$)/.test(`${told.where ?? ""} ${(told as { request?: FailedRequest }).request?.url ?? ""}`)) told.level = "info";
    const noise = this.outsider(tab, told as { where?: string; message: string; request?: FailedRequest });
    const rest = { ...told, ...(noise === undefined ? {} : { noise }) };
    const same = tab.issues.find((other) => other.load === load && other.kind === rest.kind && other.message === rest.message && other.where === rest.where);
    const time = new Date(at ?? Date.now()).toISOString();
    if (same) {
      Object.assign(same, rest, { count: same.count + 1, at: time, seq: ++this.seq });
    } else {
      tab.issues.push({ seq: ++this.seq, ...rest, count: 1, at: time, load });
      if (tab.issues.length > MAX_ISSUES) {
        const info = tab.issues.findIndex((other) => other.level === "info");
        tab.issues.splice(info >= 0 ? info : 0, 1);
      }
    }
    if (rest.level !== "info") for (const wake of [...tab.waiters]) wake();
  }

  private onConsole(tab: TabCapture, params: Json): void {
    const type = String(params.type);
    if (type === "clear" || type === "endGroup") return;
    const stack = frames(params.stackTrace);
    this.add(tab, {
      kind: "console",
      level: type === "error" || type === "assert" ? "error" : type === "warning" ? "warning" : "info",
      message: clean(formatConsoleArguments(Array.isArray(params.args) ? params.args : [])),
      at: typeof params.timestamp === "number" ? params.timestamp : undefined,
      ...(stack[0] === undefined ? {} : { where: stack[0] }),
      ...(stack.length > 1 ? { stack } : {}),
    });
  }

  private onException(tab: TabCapture, params: Json): void {
    const details = record(params.exceptionDetails);
    const description = details.exception === undefined ? undefined : remoteText(details.exception);
    const stack = frames(details.stackTrace);
    const where = stack[0] ?? location(details.url, details.lineNumber, details.columnNumber);
    this.add(tab, {
      kind: "exception",
      level: "error",
      // The description repeats the stack; keep the message and report the frames once.
      message: clean([text(details.text), description?.split("\n    at ")[0]].filter(Boolean).join(" ")),
      at: typeof params.timestamp === "number" ? params.timestamp : undefined,
      ...(where === undefined ? {} : { where }),
      ...(stack.length > 1 ? { stack } : {}),
    });
  }

  private onLog(tab: TabCapture, entry: Json): void {
    // A tracked request reports the same failure with its status, body and caller.
    const requestId = text(entry.networkRequestId);
    if (requestId && tab.requests.has(requestId)) return;
    const where = location(entry.url, entry.lineNumber, undefined);
    this.add(tab, {
      kind: entry.source === "network" ? "network" : "browser",
      level: entry.level === "error" ? "error" : entry.level === "warning" ? "warning" : "info",
      message: clean(String(entry.text ?? "")),
      at: typeof entry.timestamp === "number" ? entry.timestamp : undefined,
      ...(where === undefined ? {} : { where }),
    });
  }

  private onNewDocument(tab: TabCapture): void {
    tab.exchanges = [];
    delete tab.leaving;
    tab.load += 1;
    const document = tab.lastDocumentRequest === undefined ? undefined : tab.requests.get(tab.lastDocumentRequest);
    tab.requests.clear();
    tab.scripts.clear();
    if (document && tab.lastDocumentRequest) tab.requests.set(tab.lastDocumentRequest, { ...document, load: tab.load });
  }

  private onRequest(tab: TabCapture, params: Json): void {
    const id = String(params.requestId);
    const request = record(params.request);
    const url = String(request.url ?? "");
    if (!/^(https?|wss?):/.test(url)) return;
    if (params.type === "Document") tab.lastDocumentRequest = id;
    // Adverts load pages too, in frames of their own.
    if (params.type === "Document" && params.frameId === tab.mainFrame) tab.leaving = { id, at: Date.now() };
    const startedBy = frames(record(params.initiator).stack);
    const sentFields = fieldNames(request.postData);
    tab.requests.set(id, {
      method: String(request.method ?? "GET"),
      url: redactUrl(url),
      startedAt: Date.now(),
      load: tab.load,
      ...(text(params.type) === undefined ? {} : { type: String(params.type) }),
      ...(startedBy.length === 0 ? {} : { startedBy }),
      ...(sentFields === undefined ? {} : { sentFields }),
    });
    if (tab.requests.size > MAX_REQUESTS) tab.requests.delete(tab.requests.keys().next().value!);
  }

  private onResponse(tab: TabCapture, params: Json): void {
    const request = tab.requests.get(String(params.requestId));
    const status = record(params.response).status;
    if (request && typeof status === "number") request.status = status;
    if (request && /json/i.test(String(record(params.response).mimeType ?? ""))) request.json = true;
  }

  private onFailed(tab: TabCapture, params: Json): void {
    if (tab.leaving?.id === String(params.requestId)) delete tab.leaving;
    const id = String(params.requestId);
    const request = tab.requests.get(id);
    tab.requests.delete(id);
    if (request) this.remember(tab, request, params.canceled === true ? "cancelled" : "failed");
    // Navigations and aborted fetches cancel requests routinely; they are not faults.
    if (!request || params.canceled === true) return;
    const cors = text(record(params.corsErrorStatus).corsError);
    const failure = [text(params.errorText), cors && `CORS: ${cors}`, text(params.blockedReason) && `blocked: ${String(params.blockedReason)}`].filter(Boolean).join(", ");
    this.addRequest(tab, { ...request, failure: failure || "failed" });
  }

  private async onFinished(tabId: number, tab: TabCapture, params: Json): Promise<void> {
    if (tab.leaving?.id === String(params.requestId)) delete tab.leaving;
    const id = String(params.requestId);
    const request = tab.requests.get(id);
    if (!request) return;
    this.remember(tab, request, String(request.status ?? "done"));
    const failed = request.status !== undefined && request.status >= 400;
    if (failed) {
      try {
        const response = record(await this.transport.send(tabId, "Network.getResponseBody", { requestId: id }));
        const body = text(response.body);
        if (body && response.base64Encoded !== true) request.responseBody = clean(body, MAX_BODY);
      } catch { /* The body is optional detail; the status already identifies the failure. */ }
      this.addRequest(tab, request);
    } else if (request.json && ["Fetch", "XHR"].includes(request.type ?? "") && Number(params.encodedDataLength ?? 0) < 20_000 && !isAdHost(request.url) && (tab.softChecks = (tab.softChecks ?? 0) + 1) <= 300) {
      // "200 OK" with an answer that says it failed raises no error anywhere, so it is read here.
      try {
        const response = record(await this.transport.send(tabId, "Network.getResponseBody", { requestId: id }));
        const json = response.base64Encoded === true ? undefined : readJson(text(response.body));
        // Seen in passing: an answer that hands the browser something that sounds private.
        const exposed = privateFields(json);
        if (exposed.length > 0 && (tab.exposed ??= new Map()).size < 20) tab.exposed.set(`${request.method} ${request.url.split("?")[0]}`, exposed);
        const said = saysItFailed(json);
        if (said !== undefined) {
          const { startedAt: _startedAt, load: _load, json: _json, ...told } = request;
          this.add(tab, { kind: "network", level: "warning", load: request.load, message: clean(`${request.method} ${request.url} answered ${request.status ?? 200}, but its answer says it failed: ${said}. If the page went on as if it had worked, it does not check the answer`),
            ...(request.startedBy?.[0] === undefined ? {} : { where: request.startedBy[0] }), request: { ...told, responseBody: clean(text(response.body) ?? "", MAX_BODY) } });
        }
      } catch { /* Only this check is missing then. */ }
    }
    tab.requests.delete(id);
  }

  private remember(tab: TabCapture, request: TrackedRequest, outcome: string): void {
    tab.finished.push(`${outcome} ${request.method} ${request.url} (${request.type ?? "Other"}, ${Date.now() - request.startedAt}ms)`);
    if (tab.finished.length > 150) tab.finished.shift();
    if (isAdHost(request.url) || request.load !== tab.load) return;
    tab.exchanges.push({ method: request.method, url: request.url, startedAt: request.startedAt, endedAt: Date.now(), ...(request.status === undefined ? {} : { status: request.status }), ...(request.type === undefined ? {} : { type: request.type }), ...(request.startedBy?.[0] === undefined ? {} : { caller: request.startedBy[0] }) });
    if (tab.exchanges.length > 400) tab.exchanges.shift();
  }

  private addRequest(tab: TabCapture, tracked: TrackedRequest): void {
    const { startedAt, load, json: _json, ...request } = tracked;
    const caller = request.startedBy?.[0];
    this.add(tab, {
      kind: "network",
      level: "error",
      message: `${request.method} ${request.url} → ${request.status ?? request.failure ?? "failed"}`,
      load,
      ...(caller === undefined ? {} : { where: caller }),
      request: { ...request, durationMs: Date.now() - startedAt },
    });
  }
}
