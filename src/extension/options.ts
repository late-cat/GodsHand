const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:8765/bridge";

const formElement = document.querySelector<HTMLFormElement>("#settings-form");
const bridgeUrlInputElement = document.querySelector<HTMLInputElement>("#bridge-url");
const statusElement = document.querySelector<HTMLElement>("#status");
const extensionIdElement = document.querySelector<HTMLElement>("#extension-id");
const visualCaptureElement = document.querySelector<HTMLInputElement>("#visual-capture");
const visualClickElement = document.querySelector<HTMLInputElement>("#visual-click");
const pageNativeElement = document.querySelector<HTMLInputElement>("#page-native");

if (!formElement || !bridgeUrlInputElement || !statusElement || !extensionIdElement || !visualCaptureElement || !visualClickElement || !pageNativeElement) {
  throw new Error("God's Hand options page is missing required controls");
}

const form = formElement;
const bridgeUrlInput = bridgeUrlInputElement;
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
  const settings = await chrome.storage.local.get({ bridgeUrl: DEFAULT_BRIDGE_URL, visualCaptureEnabled: false, visualClickEnabled: false, pageNativeEnabled: false });
  bridgeUrlInput.value = typeof settings.bridgeUrl === "string" ? settings.bridgeUrl : DEFAULT_BRIDGE_URL;
  extensionId.textContent = chrome.runtime.id;
  visualCapture.checked = settings.visualCaptureEnabled === true;
  visualClick.checked = settings.visualClickEnabled === true;
  pageNative.checked = settings.pageNativeEnabled === true;
  setStatus("Review and configure your bridge settings.");
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const bridgeUrl = validateBridgeUrl(bridgeUrlInput.value.trim());
  void chrome.storage.local.get({}).then(async () => {
    if (!bridgeUrl) {
      setStatus("Save failed: use ws://127.0.0.1:<port>/bridge.");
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
    await chrome.storage.local.set(values);
    await chrome.runtime.sendMessage({ type: "config-updated" });
    setStatus("Settings saved. The bridge will reconnect.");
  }).catch(() => setStatus("Save failed. Check extension storage permissions."));
});

void load().catch(() => setStatus("Unable to load saved settings."));
