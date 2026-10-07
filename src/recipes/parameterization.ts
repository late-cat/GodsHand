/**
 * Privacy-preserving compilation helpers for structured semantic traces.
 *
 * This module deliberately returns recipe templates, not captured values. A
 * fill/select value is represented by a parameter placeholder even when the
 * value looks public; the value is only ever used to decide whether the trace
 * is safe to accept and is never copied into the returned object.
 */

export interface SemanticTraceAction {
  kind: string;
  inputMode?: unknown;
  value?: unknown;
  key?: unknown;
  expected?: unknown;
  [key: string]: unknown;
}

export interface SemanticTraceEvent {
  query: unknown;
  role?: unknown;
  action: SemanticTraceAction;
}

export interface ParameterizedSemanticStep {
  kind: "semantic_action";
  find: { query: string; role?: string; limit: 1 };
  act: Record<string, unknown>;
}

export interface ParameterizedSemanticTrace {
  steps: unknown[];
  family: "form" | "semantic.control_action" | "semantic.button_click" | "scroll" | "drag_drop";
  parameterNames: string[];
  parameterSchema: Record<string, { type: "text" | "email" | "number" | "phone" | "key"; required: true; sensitive: boolean }>;
  verificationMode: "dispatch" | "strict";
}

const SUPPORTED_ACTIONS = new Set(["click", "fill", "select", "press", "scroll", "drag_drop", "drag", "drop"]);
const PUBLIC_KEYS = new Set([
  "Enter", "Escape", "Tab", "Backspace", "Delete", "Space", " ", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
  "Home", "End", "PageUp", "PageDown", "Shift", "Control", "Alt", "Meta",
]);

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function normalized(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** The same volatile/secret guard used by the compiler, kept local and reusable. */
export function safeParameterText(value: unknown, max = 256): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return undefined;
  if (/(?:password|secret|token|api[_-]?key|authorization|bearer)/i.test(value) || /\S+@\S+/.test(value)) return undefined;
  if (/^(?:ref|snapshot|capture|screenshot|document|tab|action|sequence|receipt)[_:=-]/i.test(value)) return undefined;
  if (/^[A-Za-z0-9_-]{32,}$/.test(value) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(value)) return undefined;
  return value;
}

export function safeLocator(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return undefined;
  // A locator is public page structure. It may contain words such as
  // "token" (for a token field), but it must not look like the token itself.
  if (/\S+@\S+/.test(value) || /^(?:ref|snapshot|capture|screenshot|document|tab|action|sequence|receipt)[_:=-]/i.test(value)) return undefined;
  if (/^[A-Za-z0-9_-]{32,}$/.test(value) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(value)) return undefined;
  return value;
}

function safeRole(value: unknown): string | undefined {
  const role = safeParameterText(value, 64);
  return role === undefined || !/^[a-z][a-z0-9_-]*$/i.test(role) ? undefined : role;
}

function slug(value: string): string {
  return normalized(value)
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}

/** Infer a bounded, stable parameter name without inspecting/storing its value. */
export function inferParameterName(query: unknown, role: unknown, kind: string, used = new Set<string>()): string {
  const queryText = typeof query === "string" ? slug(query) : "";
  const roleText = typeof role === "string" ? slug(role) : "";
  // Generic search/text controls historically used {{value}} and remain a
  // useful compatibility fallback. Labelled form controls receive a stable
  // field-specific name.
  const generic = new Set(["", "search", "input", "text", "textbox", "field"]);
  let base = queryText && !generic.has(queryText) ? queryText : roleText && !generic.has(roleText) ? roleText : kind === "select" ? "selection" : "value";
  if (base === "button" || base === "combobox") base = kind === "select" ? "selection" : "value";
  if (!/^[a-z][a-z0-9_]*$/i.test(base)) base = "value";
  let name = base;
  let suffix = 2;
  while (used.has(name)) name = `${base}_${suffix++}`;
  used.add(name);
  return name;
}

function safeExpected(value: unknown): Record<string, unknown> | undefined {
  const expected = asRecord(value);
  const kind = expected.kind;
  if (kind === "refVisible" || kind === "refEnabled" || kind === "revisionAtLeast") return undefined;
  if (kind !== "text" && kind !== "textGone" && kind !== "url" && kind !== "stable") return undefined;
  const result: Record<string, unknown> = { kind };
  if (kind !== "stable") {
    const text = safeParameterText(expected.value, 512);
    if (text === undefined) return undefined;
    result.value = text;
  }
  if (kind === "stable" && typeof expected.stableMs === "number" && Number.isInteger(expected.stableMs) && expected.stableMs >= 50 && expected.stableMs <= 30_000) {
    result.stableMs = expected.stableMs;
  }
  return result;
}

function semanticLocator(value: unknown): Record<string, string> | undefined {
  const locator = asRecord(value);
  const query = safeLocator(locator.query);
  if (query === undefined) return undefined;
  const role = locator.role === undefined ? undefined : safeRole(locator.role);
  if (locator.role !== undefined && role === undefined) return undefined;
  return { query, ...(role === undefined ? {} : { role }) };
}

function dragTemplate(action: SemanticTraceAction): Record<string, unknown> | undefined {
  const source = semanticLocator(action.source ?? action.from);
  const target = semanticLocator(action.target ?? action.to);
  if (source === undefined || target === undefined) return undefined;
  // This is intentionally a structured template. The current recipe schema
  // does not yet admit drag_drop steps; callers can use this result to report
  // that contract gap without falling back to coordinate-only input.
  return { kind: "semantic_drag_drop", source: { ...source, limit: 1 }, target: { ...target, limit: 1 } };
}

