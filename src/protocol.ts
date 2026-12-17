import type {
  ActRequest,
  FindRequest,
  ObserveRequest,
  ScrollRequest,
  WaitCondition,
  WaitRequest,
} from "./observation/types.js";
import { isPhase5Method, parsePhase5Payload, type Phase5Method, type Phase5Payloads } from "./phase5/schemas.js";
import type { TraceMetadata } from "./observability.js";

export const BRIDGE_PROTOCOL_VERSION = 1 as const;
// Semantic snapshots are structured data rather than raw screenshots, but a
// busy page can still expose hundreds of controls. Keep a bounded one-megabyte
// envelope so the bridge remains usable without becoming an unbounded pipe.
export const MAX_BRIDGE_MESSAGE_BYTES = 1024 * 1024;

export type BridgeMethod = "hello" | "ping" | "session_status" | "observe" | "find" | "scroll" | "act" | "wait" | Phase5Method;

export interface HelloPayload {
  protocolVersion: typeof BRIDGE_PROTOCOL_VERSION;
  clientType: "extension";
  clientId: string;
  capabilities: string[];
  /** Versions before 0.3.5 do not say. */
  version?: string;
}

export interface PingPayload {
  nonce: string;
}

export interface SessionStatusPayload {
  tabId?: number;
}

export type BridgePayloadByMethod = {
  hello: HelloPayload;
  ping: PingPayload;
  session_status: SessionStatusPayload;
  observe: ObserveRequest;
  find: FindRequest;
  scroll: ScrollRequest;
  act: ActRequest;
  wait: WaitRequest;
} & Phase5Payloads;

export type BridgeRequest<M extends BridgeMethod = BridgeMethod> = M extends BridgeMethod
  ? {
      kind: "request";
      id: string;
      method: M;
      payload: BridgePayloadByMethod[M];
      deadlineAt?: number;
      traceId?: string;
    }
  : never;

export interface BridgeSuccessResponse {
  kind: "response";
  id: string;
  method: BridgeMethod;
  ok: true;
  payload: Record<string, unknown>;
  observability?: TraceMetadata;
}

export interface BridgeErrorResponse {
  kind: "response";
  id: string;
  method: BridgeMethod;
  ok: false;
  error: {
    code: string;
    message: string;
    stage?: string;
    inputMayHaveBeenDispatched?: boolean;
  };
  observability?: TraceMetadata;
}

export type BridgeResponse = BridgeSuccessResponse | BridgeErrorResponse;
export type BridgeMessage = BridgeRequest | BridgeResponse;

export class BridgeProtocolError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = "BridgeProtocolError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, key: string, maxLength: number): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new BridgeProtocolError("INVALID_FIELD", `${key} must be a non-empty string`);
  }
  return value;
}

function readOptionalString(record: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (typeof value !== "string" || value.length > maxLength) {
    throw new BridgeProtocolError("INVALID_FIELD", `${key} must be a string of at most ${maxLength} characters`);
  }
  return value;
}

