import { redactSecrets, redactUrl } from "../observation/redaction.js";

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

interface TrackedRequest extends FailedRequest { startedAt: number; load: number }
interface TabCapture {
  startedAt: string;
  load: number;
  issues: DebugIssue[];
  requests: Map<string, TrackedRequest>;
  /** One line per finished request, oldest first. */
  finished: string[];
  scripts: Map<string, string>;
  lastDocumentRequest?: string;
  waiters: Set<() => void>;
  dialog?: { type: string; message: string };
}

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
  public requests(tabId: number): string[] { return [...this.tabs.get(tabId)?.finished ?? []]; }
  public scriptUrl(tabId: number, scriptId: string): string | undefined { return this.tabs.get(tabId)?.scripts.get(scriptId); }
  public dialog(tabId: number): { type: string; message: string } | undefined { return this.tabs.get(tabId)?.dialog; }
  public get cursor(): number { return this.seq; }

  /** Chrome replays the messages it already holds, so errors from before this call are included. */
  public async start(tabId: number): Promise<void> {
    if (this.tabs.has(tabId) && !this.starting.has(tabId)) return;
    const pending = this.starting.get(tabId);
    if (pending) return pending;
    const work = (async () => {
      this.tabs.set(tabId, { startedAt: new Date().toISOString(), load: 1, issues: [], requests: new Map(), finished: [], scripts: new Map(), waiters: new Set() });
      try {
        await this.transport.send(tabId, "Network.enable", { maxPostDataSize: 16_384 });
        await this.transport.send(tabId, "Page.enable");
        await this.transport.send(tabId, "Runtime.enable");
        await this.transport.send(tabId, "Log.enable");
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

  public handle(tabId: number, method: string, params: Json): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    switch (method) {
      case "Runtime.consoleAPICalled": return this.onConsole(tab, params);
      case "Debugger.scriptParsed": if (text(params.url)) tab.scripts.set(String(params.scriptId), String(params.url)); return;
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
    // After a reload the old page's errors are history, unless the caller asked for everything since a point.
    const current = options.since === undefined ? matching.filter((issue) => issue.load === tab.load) : matching;
    const now = Date.now();
    return {
      active: true,
      watchingSince: tab.startedAt,
      cursor: this.seq,
      ...(tab.dialog === undefined ? {} : { openDialog: tab.dialog }),
      issues: [...current].sort((a, b) => b.seq - a.seq).slice(0, limit),
      omitted: Math.max(0, current.length - limit),
      beforeLastReload: matching.length - current.length,
      pendingRequests: [...tab.requests.values()]
        .filter((request) => request.load === tab.load && now - request.startedAt > SLOW_REQUEST_MS && !["EventSource", "WebSocket"].includes(request.type ?? ""))
        .slice(0, 10)
        .map(({ startedAt, load: _load, ...request }) => ({ ...request, waitingMs: now - startedAt })),
    };
  }

  /** Resolves when an error or warning newer than `since` arrives, or on timeout. */
  public async waitForIssue(tabId: number, since: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const found = (): boolean => this.tabs.get(tabId)?.issues.some((issue) => issue.seq > since && issue.level !== "info") === true;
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
    const { at, load = tab.load, ...rest } = issue;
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
  }

  private onFailed(tab: TabCapture, params: Json): void {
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
    }
    tab.requests.delete(id);
  }

  private remember(tab: TabCapture, request: TrackedRequest, outcome: string): void {
    tab.finished.push(`${outcome} ${request.method} ${request.url} (${request.type ?? "Other"}, ${Date.now() - request.startedAt}ms)`);
    if (tab.finished.length > 150) tab.finished.shift();
  }

  private addRequest(tab: TabCapture, tracked: TrackedRequest): void {
    const { startedAt, load, ...request } = tracked;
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