function actionTemplate(event: SemanticTraceEvent, used: Set<string>): Record<string, unknown> | undefined {
  const action = asRecord(event.action) as SemanticTraceAction;
  if (typeof action.kind !== "string" || !SUPPORTED_ACTIONS.has(action.kind)) return undefined;
  const kind = action.kind;
  if (kind === "drag_drop" || kind === "drag" || kind === "drop") return dragTemplate(action);

  const result: Record<string, unknown> = { kind };
  if (action.inputMode === "native" || action.inputMode === "logical") result.inputMode = action.inputMode;
  if (kind === "fill" || kind === "select") {
    // Do not retain action.value, including safe-looking public values.
    result.value = `{{${inferParameterName(event.query, event.role, kind, used)}}}`;
  } else if (kind === "press") {
    if (typeof action.key !== "string" || action.key.length === 0 || action.key.length > 64) return undefined;
    const key = action.key;
    const publicKey = PUBLIC_KEYS.has(key) || (Array.from(key).length === 1 && !/[\u0000-\u001f\u007f]/.test(key));
    if (!publicKey || safeParameterText(key, 64) === undefined) return undefined;
    // The recipe contract intentionally requires press keys to be runtime
    // parameters. The key is validated as a public keyboard token above, then
    // discarded rather than copied into the candidate.
    used.add("key");
    result.key = "{{key}}";
  } else if (kind === "scroll") {
    if (["up", "down", "left", "right"].includes(String(action.direction))) result.direction = action.direction;
    if (typeof action.amount === "number" && Number.isInteger(action.amount) && action.amount >= 1 && action.amount <= 10_000) result.amount = action.amount;
  }
  const expected = safeExpected(action.expected);
  if (expected !== undefined) result.expected = expected;
  return result;
}

function parameterType(query: unknown, kind: string): "text" | "email" | "number" | "phone" | "key" {
  if (kind === "press") return "key";
  const text = typeof query === "string" ? query.toLowerCase() : "";
  if (/e[- ]?mail/.test(text)) return "email";
  if (/phone|mobile|telephone|tel/.test(text)) return "phone";
  if (/number|amount|age|quantity|zip|postal|code/.test(text)) return "number";
  return "text";
}

function isSubmit(event: SemanticTraceEvent): boolean {
  const action = asRecord(event.action);
  if (action.kind !== "click") return false;
  const query = typeof event.query === "string" ? event.query : "";
  const role = typeof event.role === "string" ? event.role : "";
  return /^(?:button|submit)$/i.test(role) || /\b(?:submit|send|continue|save|confirm|finish|next)\b/i.test(query);
}

/** Compile semantic events into schema-shaped templates without storing values. */
export function parameterizeSemanticTrace(events: readonly SemanticTraceEvent[]): ParameterizedSemanticTrace | undefined {
  if (events.length === 0 || events.length > 16) return undefined;
  // A retrying agent may overwrite the same stable control several times while
  // recovering from a stale revision. Keep only the last successful overwrite
  // in an uninterrupted fill/select run; clicks, presses, scrolls and other
  // controls are barriers and must remain observable recipe steps.
  const distilled: SemanticTraceEvent[] = [];
  for (const event of events) {
    const kind = String(asRecord(event.action).kind);
    const previous = distilled[distilled.length - 1];
    const previousAction = previous === undefined ? {} : asRecord(previous.action);
    const sameTarget = previous !== undefined && normalized(String(previous.query)) === normalized(String(event.query)) &&
      String(previous.role ?? "") === String(event.role ?? "") && ["fill", "select"].includes(String(previousAction.kind));
    if (sameTarget && ["fill", "select"].includes(kind)) distilled[distilled.length - 1] = event;
    else distilled.push(event);
  }
  events = distilled;
  const used = new Set<string>();
  const parameterSchema: ParameterizedSemanticTrace["parameterSchema"] = {};
  const steps: unknown[] = [];
  let hasVerification = false;
  for (const event of events) {
    const query = safeLocator(event.query);
    if (query === undefined) return undefined;
    const role = event.role === undefined ? undefined : safeRole(event.role);
    if (event.role !== undefined && role === undefined) return undefined;
    const act = actionTemplate(event, used);
    if (act === undefined) return undefined;
    if (act.expected !== undefined) hasVerification = true;
    for (const [key, value] of Object.entries(act)) {
      if (typeof value !== "string") continue;
      const match = /^\{\{([A-Za-z][A-Za-z0-9_]*)\}\}$/.exec(value);
      if (match) parameterSchema[match[1]!] = { type: parameterType(event.query, String(asRecord(event.action).kind)), required: true, sensitive: true };
    }
    if (act.kind === "semantic_drag_drop") {
      steps.push(act);
    } else {
      steps.push({ find: { query, ...(role === undefined ? {} : { role }), limit: 1 }, act, kind: "semantic_action" });
    }
  }

  const actions = events.map((event) => String(asRecord(event.action).kind));
  const hasDrag = actions.some((kind) => ["drag_drop", "drag", "drop"].includes(kind));
  const hasScroll = actions.some((kind) => kind === "scroll");
  const hasFormValue = actions.some((kind) => kind === "fill" || kind === "select");
  const family = hasDrag
    ? "drag_drop"
    : hasScroll && actions.every((kind) => kind === "scroll")
      ? "scroll"
      : hasFormValue && events.some(isSubmit)
        ? "form"
        : actions.every((kind) => kind === "click")
          ? "semantic.button_click"
          : "semantic.control_action";
  return { steps, family, parameterNames: [...used], parameterSchema, verificationMode: hasVerification ? "strict" : "dispatch" };
}
