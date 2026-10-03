const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:8765/bridge";

const formElement = document.querySelector<HTMLFormElement>("#settings-form");
const bridgeUrlInputElement = document.querySelector<HTMLInputElement>("#bridge-url");
const pairingTokenInputElement = document.querySelector<HTMLInputElement>("#pairing-token");
const statusElement = document.querySelector<HTMLElement>("#status");
const extensionIdElement = document.querySelector<HTMLElement>("#extension-id");
const visualCaptureElement = document.querySelector<HTMLInputElement>("#visual-capture");
const visualClickElement = document.querySelector<HTMLInputElement>("#visual-click");
const pageNativeElement = document.querySelector<HTMLInputElement>("#page-native");

if (!formElement || !bridgeUrlInputElement || !pairingTokenInputElement || !statusElement || !extensionIdElement || !visualCaptureElement || !visualClickElement || !pageNativeElement) {
  throw new Error("God's Hand options page is missing required controls");
}

const form = formElement;
const bridgeUrlInput = bridgeUrlInputElement;
const pairingTokenInput = pairingTokenInputElement;
const status = statusElement;
const extensionId = extensionIdElement;
const visualCapture = visualCaptureElement;
const visualClick = visualClickElement;
const pageNative = pageNativeElement;

function setStatus(message: string): void {
  status.textContent = message;
}

function validateBridgeUrl(value: string): string | null {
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
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
    return `ws://127.0.0.1:${port}/bridge`;
  } catch {
    return null;
  }
}

async function load(): Promise<void> {
  await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => undefined);
  const settings = await chrome.storage.local.get({ bridgeUrl: DEFAULT_BRIDGE_URL, pairingToken: "", visualCaptureEnabled: false, visualClickEnabled: false, pageNativeEnabled: false });
  bridgeUrlInput.value = typeof settings.bridgeUrl === "string" ? settings.bridgeUrl : DEFAULT_BRIDGE_URL;
  pairingTokenInput.value = "";
  extensionId.textContent = chrome.runtime.id;
  visualCapture.checked = settings.visualCaptureEnabled === true;
  visualClick.checked = settings.visualClickEnabled === true;
  pageNative.checked = settings.pageNativeEnabled === true;
  setStatus(typeof settings.pairingToken === "string" && settings.pairingToken.length > 0
    ? "A pairing token is saved. Leave the token field blank to keep it."
    : "Enter the pairing token supplied by the local broker.");
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const bridgeUrl = validateBridgeUrl(bridgeUrlInput.value.trim());
  const replacementToken = pairingTokenInput.value.trim();
  void chrome.storage.local.get({ pairingToken: "" }).then(async (stored) => {
    const hasSavedToken = typeof stored.pairingToken === "string" && stored.pairingToken.length > 0;
    if (!bridgeUrl) {
      setStatus("Save failed: use ws://127.0.0.1:<port>/bridge.");
      return;
    }
    if (replacementToken.length === 0 && !hasSavedToken) {
      setStatus("Save failed: enter a pairing token of 16–256 characters.");
      return;
    }
    if (replacementToken.length > 0 && (replacementToken.length < 16 || replacementToken.length > 256)) {
      setStatus("Save failed: the pairing token must be 16–256 characters.");
      return;
    }
    if (visualClick.checked && !visualCapture.checked) {
      setStatus("Enable redacted screenshots before enabling visual click requests.");
      return;
    }
    const values: Record<string, unknown> = {
      bridgeUrl, visualCaptureEnabled: visualCapture.checked,
      visualClickEnabled: visualClick.checked, pageNativeEnabled: pageNative.checked,
    };
    if (replacementToken.length > 0) values.pairingToken = replacementToken;
    await chrome.storage.local.set(values);
    pairingTokenInput.value = "";
    await chrome.runtime.sendMessage({ type: "config-updated" });
    setStatus("Settings saved. The bridge will reconnect.");
  }).catch(() => setStatus("Save failed. Check extension storage permissions."));
});

void load().catch(() => setStatus("Unable to load saved settings."));
