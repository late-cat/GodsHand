import type { NativeDiscovery, NativeToolDescriptor } from "../phase5/types.js";
import {
  canonicalJson, copyBoundedJson, isJsonObject, NATIVE_JSON_LIMITS, NativeSchemaError,
  parseToolSchema, validateToolInput,
} from "./schema.js";
import type { JsonObject, JsonValue } from "./schema.js";

const MAX_TOOLS = 40;
const MAX_REGISTRY_SCAN = 200;
const MAX_INVOCATIONS = 512;
const DISCOVERY_TIMEOUT_MS = 2_000;
const EXECUTION_TIMEOUT_MS = 12_000;
const UNAVAILABLE = "Native WebMCP is unsupported in this isolated content script: document.modelContext.getTools, executeTool, and toolchange event monitoring must all be available.";
const REDACTION_NOTICE = "Key-based redaction cannot detect secrets in free text, innocuously named fields, or encoded data. Review locally before sharing.";
const MESSAGES = {
  INVALID_REQUEST: "A bounded toolId, invocationId, and JSON object input are required.",
  UNSUPPORTED: UNAVAILABLE,
  DOCUMENT_CHANGED: "The document or origin changed. No tool was executed.",
  STALE_TOOL: "The tool registration or descriptor changed. Discover again and obtain fresh approval before calling.",
  DUPLICATE_INVOCATION: "This invocation ID was already claimed. It cannot be executed again; inspect the prior outcome instead of retrying.",
  INVOCATION_LIMIT: "This document reached its invocation limit. Prior invocation IDs are retained to prevent replay.",
  DISCOVERY_TIMEOUT: "WebMCP discovery exceeded its two-second deadline. No tool was executed.",
  DISCOVERY_FAILED: "WebMCP discovery could not safely read the current registry. No tool was executed.",
  OUTCOME_UNKNOWN: "The website callback may have run, but its outcome is unknown. Inspect the page before any further action; do not retry automatically.",
} as const;
const pageErrorCodes = new WeakMap<object, keyof typeof MESSAGES>();

/** All messages are extension-owned constants; never attach a page error/cause/result. */
export class PageNativeError extends Error {
  public constructor(public readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
    this.name = "PageNativeError";
    pageErrorCodes.set(this, code);
  }

  public static codeOf(error: unknown): keyof typeof MESSAGES | undefined {
    return typeof error === "object" && error !== null ? pageErrorCodes.get(error) : undefined;
  }
}

interface ModelContextApi {
  getTools(): unknown;
  executeTool(descriptor: object, input: Record<string, unknown>, options: { signal: AbortSignal }): unknown;
  addEventListener: EventTarget["addEventListener"];
  removeEventListener: EventTarget["removeEventListener"];
}
interface ContextBinding {
  api: ModelContextApi;
  getTools: ModelContextApi["getTools"];
  executeTool: ModelContextApi["executeTool"];
  addEventListener: ModelContextApi["addEventListener"];
  removeEventListener: ModelContextApi["removeEventListener"];
}
interface ToolSnapshot {
  raw: object;
  sourceWindow: Window;
  name: string;
  description: string;
  schema: JsonObject;
  annotations: Record<string, boolean>;
  fingerprint: string;
}
interface ToolReference extends ToolSnapshot {
  toolId: string;
  registration: number;
  context: ContextBinding;
}

function uuid(): string {
  // getRandomValues also works where the secure-context randomUUID convenience API is absent.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function boundedString(value: unknown, maxBytes: number, nonempty = false): value is string {
  return typeof value === "string" && value.length <= maxBytes && (!nonempty || value.trim().length > 0) &&
    new TextEncoder().encode(value).byteLength <= maxBytes;
}

