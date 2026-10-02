import {
  CONNECTION_STATUS_KEY,
  DEFAULT_BRIDGE_URL,
  validateBridgeUrl,
} from "./settings.js";

type KnownConnectionState =
  | "disabled"
  | "needs-configuration"
  | "connecting"
  | "connected"
  | "disconnected"
  | "blocked";

interface StoredConnectionStatus {
  state: KnownConnectionState;
  extensionId: string;
}

const formElement = document.querySelector<HTMLFormElement>("#settings-form");
const bridgeUrlInputElement = document.querySelector<HTMLInputElement>("#bridge-url");
const pairingTokenInputElement = document.querySelector<HTMLInputElement>("#pairing-token");
const tokenGuidanceElement = document.querySelector<HTMLElement>("#token-guidance");
const statusElement = document.querySelector<HTMLElement>("#status");
const extensionIdElement = document.querySelector<HTMLElement>("#extension-id");
const connectButtonElement = document.querySelector<HTMLButtonElement>("#connect-button");
const disconnectButtonElement = document.querySelector<HTMLButtonElement>("#disconnect-button");

if (
  !formElement ||
  !bridgeUrlInputElement ||
  !pairingTokenInputElement ||
  !tokenGuidanceElement ||
  !statusElement ||
  !extensionIdElement ||
  !connectButtonElement ||
  !disconnectButtonElement
) {
  throw new Error("God's Hand options page is missing required controls");
}

const form = formElement;
const bridgeUrlInput = bridgeUrlInputElement;
const pairingTokenInput = pairingTokenInputElement;
const tokenGuidance = tokenGuidanceElement;
const status = statusElement;
const extensionId = extensionIdElement;
const connectButton = connectButtonElement;
const disconnectButton = disconnectButtonElement;

const STATUS_TEXT: Record<KnownConnectionState, string> = {
  disabled: "Disabled. The extension will not reconnect until you choose Connect / Enable.",
  "needs-configuration": "Configuration needed. Enter a loopback broker URL and pairing token.",
  connecting: "Connecting to the local broker…",
  connected: "Connected to the local broker.",
  disconnected: "Disconnected. A bounded retry may be scheduled.",
  blocked: "Connection blocked after an authentication or protocol rejection. Save settings or choose Connect / Enable to retry.",
};

function setStatus(message: string): void {
  status.textContent = message;
}

function renderConnectionStatus(value: unknown): void {
  if (typeof value !== "object" || value === null || !("state" in value)) {
    setStatus("Status unavailable. Save settings or choose Connect / Enable.");
    return;
  }
  const state = value.state;
  if (typeof state !== "string" || !(state in STATUS_TEXT)) {
    setStatus("Status unavailable. Save settings or choose Connect / Enable.");
    return;
  }
  setStatus(STATUS_TEXT[state as KnownConnectionState]);
}

async function refreshConnectionStatus(): Promise<void> {
  const stored = await chrome.storage.session.get({ [CONNECTION_STATUS_KEY]: null });
  const typed = stored as { [CONNECTION_STATUS_KEY]?: StoredConnectionStatus | null };
  renderConnectionStatus(typed[CONNECTION_STATUS_KEY]);
}

async function load(): Promise<void> {
  await chrome.storage.local
    .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => undefined);
  const settings = await chrome.storage.local.get({
    bridgeUrl: DEFAULT_BRIDGE_URL,
    pairingToken: "",
  });
  bridgeUrlInput.value = typeof settings.bridgeUrl === "string" ? settings.bridgeUrl : DEFAULT_BRIDGE_URL;

  // Never put the stored token into the form. The blank field is an optional
  // replacement: leaving it blank keeps the already-saved token.
  pairingTokenInput.value = "";
  const hasSavedToken = typeof settings.pairingToken === "string" && settings.pairingToken.length > 0;
  tokenGuidance.textContent = hasSavedToken
    ? "A pairing token is saved but never shown here. Leave this blank to keep it, or enter a replacement token."
    : "No pairing token is saved yet. Enter the token supplied by the local broker.";
  extensionId.textContent = chrome.runtime.id;
  await refreshConnectionStatus();
}

async function saveSettings(): Promise<void> {
  const bridgeUrl = validateBridgeUrl(bridgeUrlInput.value.trim());
  const replacementToken = pairingTokenInput.value.trim();

  if (!bridgeUrl) {
    setStatus("Save failed: use ws://127.0.0.1:<port>/bridge with no query, hash, credentials, or alternate path.");
    return;
  }

  const stored = await chrome.storage.local.get({ pairingToken: "" });
  const hasSavedToken = typeof stored.pairingToken === "string" && stored.pairingToken.length > 0;
  if (replacementToken.length < 16 || replacementToken.length > 256) {
    if (!(replacementToken.length === 0 && hasSavedToken)) {
      setStatus("Save failed: enter a replacement pairing token of 16–256 characters, or leave it blank to keep the saved token.");
      return;
    }
  }

  const values: Record<string, unknown> = { bridgeUrl };
  if (replacementToken.length > 0) {
    values.pairingToken = replacementToken;
  }
  await chrome.storage.local.set(values);
  pairingTokenInput.value = "";
  await chrome.runtime.sendMessage({ type: "config-updated" });
  setStatus("Settings saved. The service worker will reconnect if enabled.");
}

async function sendConnectionCommand(type: "connect" | "disconnect"): Promise<void> {
  await chrome.runtime.sendMessage({ type });
  await refreshConnectionStatus();
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void saveSettings().catch(() => setStatus("Save failed. Check extension storage permissions."));
});

connectButton.addEventListener("click", () => {
  setStatus("Enabling connection…");
  void sendConnectionCommand("connect").catch(() => setStatus("Unable to enable the local connection."));
});

disconnectButton.addEventListener("click", () => {
  setStatus("Disabling connection…");
  void sendConnectionCommand("disconnect").catch(() => setStatus("Unable to disable the local connection."));
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "session" || !(CONNECTION_STATUS_KEY in changes)) {
    return;
  }
  renderConnectionStatus(changes[CONNECTION_STATUS_KEY]?.newValue);
});

void load().catch(() => setStatus("Unable to load saved settings."));
