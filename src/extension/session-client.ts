import type { TabAccess } from "./icon.js";

export interface Overview {
  connected: boolean;
  mode: "all" | "chosen";
  on: boolean;
  blocked: string[];
  current: { tabId: number; title?: string; url?: string; webPage: boolean; access: TabAccess; automatic: boolean; site: string; blocked: boolean } | null;
  selectedTabId: number | null;
  tabs: Array<{ tabId: number; title: string; url: string | null }>;
}

export async function ask<T>(action: string, tabId?: number): Promise<T> {
  const reply = await chrome.runtime.sendMessage({ type: "session-control", action, ...(tabId === undefined ? {} : { tabId }) }) as { ok: boolean; error?: string } & T;
  if (!reply?.ok) throw new Error(reply?.error ?? "Gods Hand did not respond. Reload the extension and try again.");
  return reply;
}

export function host(url: string | null | undefined): string {
  try { return new URL(url ?? "").host; } catch { return ""; }
}