/** A real race/deadline: rejecting does not depend on the callback honoring abort. */
function withDeadline<T>(operation: () => T | PromiseLike<T>, milliseconds: number,
  failure: "DISCOVERY_TIMEOUT" | "OUTCOME_UNKNOWN", controller?: AbortController): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const deadline = performance.now() + milliseconds;
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      controller?.signal.removeEventListener("abort", fail);
    };
    const fail = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new PageNativeError(failure));
      controller?.abort();
    };
    const timer = setTimeout(fail, milliseconds);
    controller?.signal.addEventListener("abort", fail, { once: true });
    if (controller?.signal.aborted) { fail(); return; }
    try {
      // Invoke synchronously, so the final registration check and execution have no await gap.
      const pending = operation();
      Promise.resolve(pending).then((result) => {
        if (settled) return;
        if (performance.now() >= deadline) { fail(); return; }
        settled = true;
        cleanup();
        resolve(result);
      }, () => {
        if (failure === "OUTCOME_UNKNOWN") { fail(); return; }
        if (settled) return;
        settled = true;
        cleanup();
        reject(new PageNativeError("DISCOVERY_FAILED"));
      });
    } catch {
      if (failure === "OUTCOME_UNKNOWN") { fail(); return; }
      if (settled) return;
      settled = true;
      cleanup();
      reject(new PageNativeError("DISCOVERY_FAILED"));
    }
  });
}

function redact(value: JsonValue): { data: JsonValue; keysRedacted: number } {
  let keysRedacted = 0;
  const sensitive = /password|passwd|passphrase|^pwd$|token|secret|cookie|authorization|^auth$|apikey|privatekey|seedphrase|^seed$|mnemonic|recoveryphrase|recoverycode|credential|sessionid|accesskey|securitycode|^cvv$|^cvc$|^otp$|onetimecode|socialsecurity|^ssn$/;
  const visit = (item: JsonValue): JsonValue => {
    if (Array.isArray(item)) return item.map(visit);
    if (!isJsonObject(item)) return item;
    const output: JsonObject = Object.create(null) as JsonObject;
    for (const [key, child] of Object.entries(item)) {
      if (sensitive.test(key.toLowerCase().replace(/[^a-z0-9]/g, ""))) {
        output[key] = "[REDACTED]";
        keysRedacted++;
      } else output[key] = visit(child);
    }
    return output;
  };
  return { data: visit(value), keysRedacted };
}

/**
 * Isolated-world adapter for the document.modelContext API documented 2026-09-21:
 * https://developer.chrome.com/docs/ai/webmcp/imperative-api
 * https://developer.chrome.com/docs/ai/webmcp/secure-tools
 *
 * The service worker must obtain a dedicated extension-UI, single-use approval
 * before call(), and retain returned data behind its review-and-share barrier.
 * This adapter cannot authenticate UI approval; annotations never authorize it.
 */
export class PageNativeTools {
  private readonly ownerDocument = document;
  private readonly ownerWindow = window;
  private readonly documentId = uuid();
  private readonly origin: string;
  private readonly invocations = new Set<string>();
  private readonly executing = new Set<AbortController>();
  private references = new Map<string, ToolReference>();
  private context: ContextBinding | undefined;
  private pendingDiscovery: Promise<NativeDiscovery> | undefined;
  private registration = 0;
  private hiddenDocument = false;

  public constructor() {
    const origin = this.ownerWindow.origin;
    this.origin = boundedString(origin, 2_048, true) ? origin : "null";
    this.ownerWindow.addEventListener("pagehide", () => {
      this.hiddenDocument = true;
      this.invalidate();
      for (const controller of this.executing) controller.abort();
    });
    this.ownerWindow.addEventListener("pageshow", () => {
      // A BFCache restore may keep this instance, but never revives old tool IDs.
      this.hiddenDocument = false;
      this.invalidate();
    });
  }

  private readonly onToolChange = (): void => { this.invalidate(); };

  public cancelPending(): void {
    this.invalidate();
    for (const controller of this.executing) controller.abort();
  }

  private invalidate(): void {
    this.registration++;
    this.references.clear();
  }

  private currentDocument(): boolean {
    try {
      return !this.hiddenDocument && document === this.ownerDocument && window === this.ownerWindow &&
        this.ownerDocument.defaultView === this.ownerWindow && this.ownerWindow.document === this.ownerDocument &&
        this.ownerWindow.origin === this.origin;
    } catch { return false; }
  }

  private readContext(): ContextBinding | undefined {
    const api = (this.ownerDocument as Document & { modelContext?: ModelContextApi }).modelContext;
    if (!api || typeof api.getTools !== "function" || typeof api.executeTool !== "function" ||
        typeof api.addEventListener !== "function" || typeof api.removeEventListener !== "function") return undefined;
    return { api, getTools: api.getTools, executeTool: api.executeTool,
      addEventListener: api.addEventListener, removeEventListener: api.removeEventListener };
  }

