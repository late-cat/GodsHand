type Send = (method: "computer" | "read_page" | "debug_read" | "network" | "rewind" | "page_reload", payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
type Action = Record<string, unknown> & { action: string };
interface Trial { steps: string[]; actions: Action[]; network?: "slow" | "offline"; kind?: "normal" | "odd"; field?: string; probe?: string }
interface Saving { trial: Trial; method: string; path: string }
/** What each page sends when its buttons are pressed, kept between calls: the test of failures comes last. */
const sendings = new Map<string, Saving[]>();
const GOOD_NEWS = /\b(saved|success\w*|thank\w*|done|added|created|updated|sent|ordered|placed|confirmed|complete\w*|welcome)\b|✓|✔/i;
export interface Control { role: string; name: string; ref: string; disabled: boolean; x?: number; y?: number }
export interface Finding { problem: string; steps: string[]; seenIn: number; ordinaryUse?: true }

/** Pressing these can reach real people, money or data even on a local site. */
const CAREFUL = /\b(delete|remove|destroy|erase|reset|log ?out|sign ?out|unsubscribe|deploy|publish|send|e-?mail|invite|share|pay|buy|purchase|order|checkout|subscribe|donate|transfer)\b/i;
type Kind = "email" | "number" | "date" | "password" | "url" | "phone" | "text";
const LONG = "a".repeat(5_000);
/** Harmless on purpose: a tag that does nothing, to see whether typed text is put into the page as markup. */
export const probe = (id: string): string => `O'Brien "quoted" <i data-gh-probe="${id}">tag</i> & more`;
/** What a careful person would type. Everything else in a form holds these while one field is tested. */
const ORDINARY: Record<Kind, string> = { email: "test.user@example.com", number: "2", date: "2025-06-15", password: "Test-pass-123", url: "https://example.com", phone: "+1 555 010 0199", text: "Test" };
/** What breaks forms in practice, by the kind of field. "PROBE" stands for the tag above. */
const ODD: Record<Kind, Array<[string, string]>> = {
  text: [["nothing but spaces", "   "], ["5000 letters", LONG], ["quotes and a tag", "PROBE"], ["emoji and Arabic", "👩‍💻 مرحبا"]],
  email: [["something that is not an email address", "not-an-email"], ["5000 letters", LONG], ["quotes and a tag", "PROBE"]],
  number: [["-1", "-1"], ["0", "0"], ["a huge number", "999999999999999"], ["letters", "abc"]],
  date: [["the year 0000", "0000-01-01"], ["the year 9999", "9999-12-31"], ["letters", "abc"]],
  password: [["nothing but spaces", "   "], ["5000 letters", LONG], ["quotes and a tag", "PROBE"]],
  url: [["something that is not an address", "not a url"], ["5000 letters", LONG], ["quotes and a tag", "PROBE"]],
  phone: [["letters", "abc"], ["5000 letters", LONG]],
};
const SUBMITS = /\b(save|submit|add|create|register|sign ?(up|in)|log ?in|login|update|post|search|go|ok|next|continue|apply|confirm|done|enter|find|filter|calculate|convert)\b/i;
/** Error text meant for the developer. Shown to a visitor, it also tells an attacker how the server is built. */
export const INTERNALS = /SQLITE_\w+|SQLSTATE|syntax error at or near|ORA-\d{4,}|Traceback \(most recent call last\)|\bat [\w.$<>]+ \((?:\/|[A-Za-z]:\\|file:|node:)[^)]*:\d+:\d+\)|File "[^"]+\.py", line \d+|\w*(Sequelize|Prisma|Mongo|Mongoose|TypeORM|Knex|Postgres|MySQL)\w*Error|NullPointerException|java\.lang\.\w+Exception|Unhandled (exception|rejection)|Stack trace:|no such (table|column)|Unknown column|duplicate key value violates/i;

export function kindOf({ role, name }: Pick<Control, "role" | "name">): Kind {
  if (role === "spinbutton") return "number";
  const words = name.toLowerCase();
  if (/e-?mail/.test(words)) return "email";
  if (/pass(word|code)?\b|pwd/.test(words)) return "password";
  if (/phone|mobile|\btel\b/.test(words)) return "phone";
  if (/\b(url|website|link|homepage)\b/.test(words)) return "url";
  if (/\b(date|birth|birthday|dob|deadline|due)\b/.test(words)) return "date";
  if (/\b(age|amount|qty|quantity|price|number|count|year|total|size|weight|height|zip|postal)\b/.test(words)) return "number";
  return "text";
}