function readOptionalInteger(record: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new BridgeProtocolError("INVALID_FIELD", `${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function readDeadlineAt(record: Record<string, unknown>): number | undefined {
  if (!("deadlineAt" in record)) return undefined;
  const value = record.deadlineAt;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new BridgeProtocolError("INVALID_FIELD", "deadlineAt must be a positive safe-integer timestamp");
  }
  return value;
}

function readTraceId(record: Record<string, unknown>): string | undefined {
  return readOptionalString(record, "traceId", 128);
}

function readObservability(value: unknown): TraceMetadata | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.traceId !== "string" || typeof value.totalMs !== "number" || !Array.isArray(value.spans)) {
    throw new BridgeProtocolError("INVALID_FIELD", "observability must be bounded trace metadata");
  }
  if (value.traceId.length === 0 || value.traceId.length > 128 || !Number.isFinite(value.totalMs) || value.totalMs < 0 || value.spans.length > 64) {
    throw new BridgeProtocolError("INVALID_FIELD", "observability metadata is out of bounds");
  }
  const spans = value.spans.map((span) => {
    if (!isRecord(span) || typeof span.stage !== "string" || typeof span.durationMs !== "number" || !/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(span.stage) || !Number.isFinite(span.durationMs) || span.durationMs < 0) {
      throw new BridgeProtocolError("INVALID_FIELD", "observability span is invalid");
    }
    return { stage: span.stage, durationMs: Math.round(span.durationMs) };
  });
  return { traceId: value.traceId, totalMs: Math.round(value.totalMs), spans };
}

function readErrorStage(record: Record<string, unknown>): string | undefined {
  const stage = readOptionalString(record, "stage", 64);
  if (stage !== undefined && !/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(stage)) {
    throw new BridgeProtocolError("INVALID_FIELD", "stage must be a short operation-stage identifier");
  }
  return stage;
}

function readOptionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (typeof value !== "boolean") {
    throw new BridgeProtocolError("INVALID_FIELD", `${key} must be boolean`);
  }
  return value;
}

function readEnum<T extends string>(record: Record<string, unknown>, key: string, values: readonly T[]): T | undefined {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (typeof value !== "string" || !values.includes(value as T)) {
    throw new BridgeProtocolError("INVALID_FIELD", `${key} has an unsupported value`);
  }
  return value as T;
}

function readProtocolVersion(record: Record<string, unknown>): typeof BRIDGE_PROTOCOL_VERSION {
  if (record.protocolVersion !== BRIDGE_PROTOCOL_VERSION) {
    throw new BridgeProtocolError(
      "UNSUPPORTED_PROTOCOL_VERSION",
      `Only bridge protocol version ${BRIDGE_PROTOCOL_VERSION} is supported`,
    );
  }
  return BRIDGE_PROTOCOL_VERSION;
}

function readMethod(value: unknown): BridgeMethod {
  const methods: readonly BridgeMethod[] = ["hello", "ping", "session_status", "observe", "find", "scroll", "act", "wait"];
  if (typeof value !== "string" || (!methods.includes(value as BridgeMethod) && !isPhase5Method(value))) {
    throw new BridgeProtocolError("UNKNOWN_METHOD", "Unknown bridge method");
  }
  return value as BridgeMethod;
}

function readHelloPayload(value: unknown): HelloPayload {
  if (!isRecord(value)) throw new BridgeProtocolError("INVALID_PAYLOAD", "hello payload must be an object");
  const protocolVersion = readProtocolVersion(value);
  if (value.clientType !== "extension") {
    throw new BridgeProtocolError("INVALID_CLIENT", "Only extension clients are supported");
  }
  const capabilitiesValue = value.capabilities;
  if (
    !Array.isArray(capabilitiesValue) ||
    capabilitiesValue.length > 32 ||
    capabilitiesValue.some((capability) => typeof capability !== "string" || capability.length === 0 || capability.length > 64)
  ) {
    throw new BridgeProtocolError("INVALID_FIELD", "capabilities must be an array of short strings");
  }
  return {
    protocolVersion,
    clientType: "extension",
    clientId: readString(value, "clientId", 128),
    capabilities: [...capabilitiesValue],
    ...(typeof value.version === "string" && /^\d+(\.\d+){1,3}$/.test(value.version) ? { version: value.version } : {}),
  };
}

function readPingPayload(value: unknown): PingPayload {
  if (!isRecord(value)) throw new BridgeProtocolError("INVALID_PAYLOAD", "ping payload must be an object");
  return { nonce: readString(value, "nonce", 128) };
}

function readTabContext(value: Record<string, unknown>): { tabId?: number; frameId?: number } {
  const tabId = readOptionalInteger(value, "tabId", 1, 2_147_483_647);
  const frameId = readOptionalInteger(value, "frameId", 0, 2_147_483_647);
  return {
    ...(tabId === undefined ? {} : { tabId }),
    ...(frameId === undefined ? {} : { frameId }),
  };
}

function readObservePayload(value: unknown): ObserveRequest {
  if (!isRecord(value)) throw new BridgeProtocolError("INVALID_PAYLOAD", "observe payload must be an object");
  const query = readOptionalString(value, "query", 256);
  const role = readOptionalString(value, "role", 64);
  const limit = readOptionalInteger(value, "limit", 1, 500);
  const includeOffscreen = readOptionalBoolean(value, "includeOffscreen");
  const includeValues = readOptionalBoolean(value, "includeValues");
  return {
    ...readTabContext(value),
    ...(query === undefined ? {} : { query }),
    ...(role === undefined ? {} : { role }),
    ...(limit === undefined ? {} : { limit }),
    ...(includeOffscreen === undefined ? {} : { includeOffscreen }),
    ...(includeValues === undefined ? {} : { includeValues }),
  };
}

function readFindPayload(value: unknown): FindRequest {
  if (!isRecord(value)) throw new BridgeProtocolError("INVALID_PAYLOAD", "find payload must be an object");
  const query = readString(value, "query", 256);
  const role = readOptionalString(value, "role", 64);
  const limit = readOptionalInteger(value, "limit", 1, 100);
  const includeOffscreen = readOptionalBoolean(value, "includeOffscreen");
  return {
    ...readTabContext(value),
    query,
    ...(role === undefined ? {} : { role }),
    ...(limit === undefined ? {} : { limit }),
    ...(includeOffscreen === undefined ? {} : { includeOffscreen }),
  };
}

function readScrollPayload(value: unknown): ScrollRequest {
  if (!isRecord(value)) throw new BridgeProtocolError("INVALID_PAYLOAD", "scroll payload must be an object");
  const ref = readOptionalString(value, "ref", 128);
  const snapshotId = readOptionalString(value, "snapshotId", 128);
  const revision = readOptionalInteger(value, "revision", 0, Number.MAX_SAFE_INTEGER);
  const direction = readEnum(value, "direction", ["up", "down", "left", "right"] as const);
  const amount = readOptionalInteger(value, "amount", 1, 10_000);
  const expected = "expected" in value ? readWaitCondition(value.expected) : undefined;
  if (!ref && !direction) throw new BridgeProtocolError("INVALID_FIELD", "scroll requires ref or direction");
  return {
    ...readTabContext(value),
    ...(ref === undefined ? {} : { ref }),
    ...(snapshotId === undefined ? {} : { snapshotId }),
    ...(revision === undefined ? {} : { revision }),
    ...(direction === undefined ? {} : { direction }),
    ...(amount === undefined ? {} : { amount }),
    ...(expected === undefined ? {} : { expected }),
  };
}

function readWaitCondition(value: unknown): WaitCondition {
  if (!isRecord(value)) throw new BridgeProtocolError("INVALID_FIELD", "condition must be an object");
  const kind = readEnum(value, "kind", ["text", "textGone", "url", "refVisible", "refEnabled", "revisionAtLeast", "stable"] as const);
  if (!kind) throw new BridgeProtocolError("INVALID_FIELD", "condition.kind is required");
  const conditionValue = readOptionalString(value, "value", 512);
  const ref = readOptionalString(value, "ref", 128);
  const revision = readOptionalInteger(value, "revision", 0, Number.MAX_SAFE_INTEGER);
  const stableMs = readOptionalInteger(value, "stableMs", 50, 30_000);
  if (["text", "textGone", "url"].includes(kind) && !conditionValue) {
    throw new BridgeProtocolError("INVALID_FIELD", "condition.value is required");
  }
  if (["refVisible", "refEnabled"].includes(kind) && !ref) {
    throw new BridgeProtocolError("INVALID_FIELD", "condition.ref is required");
  }
  if (kind === "revisionAtLeast" && revision === undefined) {
    throw new BridgeProtocolError("INVALID_FIELD", "condition.revision is required");
  }
  return {
    kind,
    ...(conditionValue === undefined ? {} : { value: conditionValue }),
    ...(ref === undefined ? {} : { ref }),
    ...(revision === undefined ? {} : { revision }),
    ...(stableMs === undefined ? {} : { stableMs }),
  };
}

function readActPayload(value: unknown): ActRequest {
  if (!isRecord(value)) throw new BridgeProtocolError("INVALID_PAYLOAD", "act payload must be an object");
  const actionId = readString(value, "actionId", 128);
  const ref = readString(value, "ref", 128);
  const kind = readEnum(value, "kind", ["click", "fill", "select", "press", "scroll"] as const);
  if (!kind) throw new BridgeProtocolError("INVALID_FIELD", "kind is required");
  const snapshotId = readOptionalString(value, "snapshotId", 128);
  const revision = readOptionalInteger(value, "revision", 0, Number.MAX_SAFE_INTEGER);
  const inputMode = readEnum(value, "inputMode", ["native", "logical"] as const);
  const inputValue = readOptionalString(value, "value", 8_000);
  const key = readOptionalString(value, "key", 128);
  const expected = "expected" in value ? readWaitCondition(value.expected) : undefined;
  const verificationMode = readEnum(value, "verificationMode", ["none", "lightweight", "strict"] as const);
  const verificationTimeoutMs = readOptionalInteger(value, "verificationTimeoutMs", 50, 10_000);
  if (verificationMode === "none" && expected !== undefined) throw new BridgeProtocolError("INVALID_FIELD", "verificationMode none cannot include expected");
  if (verificationMode === "strict" && expected === undefined) throw new BridgeProtocolError("INVALID_FIELD", "strict verification requires expected");
  if ((kind === "fill" || kind === "select") && inputValue === undefined) {
    throw new BridgeProtocolError("INVALID_FIELD", `${kind} requires value`);
  }
  if (kind === "press" && key === undefined) {
    throw new BridgeProtocolError("INVALID_FIELD", "press requires key");
  }
  return {
    ...readTabContext(value),
    actionId,
    ref,
    kind,
    ...(snapshotId === undefined ? {} : { snapshotId }),
    ...(revision === undefined ? {} : { revision }),
    ...(inputMode === undefined ? {} : { inputMode }),
    ...(inputValue === undefined ? {} : { value: inputValue }),
    ...(key === undefined ? {} : { key }),
    ...(expected === undefined ? {} : { expected }),
    ...(verificationMode === undefined ? {} : { verificationMode }),
    ...(verificationTimeoutMs === undefined ? {} : { verificationTimeoutMs }),
  };
}

function readWaitPayload(value: unknown): WaitRequest {
  if (!isRecord(value)) throw new BridgeProtocolError("INVALID_PAYLOAD", "wait payload must be an object");
  const timeoutMs = readOptionalInteger(value, "timeoutMs", 50, 30_000);
  return {
    ...readTabContext(value),
    condition: readWaitCondition(value.condition),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function readSessionStatusPayload(value: unknown): SessionStatusPayload {
  if (!isRecord(value)) throw new BridgeProtocolError("INVALID_PAYLOAD", "session_status payload must be an object");
  const tabId = readOptionalInteger(value, "tabId", 1, 2_147_483_647);
  return tabId === undefined ? {} : { tabId };
}

function readPayload<M extends BridgeMethod>(method: M, value: unknown): BridgePayloadByMethod[M] {
  if (isPhase5Method(method)) return parsePhase5Payload(method, value) as unknown as BridgePayloadByMethod[M];
  switch (method) {
    case "hello": return readHelloPayload(value) as BridgePayloadByMethod[M];
    case "ping": return readPingPayload(value) as BridgePayloadByMethod[M];
    case "session_status": return readSessionStatusPayload(value) as BridgePayloadByMethod[M];
    case "observe": return readObservePayload(value) as BridgePayloadByMethod[M];
    case "find": return readFindPayload(value) as BridgePayloadByMethod[M];
    case "scroll": return readScrollPayload(value) as BridgePayloadByMethod[M];
    case "act": return readActPayload(value) as BridgePayloadByMethod[M];
    case "wait": return readWaitPayload(value) as BridgePayloadByMethod[M];
  }
  throw new BridgeProtocolError("UNKNOWN_METHOD", "Unknown bridge method");
}

function readRequest(value: Record<string, unknown>): BridgeRequest {
  const id = readString(value, "id", 128);
  const method = readMethod(value.method);
  const deadlineAt = readDeadlineAt(value);
  const traceId = readTraceId(value);
  return {
    kind: "request",
    id,
    method,
    payload: readPayload(method, value.payload),
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
    ...(traceId === undefined ? {} : { traceId }),
  } as BridgeRequest;
}

function readResponse(value: Record<string, unknown>): BridgeResponse {
  const id = readString(value, "id", 128);
  const method = readMethod(value.method);
  const observability = readObservability(value.observability);
  if (value.ok === true) {
    if (!isRecord(value.payload)) throw new BridgeProtocolError("INVALID_PAYLOAD", "successful response payload must be an object");
    return { kind: "response", id, method, ok: true, payload: value.payload, ...(observability === undefined ? {} : { observability }) };
  }
  if (value.ok === false && isRecord(value.error)) {
    const stage = readErrorStage(value.error);
    const inputMayHaveBeenDispatched = readOptionalBoolean(value.error, "inputMayHaveBeenDispatched");
    return {
      kind: "response",
      id,
      method,
      ok: false,
      error: {
        code: readString(value.error, "code", 64),
        message: readString(value.error, "message", 256),
        ...(stage === undefined ? {} : { stage }),
        ...(inputMayHaveBeenDispatched === undefined ? {} : { inputMayHaveBeenDispatched }),
      },
      ...(observability === undefined ? {} : { observability }),
    };
  }
  throw new BridgeProtocolError("INVALID_RESPONSE", "response must contain ok and a valid payload or error");
}

export function parseBridgeMessage(text: string): BridgeMessage {
  if (typeof text !== "string") throw new BridgeProtocolError("INVALID_MESSAGE", "bridge messages must be text");
  if (new TextEncoder().encode(text).byteLength > MAX_BRIDGE_MESSAGE_BYTES) {
    throw new BridgeProtocolError("MESSAGE_TOO_LARGE", "bridge message exceeds the size limit");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new BridgeProtocolError("INVALID_JSON", "bridge message is not valid JSON");
  }
  if (!isRecord(parsed)) throw new BridgeProtocolError("INVALID_MESSAGE", "bridge message must be an object");
  if (parsed.kind === "request") return readRequest(parsed);
  if (parsed.kind === "response") return readResponse(parsed);
  throw new BridgeProtocolError("INVALID_MESSAGE", "bridge message kind is invalid");
}

/** Who to answer when a request itself cannot be read, as when a newer server sends something this version does not know. */
export function unreadableRequest(text: string): Pick<BridgeRequest, "id" | "method"> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    if (!isRecord(value) || value.kind !== "request" || typeof value.method !== "string" || value.method.length > 64) return undefined;
    return { id: readString(value, "id", 128), method: value.method as BridgeMethod };
  } catch { return undefined; }
}

export function encodeBridgeMessage(message: BridgeMessage): string {
  const text = JSON.stringify(message);
  if (text === undefined || new TextEncoder().encode(text).byteLength > MAX_BRIDGE_MESSAGE_BYTES) {
    throw new BridgeProtocolError("MESSAGE_TOO_LARGE", "bridge message exceeds the size limit");
  }
  return text;
}

export function createRequest<M extends BridgeMethod>(
  method: M,
  payload: BridgePayloadByMethod[M],
  deadlineAt?: number,
  traceId?: string,
): BridgeRequest<M> {
  const validatedDeadlineAt = deadlineAt === undefined ? undefined : readDeadlineAt({ deadlineAt });
  return {
    kind: "request",
    id: globalThis.crypto.randomUUID(),
    method,
    payload,
    ...(validatedDeadlineAt === undefined ? {} : { deadlineAt: validatedDeadlineAt }),
    ...(traceId === undefined ? {} : { traceId }),
  } as BridgeRequest<M>;
}

export function createSuccessResponse(
  request: Pick<BridgeRequest, "id" | "method">,
  payload: Record<string, unknown>,
  observability?: TraceMetadata,
): BridgeSuccessResponse {
  return { kind: "response", id: request.id, method: request.method, ok: true, payload, ...(observability === undefined ? {} : { observability }) };
}

export function createErrorResponse(
  request: Pick<BridgeRequest, "id" | "method">,
  code: string,
  message: string,
  stage?: string,
  inputMayHaveBeenDispatched?: boolean,
  observability?: TraceMetadata,
): BridgeErrorResponse {
  const validatedStage = stage === undefined ? undefined : readErrorStage({ stage });
  return {
    kind: "response",
    id: request.id,
    method: request.method,
    ok: false,
    error: { code, message, ...(validatedStage === undefined ? {} : { stage: validatedStage }), ...(inputMayHaveBeenDispatched === undefined ? {} : { inputMayHaveBeenDispatched }) },
    ...(observability === undefined ? {} : { observability }),
  };
}