  private sameContext(left: ContextBinding | undefined, right: ContextBinding | undefined): boolean {
    return !!left && !!right && left.api === right.api && left.getTools === right.getTools &&
      left.executeTool === right.executeTool && left.addEventListener === right.addEventListener &&
      left.removeEventListener === right.removeEventListener;
  }

  private bindContext(): ContextBinding | undefined {
    const next = this.readContext();
    if (this.sameContext(this.context, next)) return this.context;
    this.invalidate();
    if (this.context) {
      try { this.context.removeEventListener.call(this.context.api, "toolchange", this.onToolChange); } catch { /* Fail closed below. */ }
    }
    this.context = undefined;
    if (next) {
      next.addEventListener.call(next.api, "toolchange", this.onToolChange);
      this.context = next;
    }
    return next;
  }

  private snapshot(raw: unknown): ToolSnapshot | undefined {
    if (typeof raw !== "object" || raw === null) return undefined;
    const field = (name: string): unknown => {
      const property = Object.getOwnPropertyDescriptor(raw, name);
      if (!property) return undefined;
      if (!("value" in property)) throw new PageNativeError("DISCOVERY_FAILED");
      return property.value as unknown;
    };
    // Missing metadata is not an invitation to assume the top-level/current frame.
    // Native descriptors are dictionaries; inherited fields/accessors are not trusted.
    if (field("origin") !== this.origin || field("window") !== this.ownerWindow) return undefined;
    const name = field("name");
    const description = field("description");
    if (!boundedString(name, 128, true) || !boundedString(description, 2_048)) return undefined;
    const schema = parseToolSchema(field("inputSchema"));
    const rawAnnotations = field("annotations");
    const missingAnnotations = rawAnnotations === undefined;
    const metadata = copyBoundedJson(missingAnnotations ? {} : rawAnnotations, NATIVE_JSON_LIMITS.annotations);
    if (!isJsonObject(metadata) || Object.keys(metadata).length > 32) return undefined;
    const annotations: Record<string, boolean> = Object.create(null) as Record<string, boolean>;
    for (const [key, value] of Object.entries(metadata)) {
      if (!boundedString(key, 64, true)) return undefined;
      if (typeof value === "boolean") annotations[key] = value;
    }
    const fingerprint = canonicalJson({
      documentId: this.documentId, origin: this.origin, name, description,
      inputSchema: schema, annotations: metadata, missingAnnotations,
    });
    return { raw, sourceWindow: this.ownerWindow, name, description, schema, annotations, fingerprint };
  }

  private publicDescriptor(reference: ToolReference): NativeToolDescriptor {
    // Never return native descriptors, Windows, or mutable internal schema objects.
    return {
      toolId: reference.toolId, name: reference.name, description: reference.description,
      inputSchema: copyBoundedJson(reference.schema, NATIVE_JSON_LIMITS.schema) as JsonObject,
      annotations: { ...reference.annotations }, origin: this.origin, documentId: this.documentId,
      untrustedContent: true,
    };
  }

  private discovery(tools: NativeToolDescriptor[], omitted: number, supported: boolean, message?: string): NativeDiscovery {
    return {
      supported, documentId: this.documentId, origin: this.origin, tools, omitted, untrustedContent: true,
      ...(message === undefined ? {} : { message }),
    };
  }