export function readControls(listing: string): Control[] {
  return listing.split("\n").flatMap((line) => {
    const match = /^(\S+) (\S+) ("(?:[^"\\]|\\.)*")(.*)$/.exec(line);
    if (!match) return [];
    let name = "";
    try { name = JSON.parse(match[3]!) as string; } catch { return []; }
    const place = / @(\d+),(\d+)$/.exec(match[4]!);
    return name ? [{ ref: match[1]!, role: match[2]!, name, disabled: /\[[^\]]*disabled/.test(match[4]!), ...(place ? { x: Number(place[1]), y: Number(place[2]) } : {}) }] : [];
  });
}

export function planTrials(controls: Control[], everything: boolean, seed = String(Date.now() % 100_000)): { trials: Trial[]; skipped: string[]; sends: string[] } {
  const usable = controls.filter(({ disabled, ref }) => !disabled && !ref.includes("/"));
  const once = <T extends { name: string }>(list: T[]): T[] => list.filter(({ name }) => list.filter((other) => other.name === name).length === 1);
  // A name that occurs twice could press the wrong one.
  const fields = once(usable.filter(({ role }) => /^(textbox|searchbox|spinbutton)$/.test(role))).slice(0, 6);
  const all = once(usable.filter(({ role }) => /^(button|tab|switch|checkbox|menuitem)$/.test(role))).map(({ name }) => name);
  const buttons = all.filter((name) => everything || !CAREFUL.test(name)).slice(0, 12);
  // Many forms keep their button switched off until the fields are filled.
  const lockedNames = controls.filter(({ disabled, ref, role }) => disabled && !ref.includes("/") && /^button$/.test(role)).map(({ name }) => name);
  const locked = lockedNames.filter((name, index) => lockedNames.indexOf(name) === index && !buttons.includes(name) && (everything || !CAREFUL.test(name))).slice(0, 2);
  // The button a form is sent with: the one that waits for the form, else one that sounds like it.
  const likely = [...new Set([...locked, ...buttons.filter((name) => SUBMITS.test(name))])];
  const submits = likely.length > 0 ? likely : buttons;
  // A page often holds several small forms. A field belongs with the button next to it, after it or below it.
  const placed = submits.map((name) => controls.find((control) => control.name === name && !control.ref.includes("/"))).filter((control): control is Control & { x: number; y: number } => control?.x !== undefined && control.y !== undefined);
  const sentWith = (field: Control): string | undefined => {
    if (field.x === undefined || field.y === undefined || placed.length === 0) return submits[0];
    const far = ({ x, y }: { x: number; y: number }): number => Math.hypot(x - field.x!, (y - field.y!) * 2) + (y < field.y! - 12 || (Math.abs(y - field.y!) <= 12 && x < field.x!) ? 2_000 : 0);
    return [...placed].sort((a, b) => far(a) - far(b))[0]!.name;
  };
  const click = (target: string, action = "left_click"): Action => ({ action, target, screenshot: false });
  const press = (name: string | undefined): Action => (name ? click(name) : { action: "key", text: "Enter", screenshot: false });
  const pressed = (name: string | undefined): string => (name ? `Click "${name}"` : "Press Enter");
  const fill = (odd?: { field: string; value: string }): Action[] => fields.map((field) => ({ action: "fill", target: field.name, text: odd?.field === field.name ? odd.value : ORDINARY[kindOf(field)], screenshot: false }));
  const trials: Trial[] = [];
  for (const name of buttons) trials.push({ steps: [`Click "${name}"`], actions: [click(name)] });
  for (const name of buttons) trials.push({ steps: [`Click "${name}" twice, quickly`], actions: [click(name, "double_click")] });
  if (fields.length > 0) {
    // First what everyone does: fill it in properly and send it. If that fails, nothing else matters as much.
    for (const name of submits.length > 0 ? [...new Set(fields.map(sentWith))].slice(0, 3) : [undefined]) trials.push({ kind: "normal", steps: [fields.length > 1 ? "Fill every field with an ordinary value" : `Fill "${fields[0]!.name}" with an ordinary value`, pressed(name)], actions: [...fill(), press(name)] });
    // Then one odd value at a time, so a fault names the field that causes it.
    fields.forEach((field, index) => {
      for (const [what, value] of ODD[kindOf(field)]) {
        const id = `${seed}-${index}`;
        trials.push({ kind: "odd", field: field.name, ...(value === "PROBE" ? { probe: id } : {}), steps: [`Fill "${field.name}" with ${what}${fields.length > 1 ? ", and the other fields with ordinary values" : ""}`, pressed(sentWith(field))],
          actions: [...fill({ field: field.name, value: value === "PROBE" ? probe(id) : value }), press(sentWith(field))] });
      }
    });
  }
  for (const name of buttons.slice(0, 5)) {
    trials.push({ network: "slow", steps: ["Make the network slow", `Click "${name}"`, `Click "${name}" again before it answers`], actions: [click(name), click(name)] });
    trials.push({ network: "offline", steps: ["Go offline", `Click "${name}"`], actions: [click(name)] });
    trials.push({ steps: [`Click "${name}"`, "Go back", "Go forward"], actions: [click(name), { action: "go_back", screenshot: false }, { action: "go_forward", screenshot: false }] });
  }
  // Buttons that send a form: pressed with the form empty, they may rightly do nothing.
  return { trials, skipped: all.filter((name) => !buttons.includes(name)).slice(0, 20), sends: fields.map(sentWith).filter((name): name is string => name !== undefined) };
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

/** Uses the user's own page the way careless and unlucky people do, and reports what broke and how. */
export async function tryToBreak(send: Send, options: { tabId?: number | undefined; from?: number | undefined; everything?: boolean | undefined; budgetMs?: number }): Promise<Record<string, unknown>> {
  const until = Date.now() + (options.budgetMs ?? 45_000);
  const from = options.from ?? 0;
  const first = await send("read_page", { ...(options.tabId === undefined ? {} : { tabId: options.tabId }), query: "", limit: 300 });
  const tabId = Number(first.tabId);
  const url = String(first.url ?? "");
  // Refused here unless the page is on this computer or on a site the user listed as their own.
  await send("network", { tabId, speed: "normal" });
  const { trials, skipped, sends } = planTrials(readControls(String(first.controls ?? "")), options.everything !== false);
  const computer = (action: Action): Promise<Record<string, unknown>> => send("computer", { tabId, ...action });
  const fresh = async (): Promise<number> => {
    if ((await send("debug_read", { tabId, limit: 1 })).openDialog) await computer({ action: "accept_dialog", screenshot: false }).catch(() => undefined);
    // Going to the address a page is already at, when only the part after # differs, loads nothing anew:
    // what the last attempt opened would still be open. Such pages are reloaded instead.
    if (url.includes("#")) await send("page_reload", { tabId });
    else { await computer({ action: "navigate", url, screenshot: false }); await computer({ action: "wait", duration: 0.4, screenshot: false }); }
    return Number((await send("debug_read", { tabId, limit: 1 })).cursor ?? 0);
  };
  const found = new Map<string, Finding>();
  const page = `${tabId} ${url}`;
  if (from === 0) sendings.delete(page);
  const known = sendings.get(page) ?? [];
  sendings.set(page, known);
  if (sendings.size > 20) sendings.delete(sendings.keys().next().value!);
  /** What happened after the last click on this button, or nothing if the page was not being recorded. */
  const after = async (name: string | undefined): Promise<string[] | undefined> => {
    const past = await send("rewind", { tabId, seconds: 6 }).catch(() => ({} as Record<string, unknown>));
    const lines = Array.isArray(past.timeline) ? past.timeline as string[] : [];
    const at = lines.map((line) => (name === undefined ? / Pressed Enter/.test(line) : line.includes(`Clicked ${JSON.stringify(name)}`))).lastIndexOf(true);
    return past.status === "ok" && at >= 0 ? lines.slice(at + 1) : undefined;
  };
  const unspoken: Array<{ when: string; steps: string[]; then: string }> = [];
  const asHtml: Array<{ field: string; steps: string[] }> = [];
  const internals: Array<{ what: string; steps: string[] }> = [];
  let phone: string[] | undefined;
  let tried = 0;
  let unfinished = 0;
  const dead: string[] = [];
  try {
    // From here on: what happened before this test began, on this page or an earlier one, is not its business.
    const before = Number((await send("debug_read", { tabId, limit: 1 })).cursor ?? 0);
    await fresh();
    await computer({ action: "wait", duration: 1.2, screenshot: false });
    // What is wrong before anything is touched is reported once, as that.
    const usual = new Set<string>();
    for (const problem of problemsIn(await send("debug_read", { tabId, since: before, limit: 50 }))) { usual.add(alike(problem)); found.set(alike(problem), { problem, steps: ["Only open the page"], seenIn: 0 }); }
    // Once per page: what breaks at the size of a phone.
    if (from === 0) phone = await send("debug_read", { tabId, include: ["phone"], limit: 1 }).then((look) => (look.phone as { problems?: string[] } | undefined)?.problems, () => undefined);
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
      const told = await send("debug_read", { tabId, since, limit: 50 });
      // A menu or dialog that an attempt opened covers what is under it. That is how they work, not a fault.
      const wrong = problemsIn(told, trial.network).filter((problem) => !usual.has(alike(problem)) && !/cannot be clicked: .* lies on top of it/.test(problem));
      const lastAct = trial.actions.at(-1)!;
      const pressed = done && !trial.network && lastAct.action === "left_click" ? String(lastAct.target) : undefined;
      if (done && !trial.network && (pressed !== undefined || lastAct.action === "key")) {
        const lines = await after(pressed);
        // The harmless tag came back as a real part of the page: typed text is treated as markup there.
        if (trial.probe && trial.field && lines?.some((line) => line.includes(`as HTML: ${trial.probe}`)) && !asHtml.some(({ field }) => field === trial.field)) asHtml.push({ field: trial.field, steps: ["Open the page", ...trial.steps] });
        // Text meant for the developer, shown to whoever uses the page, or handed over in an answer.
        const shown = lines?.filter((line) => / The page showed: /.test(line)).map((line) => line.replace(/^.*? The page showed: /, "")).find((words) => INTERNALS.test(words));
        const answered = (told.issues as Array<{ request?: { method?: string; url?: string; responseBody?: string } }> | undefined ?? []).find(({ request }) => INTERNALS.test(request?.responseBody ?? ""))?.request;
        const what = shown ? `The page shows the server's internal error to the user: "${INTERNALS.exec(shown)![0].slice(0, 80)}"` : answered ? `The answer of ${answered.method} ${(answered.url ?? "").replace(/^https?:\/\/[^/]+/, "").slice(0, 80)} contains the server's internal error ("${INTERNALS.exec(answered.responseBody!)![0].slice(0, 80)}"), for anyone who looks` : undefined;
        if (what && !internals.some((one) => alike(one.what) === alike(what))) internals.push({ what, steps: ["Open the page", ...trial.steps] });
      }
      if (pressed !== undefined) {
        const lines = await after(pressed);
        // A plain click after which nothing was asked, shown or changed: the button may be unfinished.
        if (lines && lines.length === 0 && trial.actions.length === 1 && wrong.length === 0 && !sends.includes(pressed)) dead.push(pressed);
        // What this button saves, to see later what the page does when exactly that fails.
        const sent = /^-?[\d.]+s (POST|PUT|PATCH|DELETE) (\/[^\s?]*)/.exec(lines?.find((line) => /^-?[\d.]+s (POST|PUT|PATCH|DELETE) \//.test(line)) ?? "");
        if (sent && wrong.length === 0 && !known.some((saving) => saving.path === sent[2] && saving.method === sent[1])) known.push({ trial, method: sent[1]!, path: sent[2]! });
      }
      for (const problem of wrong) {
        const key = alike(problem);
        const known = found.get(key);
        if (known) known.seenIn += 1; else found.set(key, { problem, steps: ["Open the page", ...trial.steps], seenIn: 1, ...(trial.kind === "normal" ? { ordinaryUse: true as const } : {}) });
      }
    }
    // Last of all: each thing the page saves is made to fail once. Does the page tell the user?
    while (from + tried >= trials.length && known.length > 0 && Date.now() < until + 12_000) {
      const { trial, method, path } = known.shift()!;
      const since = await fresh();
      await send("network", { tabId, speed: "normal", fail: path });
      let done = true;
      for (const action of trial.actions) { try { await computer(action); } catch { done = false; break; } }
      await computer({ action: "wait", duration: 0.9, screenshot: false }).catch(() => undefined);
      const lines = done ? await after(String(trial.actions.at(-1)!.target)) : undefined;
      const report = await send("debug_read", { tabId, since, limit: 50 });
      await send("network", { tabId, speed: "normal" });
      const failedAt = lines?.findIndex((line) => line.includes(`FAILED ${method} ${path}`)) ?? -1;
      if (!lines || failedAt < 0) continue;
      const shown = lines.slice(failedAt + 1).filter((line) => / The page showed: /.test(line)).map((line) => line.replace(/^.*? The page showed: /, ""));
      const page = report.page as { visibleErrors?: unknown[]; errorPage?: string } | undefined;
      // Only what the failure itself set off: an error thrown since, not what was wrong with the page anyway.
      const crash = (report.issues as Array<{ kind?: string; level?: string; message?: string }> | undefined ?? []).filter(({ kind, level }) => level === "error" && kind !== "network").map(({ message }) => String(message))
        .find((problem) => !usual.has(alike(problem)) && !/Made to fail on purpose/.test(problem));
      const good = shown.find((words) => GOOD_NEWS.test(words) && !/fail|error|could not|couldn.t|unable|sorry|try again|wrong/i.test(words));
      const told = report.openDialog !== undefined || (page?.visibleErrors?.length ?? 0) > 0 || page?.errorPage !== undefined || shown.some((words) => /fail|error|could not|couldn.t|unable|sorry|try again|wrong|problem/i.test(words));
      const then = good ? `the page still said "${good.slice(0, 80)}", as if it had worked` : crash ? `the page crashed instead of telling the user: ${crash.slice(0, 160)}` : told ? undefined : shown.length > 0 ? `the page showed "${shown[0]!.slice(0, 80)}", which does not say that it failed` : "the page showed nothing, so the user cannot know it failed";
      if (then) unspoken.push({ when: `${method} ${path} fails`, steps: ["Open the page", ...trial.steps], then });
    }
  } finally { await send("network", { tabId, speed: "normal" }).catch(() => undefined); }
  const next = from + tried;
  const problems = [...found.values()].sort((a, b) => Number(b.ordinaryUse ?? false) - Number(a.ordinaryUse ?? false));
  const counted = [[problems.filter(({ ordinaryUse }) => ordinaryUse).length, "in ordinary use"], [problems.filter(({ ordinaryUse }) => !ordinaryUse).length, "with odd input or a bad network"], [asHtml.length, "where typed text becomes HTML"], [internals.length, "where internal errors are given away"], [unspoken.length, "where a failure is not told to the user"], [dead.length, "buttons that do nothing"], [phone?.length ?? 0, "on a phone"]] as const;
  return {
    status: "ok", tabId, url, tried, of: trials.length,
    verdict: counted.some(([count]) => count > 0) ? `Found: ${counted.filter(([count]) => count > 0).map(([count, what]) => `${count} ${what}`).join(", ")}${next < trials.length ? ". Not finished yet" : ""}` : next < trials.length ? "Nothing found so far. Not finished yet" : "Nothing broke in any attempt",
    problems,
    ...(asHtml.length ? { typedTextBecomesHtml: asHtml, whyItMatters: "Whatever is typed there is put into the page as HTML instead of as text. Someone could type a script that then runs for every visitor who sees it. Show it as text: textContent, or the framework's normal output, never innerHTML" } : {}),
    ...(internals.length ? { givesAwayInternals: internals } : {}),
    ...(phone?.length ? { onAPhone: phone } : {}),
    ...(unspoken.length ? { whenTheServerFails: unspoken, howTested: "Each address was made to answer with an error once, only in this tab. Nothing was changed on the server" } : {}),
    ...(dead.length ? { didNothing: dead, whyListed: "Clicking these asked the server nothing and changed nothing on the page. They may be unfinished or broken; some only act in a certain state" } : {}),
    ...(unfinished ? { unfinished: `${unfinished} attempts stopped halfway, because a control was gone by then` } : {}),
    ...(skipped.length ? { notPressed: skipped, whyNot: options.everything === false ? "Left out because everything was false" : "One test presses at most 12 buttons" } : {}),
    ...(next < trials.length ? { next: `Call again with from: ${next} for the other ${trials.length - next} attempts` } : known.length > 0 ? { next: `Call again with from: ${next} to finish testing what the page does when the server fails` } : {}),
    ...(trials.length === 0 ? { note: "Nothing to press or fill was found on this page" } : {}),
    untrustedContent: true,
  };
}
