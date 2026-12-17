type Send = (method: "computer" | "read_page" | "debug_read" | "network", payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
type Action = Record<string, unknown> & { action: string };
interface Trial { steps: string[]; actions: Action[]; network?: "slow" | "offline" }
export interface Control { role: string; name: string; ref: string; disabled: boolean }
export interface Finding { problem: string; steps: string[]; seenIn: number }

/** Pressing these can reach real people, money or data even on a local site. */
const CAREFUL = /\b(delete|remove|destroy|erase|reset|log ?out|sign ?out|unsubscribe|deploy|publish|send|e-?mail|invite|share|pay|buy|purchase|order|checkout|subscribe|donate|transfer)\b/i;
const ODD: Array<[string, string]> = [
  ["nothing but spaces", "   "], ["5000 letters", "a".repeat(5_000)], ["code and quotes", `<b>x</b>'"; --`], ["-1", "-1"], ["a huge number", "999999999999999"], ["emoji and Arabic", "👩‍💻 مرحبا"],
];

export function readControls(listing: string): Control[] {
  return listing.split("\n").flatMap((line) => {
    const match = /^(\S+) (\S+) ("(?:[^"\\]|\\.)*")(.*)$/.exec(line);
    if (!match) return [];
    let name = "";
    try { name = JSON.parse(match[3]!) as string; } catch { return []; }
    return name ? [{ ref: match[1]!, role: match[2]!, name, disabled: /\[[^\]]*disabled/.test(match[4]!) }] : [];
  });
}

export function planTrials(controls: Control[], everything: boolean): { trials: Trial[]; skipped: string[] } {
  const usable = controls.filter(({ disabled, ref }) => !disabled && !ref.includes("/"));
  const names = (roles: RegExp): string[] => {
    const all = usable.filter(({ role }) => roles.test(role)).map(({ name }) => name);
    // A name that occurs twice could press the wrong one.
    return all.filter((name, index) => all.indexOf(name) === index && all.lastIndexOf(name) === index);
  };
  const fields = names(/^(textbox|searchbox|spinbutton)$/).slice(0, 12);
  const all = names(/^(button|tab|switch|checkbox|menuitem)$/);
  const buttons = all.filter((name) => everything || !CAREFUL.test(name)).slice(0, 12);
  const click = (target: string, action = "left_click"): Action => ({ action, target, screenshot: false });
  const trials: Trial[] = [];
  for (const name of buttons) trials.push({ steps: [`Click "${name}"`], actions: [click(name)] });
  for (const name of buttons) trials.push({ steps: [`Click "${name}" twice, quickly`], actions: [click(name, "double_click")] });
  if (fields.length > 0) {
    for (const [what, value] of ODD) for (const name of [...buttons.slice(0, 3), undefined]) {
      if (name === undefined && buttons.length > 0) continue;
      trials.push({ steps: [...fields.map((field) => `Fill "${field}" with ${what}`), name ? `Click "${name}"` : "Press Enter"], actions: [...fields.map((field) => ({ action: "fill", target: field, text: value, screenshot: false })), name ? click(name) : { action: "key", text: "Enter", screenshot: false }] });
    }
  }
  for (const name of buttons.slice(0, 5)) {
    trials.push({ network: "slow", steps: ["Make the network slow", `Click "${name}"`, `Click "${name}" again before it answers`], actions: [click(name), click(name)] });
    trials.push({ network: "offline", steps: ["Go offline", `Click "${name}"`], actions: [click(name)] });
    trials.push({ steps: [`Click "${name}"`, "Go back", "Go forward"], actions: [click(name), { action: "go_back", screenshot: false }, { action: "go_forward", screenshot: false }] });
  }
  return { trials, skipped: all.filter((name) => !buttons.includes(name)).slice(0, 20) };
}

const alike = (problem: string): string => problem.replace(/\d+/g, "#").slice(0, 160);

/** What is wrong in a report, leaving out what a working page also does: refusing bad input, or failing with no network. */
export function problemsIn(report: Record<string, unknown>, network?: string): string[] {
  type Issue = { kind?: string; level?: string; message?: string; where?: string; request?: { status?: number; method?: string; url?: string } };
  const issues = (report.issues as Issue[] | undefined ?? []).filter(({ kind, level, request }) => level === "error" && !(kind === "network" && (network !== undefined || (request?.status !== undefined && request.status >= 400 && request.status < 500))));
  const page = report.page as { silentProblems?: string[]; overlay?: string; blank?: boolean } | undefined;
  return [
    ...issues.filter(({ message }) => network !== "offline" || !/failed to fetch|networkerror|err_internet|load failed/i.test(message ?? "")).map(({ message, where, request }) => `${message ?? ""}${request?.url ? ` (${request.method ?? "GET"} ${request.url.slice(0, 120)})` : where ? ` at ${where}` : ""}`.slice(0, 400)),
    ...(page?.overlay ? [`Crash screen: ${page.overlay.slice(0, 300)}`] : []),
    ...(page?.blank ? ["The page went blank"] : []),
    ...(page?.silentProblems ?? []).map((problem) => problem.slice(0, 300)),
  ];
}

