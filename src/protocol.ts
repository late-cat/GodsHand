export const BRIDGE_PROTOCOL_VERSION = 1 as const;
export const MAX_BRIDGE_MESSAGE_BYTES = 64 * 1024;

export type BridgeMethod = "hello" | "ping";

export interface HelloPayload {
  protocolVersion: typeof BRIDGE_PROTOCOL_VERSION;
  clientType: "extension";
  clientId: string;
  token: string;
  capabilities: string[];
}

export interface PingPayload {
  nonce: string;
}

export type BridgePayloadByMethod = {
  hello: HelloPayload;
  ping: PingPayload;
};

export type BridgeRequest<M extends BridgeMethod = BridgeMethod> = M extends BridgeMethod
  ? {
      kind: "request";
      id: string;
      method: M;
      payload: BridgePayloadByMethod[M];
    }
  : never;

export interface BridgeSuccessResponse {
  kind: "response";
  id: string;
  method: BridgeMethod;
  ok: true;
  payload: Record<string, unknown>;
}

export interface BridgeErrorResponse {
  kind: "response";
  id: string;
  method: BridgeMethod;
  ok: false;
  error: {
    code: string;
    message: string;
  };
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

function readString(
  record: Record<string, unknown>,
  key: string,
  maxLength: number,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new BridgeProtocolError("INVALID_FIELD", `${key} must be a non-empty string`);
  }
  return value;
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
  if (value !== "hello" && value !== "ping") {
    throw new BridgeProtocolError("UNKNOWN_METHOD", "Unknown bridge method");
  }
  return value;
}

function readHelloPayload(value: unknown): HelloPayload {
  if (!isRecord(value)) {
    throw new BridgeProtocolError("INVALID_PAYLOAD", "hello payload must be an object");
  }

  const protocolVersion = readProtocolVersion(value);
  const clientType = value.clientType;
  if (clientType !== "extension") {
    throw new BridgeProtocolError("INVALID_CLIENT", "Only extension clients are supported");
  }

  const capabilitiesValue = value.capabilities;
  if (
    !Array.isArray(capabilitiesValue) ||
    capabilitiesValue.length > 32 ||
    capabilitiesValue.some((capability) => typeof capability !== "string" || capability.length > 64)
  ) {
    throw new BridgeProtocolError("INVALID_FIELD", "capabilities must be an array of short strings");
  }

  return {
    protocolVersion,
    clientType,
    clientId: readString(value, "clientId", 128),
    token: readString(value, "token", 256),
    capabilities: [...capabilitiesValue],
  };
}

function readPingPayload(value: unknown): PingPayload {
  if (!isRecord(value)) {
    throw new BridgeProtocolError("INVALID_PAYLOAD", "ping payload must be an object");
  }
  return { nonce: readString(value, "nonce", 128) };
}

function readRequest(value: Record<string, unknown>): BridgeRequest {
  const id = readString(value, "id", 128);
  const method = readMethod(value.method);
  const payload = method === "hello" ? readHelloPayload(value.payload) : readPingPayload(value.payload);

  return {
    kind: "request",
    id,
    method,
    payload,
  } as BridgeRequest;
}

function readResponse(value: Record<string, unknown>): BridgeResponse {
  const id = readString(value, "id", 128);
  const method = readMethod(value.method);

  if (value.ok === true) {
    if (!isRecord(value.payload)) {
      throw new BridgeProtocolError("INVALID_PAYLOAD", "successful response payload must be an object");
    }
    return { kind: "response", id, method, ok: true, payload: value.payload };
  }

  if (value.ok === false && isRecord(value.error)) {
    return {
      kind: "response",
      id,
      method,
      ok: false,
      error: {
        code: readString(value.error, "code", 64),
        message: readString(value.error, "message", 256),
      },
    };
  }

  throw new BridgeProtocolError("INVALID_RESPONSE", "response must contain ok and a valid payload or error");
}

export function parseBridgeMessage(text: string): BridgeMessage {
  if (typeof text !== "string") {
    throw new BridgeProtocolError("INVALID_MESSAGE", "bridge messages must be text");
  }
  if (new TextEncoder().encode(text).byteLength > MAX_BRIDGE_MESSAGE_BYTES) {
    throw new BridgeProtocolError("MESSAGE_TOO_LARGE", "bridge message exceeds the size limit");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new BridgeProtocolError("INVALID_JSON", "bridge message is not valid JSON");
  }

  if (!isRecord(parsed)) {
    throw new BridgeProtocolError("INVALID_MESSAGE", "bridge message must be an object");
  }

  if (parsed.kind === "request") {
    return readRequest(parsed);
  }
  if (parsed.kind === "response") {
    return readResponse(parsed);
  }
  throw new BridgeProtocolError("INVALID_MESSAGE", "bridge message kind is invalid");
}

export function encodeBridgeMessage(message: BridgeMessage): string {
  const text = JSON.stringify(message);
  if (text === undefined || new TextEncoder().encode(text).byteLength > MAX_BRIDGE_MESSAGE_BYTES) {
    throw new BridgeProtocolError("MESSAGE_TOO_LARGE", "bridge message exceeds the size limit");
  }
  return text;
}

export function createRequest(method: "hello", payload: HelloPayload): BridgeRequest<"hello">;
export function createRequest(method: "ping", payload: PingPayload): BridgeRequest<"ping">;
export function createRequest(method: BridgeMethod, payload: HelloPayload | PingPayload): BridgeRequest {
  return {
    kind: "request",
    id: globalThis.crypto.randomUUID(),
    method,
    payload,
  } as BridgeRequest;
}

export function createSuccessResponse(
  request: Pick<BridgeRequest, "id" | "method">,
  payload: Record<string, unknown>,
): BridgeSuccessResponse {
  return { kind: "response", id: request.id, method: request.method, ok: true, payload };
}

export function createErrorResponse(
  request: Pick<BridgeRequest, "id" | "method">,
  code: string,
  message: string,
): BridgeErrorResponse {
  return {
    kind: "response",
    id: request.id,
    method: request.method,
    ok: false,
    error: { code, message },
  };
}
