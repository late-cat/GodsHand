import { createHash, timingSafeEqual } from "node:crypto";

export const LOOPBACK_HOST = "127.0.0.1" as const;
const CHROME_EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const CHROME_EXTENSION_ORIGIN_PATTERN = /^chrome-extension:\/\/([a-p]{32})$/;

export function assertLoopbackHost(host: string): void {
  if (host !== LOOPBACK_HOST) {
    throw new Error(`Refusing non-loopback host: ${host}`);
  }
}

export function parseAllowedOrigins(value: string | undefined): string[] {
  const DEFAULT_PUBLIC_EXTENSION_ID = "chrome-extension://khopgbnimbjbmjcnfcpgibenfgkfeida";
  if (typeof value !== "string" || value.trim().length === 0) {
    return validateAllowedOrigins([DEFAULT_PUBLIC_EXTENSION_ID]);
  }

  const origins = value
    .split(",")
    .map((origin) => origin.trim());

  return validateAllowedOrigins(origins);
}

export function isAllowedOrigin(origin: string | undefined, allowedOrigins: readonly string[]): boolean {
  if (typeof origin !== "string" || !CHROME_EXTENSION_ORIGIN_PATTERN.test(origin)) {
    return false;
  }
  return allowedOrigins.includes(origin);
}

export function tokensEqual(expected: string, received: string): boolean {
  if (typeof expected !== "string" || typeof received !== "string") {
    return false;
  }
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const receivedDigest = createHash("sha256").update(received, "utf8").digest();
  return timingSafeEqual(expectedDigest, receivedDigest);
}

export function requirePairingToken(value: string | undefined): string {
  if (typeof value !== "string" || value.length < 16 || value.length > 256) {
    throw new Error("GODS_HAND_PAIRING_TOKEN must be 16–256 characters");
  }
  return value;
}

export function validateAllowedOrigins(value: readonly string[]): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("At least one allowed Chrome extension Origin is required");
  }

  const origins = [...value];
  if (
    origins.some(
      (origin) =>
        typeof origin !== "string" ||
        !CHROME_EXTENSION_ORIGIN_PATTERN.test(origin) ||
        !CHROME_EXTENSION_ID_PATTERN.test(origin.slice("chrome-extension://".length)),
    )
  ) {
    throw new Error("Allowed Origins must be exact chrome-extension:// IDs using characters a-p");
  }

  if (new Set(origins).size !== origins.length) {
    throw new Error("Allowed Chrome extension Origins must be unique");
  }
  return origins;
}

export function chromeExtensionIdFromOrigin(origin: string): string | null {
  const match = CHROME_EXTENSION_ORIGIN_PATTERN.exec(origin);
  return match?.[1] ?? null;
}
