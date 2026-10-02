export const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:8765/bridge";
export const RECONNECT_ALARM_NAME = "gods-hand-reconnect";
export const CONNECTION_STATUS_KEY = "connectionStatus";

export const STORAGE_KEYS = {
  bridgeUrl: "bridgeUrl",
  pairingToken: "pairingToken",
  reconnectEnabled: "reconnectEnabled",
  reconnectBlocked: "reconnectBlocked",
} as const;

export interface ExtensionSettings {
  bridgeUrl: string;
  pairingToken: string;
  reconnectEnabled: boolean;
  reconnectBlocked: boolean;
}

export interface ExtensionStorageArea {
  get(keys?: unknown): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  setAccessLevel?(options: { accessLevel: "TRUSTED_CONTEXTS" }): Promise<void>;
}

/**
 * Return the canonical URL only for the one loopback WebSocket endpoint that
 * the extension is allowed to use. A port is required so that an omitted
 * port cannot silently select a different endpoint.
 */
export function validateBridgeUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "ws:" ||
      url.hostname !== "127.0.0.1" ||
      url.port.length === 0 ||
      url.pathname !== "/bridge" ||
      url.search !== "" ||
      url.hash !== "" ||
      url.username !== "" ||
      url.password !== ""
    ) {
      return null;
    }

    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return null;
    }

    const canonical = `ws://127.0.0.1:${port}/bridge`;
    return url.toString() === canonical ? canonical : null;
  } catch {
    return null;
  }
}

export function isSafeBridgeUrl(value: string): boolean {
  return validateBridgeUrl(value) !== null;
}

export async function readExtensionSettings(storage: ExtensionStorageArea): Promise<ExtensionSettings> {
  const stored = await storage.get({
    [STORAGE_KEYS.bridgeUrl]: DEFAULT_BRIDGE_URL,
    [STORAGE_KEYS.pairingToken]: "",
    [STORAGE_KEYS.reconnectEnabled]: true,
    [STORAGE_KEYS.reconnectBlocked]: false,
  });

  const bridgeUrl = stored[STORAGE_KEYS.bridgeUrl];
  const pairingToken = stored[STORAGE_KEYS.pairingToken];
  return {
    bridgeUrl: typeof bridgeUrl === "string" ? bridgeUrl : DEFAULT_BRIDGE_URL,
    pairingToken: typeof pairingToken === "string" ? pairingToken : "",
    reconnectEnabled: stored[STORAGE_KEYS.reconnectEnabled] !== false,
    reconnectBlocked: stored[STORAGE_KEYS.reconnectBlocked] === true,
  };
}

export function isNonEmptyString(value: unknown, maxLength = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}