  private async refresh(): Promise<NativeDiscovery> {
    const deadline = performance.now() + DISCOVERY_TIMEOUT_MS;
    if (!this.currentDocument()) throw new PageNativeError("DOCUMENT_CHANGED");
    if (this.origin === "null" || !boundedString(this.origin, 2_048, true)) {
      this.invalidate();
      return this.discovery([], 0, false, "Native WebMCP is unsupported for an opaque or invalid document origin.");
    }
    const context = this.bindContext();
    if (!context) return this.discovery([], 0, false, UNAVAILABLE);
    const registration = this.registration;
    const registry = await withDeadline(() => context.getTools.call(context.api),
      Math.max(1, deadline - performance.now()), "DISCOVERY_TIMEOUT");
    if (!this.currentDocument()) throw new PageNativeError("DOCUMENT_CHANGED");
    if (registration !== this.registration || !this.sameContext(context, this.readContext())) throw new PageNativeError("STALE_TOOL");
    if (!Array.isArray(registry)) throw new PageNativeError("DISCOVERY_FAILED");
    if (registry.length > MAX_REGISTRY_SCAN) {
      this.invalidate();
      return this.discovery([], registry.length, true, "The registry exceeds the 200-descriptor inspection limit; no tools are exposed.");
    }
    const candidates: ToolSnapshot[] = [];
    const names = new Set<string>();
    const duplicates = new Set<string>();
    let rejectedSchemas = 0;
    for (let index = 0; index < registry.length; index++) {
      if (performance.now() >= deadline) throw new PageNativeError("DISCOVERY_TIMEOUT");
      try {
        const property = Object.getOwnPropertyDescriptor(registry, String(index));
        if (!property || !("value" in property)) continue;
        const candidate = this.snapshot(property.value);
        if (!candidate) continue;
        if (names.has(candidate.name)) duplicates.add(candidate.name);
        names.add(candidate.name);
        candidates.push(candidate);
      } catch (error) {
        if (NativeSchemaError.codeOf(error) !== undefined) rejectedSchemas++;
        // Malformed or unsupported descriptors are omitted, never executed.
      }
    }
    const oldByName = new Map(Array.from(this.references.values(), (reference) => [reference.name, reference]));
    const next = new Map<string, ToolReference>();
    const isUnchanged = (candidate: ToolSnapshot): boolean => {
      const previous = oldByName.get(candidate.name);
      return !!previous && previous.registration === registration &&
        this.sameContext(previous.context, context) && previous.fingerprint === candidate.fingerprint &&
        previous.sourceWindow === candidate.sourceWindow;
    };
    const eligible = candidates.filter((candidate) => !duplicates.has(candidate.name));
    // Registry order is not registration identity. Keep previously exposed, still
    // valid tools inside the 40-tool cap before filling spare slots with new ones.
    const selected = [...eligible.filter(isUnchanged), ...eligible.filter((candidate) => !isUnchanged(candidate))].slice(0, MAX_TOOLS);
    for (const candidate of selected) {
      const previous = oldByName.get(candidate.name);
      // getTools may return fresh dictionary wrappers. Registration lifetime comes
      // from toolchange + context/window + name + exact canonical metadata, not JS wrapper identity.
      const toolId = isUnchanged(candidate) && previous ? previous.toolId : `native_${uuid()}`;
      next.set(toolId, { ...candidate, toolId, registration, context });
    }
    const tools = Array.from(next.values(), (reference) => this.publicDescriptor(reference));
    if (performance.now() >= deadline) throw new PageNativeError("DISCOVERY_TIMEOUT");
    if (!this.currentDocument()) throw new PageNativeError("DOCUMENT_CHANGED");
    if (registration !== this.registration || !this.sameContext(context, this.readContext())) throw new PageNativeError("STALE_TOOL");
    this.references = next;
    const omitted = registry.length - tools.length;
    const message = rejectedSchemas > 0
      ? "Tools with invalid, oversized, or unsupported schemas/metadata were rejected. Unsupported validation keywords, including $ref, are never ignored. Only same-origin, current-window tools are exposed (maximum 40)."
      : omitted > 0
        ? "Only unambiguous, bounded, same-origin, current-window tools are exposed (maximum 40); missing origin/window metadata is rejected."
        : undefined;
    return this.discovery(tools, omitted, true, message);
  }

  public async discover(): Promise<NativeDiscovery> {
    // Coalesce concurrent reads; never let an older discovery overwrite a newer registry.
    if (this.pendingDiscovery) return this.pendingDiscovery;
    const pending = this.refresh().catch((error: unknown) => {
      this.invalidate();
      throw new PageNativeError(PageNativeError.codeOf(error) ?? "DISCOVERY_FAILED");
    });
    this.pendingDiscovery = pending;
    try {
      return await pending;
    } finally {
      if (this.pendingDiscovery === pending) this.pendingDiscovery = undefined;
    }
  }

  private verifyReference(reference: ToolReference): void {
    if (!this.currentDocument()) throw new PageNativeError("DOCUMENT_CHANGED");
    try {
      if (reference.registration !== this.registration || this.references.get(reference.toolId) !== reference ||
          reference.sourceWindow !== this.ownerWindow || !this.sameContext(reference.context, this.readContext())) {
        throw new PageNativeError("STALE_TOOL");
      }
      const current = this.snapshot(reference.raw);
      if (!current || current.fingerprint !== reference.fingerprint) throw new PageNativeError("STALE_TOOL");
      if (reference.registration !== this.registration || !this.currentDocument() ||
          !this.sameContext(reference.context, this.readContext())) throw new PageNativeError("STALE_TOOL");
    } catch {
      throw new PageNativeError("STALE_TOOL");
    }
  }

