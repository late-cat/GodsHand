import { readSettings } from "./settings.js";

/**
 * Where agents may work. "all": every website while the main switch is on.
 * "chosen": only tabs the user switches on one by one.
 */
export interface Access { mode: "all" | "chosen"; on: boolean; blocked: readonly string[]; own: readonly string[] }
export type Denial = "SWITCHED_OFF" | "SITE_BLOCKED";

export const access: Access = { mode: "all", on: false, blocked: [], own: [] };

/** Read before every request, so a switch the user just flipped is never out of date. */
export async function loadAccess(): Promise<Access> {
  const { access: mode, on, blockedSites, ownSites } = await readSettings();
  return Object.assign(access, { mode: mode === "chosen" ? "chosen" : "all", on: on === true, blocked: Array.isArray(blockedSites) ? blockedSites : [], own: Array.isArray(ownSites) ? ownSites : [] });
}

/** The name a site is blocked by. Its subdomains are blocked with it. */
export function siteName(url: string | null | undefined): string {
  try {
    const { protocol, hostname } = new URL(url ?? "");
    return /^https?:$/.test(protocol) ? hostname.replace(/^www\./, "").replace(/\.$/, "") : "";
  } catch { return ""; }
}

export function isBlocked(url: string | null | undefined, sites = access.blocked): boolean {
  const name = siteName(url);
  return name !== "" && sites.some((site) => name === site || name.endsWith(`.${site}`));
}

/** A site the user listed as their own, or anything under it. A blocked site is never treated as one. */
export function isOwnSite(url: string | null | undefined): boolean {
  return isBlocked(url, access.own) && !isBlocked(url);
}

/** Why nothing may happen on this address, whatever was allowed before. */
export function denied(url: string | null | undefined): Denial | undefined {
  if (access.mode === "all" && !access.on) return "SWITCHED_OFF";
  return isBlocked(url) ? "SITE_BLOCKED" : undefined;
}

/** True when the main switch covers this page, so no click on the tab is needed. */
export function covered(url: string | null | undefined): boolean {
  return access.mode === "all" && siteName(url) !== "" && denied(url) === undefined;
}

export function refuse(reason: Denial, url?: string | null): Error & { code: string } {
  return reason === "SWITCHED_OFF"
    ? Object.assign(new Error("Gods Hand is switched off in Chrome. Ask the user to click its icon and turn it on. It then stays on"), { code: "GODS_HAND_OFF", inputMayHaveBeenDispatched: false })
    : Object.assign(new Error(`The user does not let agents use ${siteName(url).slice(0, 80) || "this site"}. Do not look for another way in. Work on another page by tabId or open_tab, or tell the user`), { code: "SITE_BLOCKED", inputMayHaveBeenDispatched: false });
}
