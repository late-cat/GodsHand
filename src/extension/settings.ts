/** Every setting and its default, shared by the worker that enforces them and the page that shows them. */
export const DEFAULT_SETTINGS = {
  bridgeUrl: "ws://127.0.0.1:8765/bridge",
  autoLocalhost: true,
  controlEnabled: true,
  screenshotsEnabled: true,
  volumeEnabled: true,
  keyboardEnabled: false,
};
export type Settings = typeof DEFAULT_SETTINGS;

export async function readSettings(): Promise<Settings> {
  return await chrome.storage.local.get(DEFAULT_SETTINGS) as Settings;
}

export interface Activity { at: number; what: string; where: string; failed: boolean }
export const ACTIVITY_KEY = "activity";