const isLocal = (url: string): boolean => { try { const { hostname } = new URL(url); return /^(localhost|127(\.\d+){3}|\[::1\])$/.test(hostname) || hostname.endsWith(".localhost"); } catch { return false; } };

/** Uses the user's own local page the way careless and unlucky people do, and reports what broke and how. */
export async function tryToBreak(send: Send, options: { tabId?: number | undefined; from?: number | undefined; everything?: boolean | undefined; budgetMs?: number }): Promise<Record<string, unknown>> {
  const until = Date.now() + (options.budgetMs ?? 45_000);
  const from = options.from ?? 0;
  const first = await send("read_page", { ...(options.tabId === undefined ? {} : { tabId: options.tabId }), query: "", limit: 300 });
  const tabId = Number(first.tabId);
  const url = String(first.url ?? "");
  if (!isLocal(url)) throw Object.assign(new Error("This presses everything with odd input, so it runs only on pages on this computer, such as localhost"), { code: "LOCAL_ONLY", inputMayHaveBeenDispatched: false });
  const { trials, skipped } = planTrials(readControls(String(first.controls ?? "")), options.everything === true);
  const computer = (action: Action): Promise<Record<string, unknown>> => send("computer", { tabId, ...action });
  const fresh = async (): Promise<number> => {
    if ((await send("debug_read", { tabId, limit: 1 })).openDialog) await computer({ action: "accept_dialog", screenshot: false }).catch(() => undefined);
    await computer({ action: "navigate", url, screenshot: false });
    await computer({ action: "wait", duration: 0.4, screenshot: false });
    return Number((await send("debug_read", { tabId, limit: 1 })).cursor ?? 0);
  };
  const found = new Map<string, Finding>();
  let tried = 0;
  let unfinished = 0;
  try {
    const before = await fresh();
    await computer({ action: "wait", duration: 1.2, screenshot: false });
    // What is wrong before anything is touched is reported once, as that.
    const usual = new Set<string>();
    for (const problem of problemsIn(await send("debug_read", { tabId, since: Math.max(0, before - 50), limit: 50 }))) { usual.add(alike(problem)); found.set(alike(problem), { problem, steps: ["Only open the page"], seenIn: 0 }); }
    for (const trial of trials.slice(from)) {
      if (Date.now() > until) break;
      tried += 1;
      const since = await fresh();
      if (trial.network) await send("network", { tabId, speed: trial.network });
      let done = true;
      for (const action of trial.actions) {
        try { await computer(action); }
        catch (error) {
          const { code } = error as { code?: string };
          if (["GODS_HAND_OFF", "TAB_CLOSED", "TAB_NOT_AUTHORIZED", "CONTROL_OFF", "SITE_BLOCKED", "EXTENSION_OUTDATED"].includes(code ?? "")) throw error;
          if (code === "DIALOG_OPEN") { await computer({ action: "dismiss_dialog", screenshot: false }).catch(() => undefined); continue; }
          // A menu that closed or a page that moved on: the rest of this attempt has no meaning.
          done = false; break;
        }
      }
      if (!done) unfinished += 1;
      if (trial.network) await send("network", { tabId, speed: "normal" });
      await computer({ action: "wait", duration: trial.network === "slow" ? 1.6 : 0.5, screenshot: false }).catch(() => undefined);
      for (const problem of problemsIn(await send("debug_read", { tabId, since, limit: 50 }), trial.network)) {
        const key = alike(problem);
        if (usual.has(key)) continue;
        const known = found.get(key);
        if (known) known.seenIn += 1; else found.set(key, { problem, steps: ["Open the page", ...trial.steps], seenIn: 1 });
      }
    }
  } finally { await send("network", { tabId, speed: "normal" }).catch(() => undefined); }
  const next = from + tried;
  return {
    status: "ok", tabId, url, tried, of: trials.length, problems: [...found.values()],
    ...(unfinished ? { unfinished: `${unfinished} attempts stopped halfway, because a control was gone by then` } : {}),
    ...(skipped.length ? { notPressed: skipped, whyNot: "These may delete, send or pay. Use everything: true only if the user agrees" } : {}),
    ...(next < trials.length ? { next: `Call again with from: ${next} for the other ${trials.length - next} attempts` } : {}),
    ...(trials.length === 0 ? { note: "Nothing to press or fill was found on this page" } : {}),
    untrustedContent: true,
  };
}
