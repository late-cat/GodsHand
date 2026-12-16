import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const LOOPBACK_HOST = "127.0.0.1" as const;
const CHROME_EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const CHROME_EXTENSION_ORIGIN_PATTERN = /^chrome-extension:\/\/([a-p]{32})$/;

export function assertLoopbackHost(host: string): void {
  if (host !== LOOPBACK_HOST) {
    throw new Error(`Refusing non-loopback host: ${host}`);
  }
}

/** Chrome derives an unpacked extension's ID from the absolute path it was loaded from. */
export function unpackedExtensionOrigin(directory: string): string | undefined {
  let path: string;
  try {
    path = realpathSync(directory);
  } catch {
    return undefined;
  }
  const bytes = Buffer.from(path, process.platform === "win32" ? "utf16le" : "utf8");
  const id = createHash("sha256").update(bytes).digest("hex").slice(0, 32)
    .replace(/./g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
  return `chrome-extension://${id}`;
}

/**
 * An extension loaded from a source checkout has an ID of its own. The checkout notes
 * it here, in a file only this user can write, so a copy installed with npx accepts it too.
 */
export function localExtensionOrigins(checkoutDirectory?: string, file = join(homedir(), ".config", "gods-hand", "local-extensions.json")): string[] {
  let known: string[] = [];
  try {
    const stored: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(stored)) known = stored.filter((origin): origin is string => typeof origin === "string" && CHROME_EXTENSION_ORIGIN_PATTERN.test(origin));
  } catch { /* Nothing has been noted yet. */ }
  const own = checkoutDirectory === undefined ? undefined : unpackedExtensionOrigin(checkoutDirectory);
  if (own === undefined || known.includes(own)) return known;
  known = [...known, own].slice(-10);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(known), { mode: 0o600 });
  } catch { /* Only an npx copy would miss it. */ }
  return known;
}

/**
 * With no explicit setting, accept the published extension and the unpacked
 * build shipped next to this server, so neither needs an ID to be copied.
 */
export function parseAllowedOrigins(value: string | undefined, unpackedDirectory?: string): string[] {
  const DEFAULT_PUBLIC_EXTENSION_ID = "chrome-extension://khopgbnimbjbmjcnfcpgibenfgkfeida";
  if (typeof value !== "string" || value.trim().length === 0) {
    const unpacked = unpackedDirectory === undefined ? undefined : unpackedExtensionOrigin(unpackedDirectory);
    return validateAllowedOrigins([DEFAULT_PUBLIC_EXTENSION_ID, ...(unpacked === undefined ? [] : [unpacked])]);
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