  public async call(request: { toolId: string; invocationId: string; input: Record<string, unknown> }): Promise<Record<string, unknown>> {
    let attempted = false;
    try {
      if (!request || typeof request !== "object" || Array.isArray(request)) throw new PageNativeError("INVALID_REQUEST");
      const invocationProperty = Object.getOwnPropertyDescriptor(request, "invocationId");
      const invocationId: unknown = invocationProperty && "value" in invocationProperty ? invocationProperty.value : undefined;
      if (!boundedString(invocationId, 128, true)) throw new PageNativeError("INVALID_REQUEST");
      if (this.invocations.has(invocationId)) throw new PageNativeError("DUPLICATE_INVOCATION");
      if (this.invocations.size >= MAX_INVOCATIONS) throw new PageNativeError("INVOCATION_LIMIT");
      // Claim before all asynchronous work, including discovery. Never evict IDs:
      // an LRU would permit old failed/timed-out invocations to execute again.
      this.invocations.add(invocationId);
      const toolProperty = Object.getOwnPropertyDescriptor(request, "toolId");
      const inputProperty = Object.getOwnPropertyDescriptor(request, "input");
      const toolId: unknown = toolProperty && "value" in toolProperty ? toolProperty.value : undefined;
      if (!boundedString(toolId, 128, true) || !inputProperty || !("value" in inputProperty)) throw new PageNativeError("INVALID_REQUEST");
      const previous = this.references.get(toolId);
      const inputSnapshot = copyBoundedJson(inputProperty.value, NATIVE_JSON_LIMITS.input);
      if (!isJsonObject(inputSnapshot)) throw new PageNativeError("INVALID_REQUEST");
      const discovery = await this.discover();
      if (!discovery.supported) throw new PageNativeError("UNSUPPORTED");
      const reference = this.references.get(toolId);
      if (!previous || !reference || reference.registration !== previous.registration ||
          reference.fingerprint !== previous.fingerprint || !this.sameContext(reference.context, previous.context)) {
        throw new PageNativeError("STALE_TOOL");
      }
      const input = validateToolInput(reference.schema, inputSnapshot);
      const controller = new AbortController();
      this.executing.add(controller);
      try {
        this.verifyReference(reference);
        const result = await withDeadline(() => {
          attempted = true;
          return reference.context.executeTool.call(reference.context.api, reference.raw, input, { signal: controller.signal });
        }, EXECUTION_TIMEOUT_MS, "OUTCOME_UNKNOWN", controller);
        const receipt = {
          toolId, invocationId, origin: this.origin, documentId: this.documentId,
          untrustedContent: true, taskSuccessVerified: false, reviewRequired: true,
        };
        if (result === null) {
          return { ...receipt, status: "navigation", data: null,
            message: "The browser reported navigation. Verify the resulting page; this is not proof of task success." };
        }
        if (!this.currentDocument()) throw new PageNativeError("OUTCOME_UNKNOWN");
        try {
          const output = redact(copyBoundedJson(result, NATIVE_JSON_LIMITS.output));
          // Redaction can expand small values. Bound the redacted payload as well.
          const data = copyBoundedJson(output.data, NATIVE_JSON_LIMITS.output);
          return { ...receipt, status: "returned", data,
            redaction: { keysRedacted: output.keysRedacted, limitations: REDACTION_NOTICE } };
        } catch {
          // The callback returned; withholding an unsafe payload is not a reason to execute it again.
          return { ...receipt, status: "returned", data: null, outputWithheld: true,
            message: "The callback returned, but its output was withheld because it was not bounded plain JSON. Do not retry automatically.",
            redaction: { limitations: REDACTION_NOTICE } };
        }
      } finally {
        this.executing.delete(controller);
      }
    } catch (error) {
      if (attempted) throw new PageNativeError("OUTCOME_UNKNOWN");
      const pageCode = PageNativeError.codeOf(error);
      if (pageCode !== undefined) throw new PageNativeError(pageCode);
      const schemaCode = NativeSchemaError.codeOf(error);
      if (schemaCode !== undefined) throw new NativeSchemaError(schemaCode);
      throw new PageNativeError("INVALID_REQUEST");
    }
  }
}
