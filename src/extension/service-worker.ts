import type { BridgeRequest } from "../protocol.js";
import {
  ExtensionConnectionController,
  type ExtensionChromeApi,
} from "./connection.js";

function createChromeApi(): ExtensionChromeApi {
  return {
    runtime: { id: chrome.runtime.id },
    storage: {
      local: chrome.storage.local,
      session: chrome.storage.session,
    },
    alarms: {
      create: (name: string, info: { delayInMinutes: number }) => chrome.alarms.create(name, info),
      clear: (name: string) => chrome.alarms.clear(name),
      onAlarm: chrome.alarms.onAlarm,
    },
  } as unknown as ExtensionChromeApi;
}

export const extensionController =
  typeof chrome === "undefined" ? null : new ExtensionConnectionController({ api: createChromeApi() });

function runSafely(action: () => Promise<void>): void {
  void action().catch(() => undefined);
}

if (extensionController !== null) {
  chrome.runtime.onInstalled.addListener(() => {
    runSafely(() => extensionController.start());
  });

  chrome.runtime.onStartup.addListener(() => {
    runSafely(() => extensionController.start());
  });

  chrome.runtime.onMessage.addListener((message: unknown) => {
    if (typeof message !== "object" || message === null || !("type" in message)) {
      return;
    }

    if (message.type === "config-updated") {
      runSafely(() => extensionController.configurationUpdated());
    } else if (message.type === "connect") {
      runSafely(() => extensionController.connectNow());
    } else if (message.type === "disconnect") {
      runSafely(() => extensionController.disconnect());
    }
  });

  runSafely(() => extensionController.start());
}

// Keep the request type referenced in this module so the extension build
// continues to validate the shared protocol's request surface.
export type PhaseOneRequest = BridgeRequest;
