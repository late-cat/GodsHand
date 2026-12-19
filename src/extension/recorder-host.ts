import { trim, type Moment } from "../observation/rewind.js";
import { access, covered, isBlocked, loadAccess } from "./access.js";
import type { LearnedStep } from "./recorder.js";
import { readSettings } from "./settings.js";

/** The worker's half of recorder.ts: which pages are recorded, and what outlives a page. */
const LOCAL = ["http://localhost/*", "https://localhost/*", "http://127.0.0.1/*", "https://127.0.0.1/*", "http://*.localhost/*", "https://*.localhost/*"];
const IDS = ["gods-hand-recorder", "gods-hand-recorder-hooks"];
const MAX_STEPS = 60;
export interface Learning { startUrl: string; steps: LearnedStep[] }

/** Recording is automatic only on localhost, where people debug their own pages. */
export async function syncRecorders(): Promise<void> {
  await loadAccess();
  const { rewindEnabled, autoLocalhost } = await readSettings();
  const wanted = rewindEnabled && (access.mode === "all" ? access.on : autoLocalhost) && !isBlocked("http://localhost/");
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: IDS });
  // The user's own sites are recorded like localhost: that is where they look for faults.
  const mine = access.own.filter((site) => /^[a-z0-9.-]+$/i.test(site) && !isBlocked(`https://${site}/`)).flatMap((site) => [`*://${site}/*`, `*://*.${site}/*`]);
  const matches = [...LOCAL, ...mine];
  const same = registered.length === IDS.length && registered.every((script) => script.matches?.join() === matches.join());
  if (wanted && same) return;
  if (registered.length > 0) await chrome.scripting.unregisterContentScripts({ ids: registered.map(({ id }) => id) });
  if (!wanted) return;
  await chrome.scripting.registerContentScripts([
    { id: IDS[0]!, js: ["recorder.js"], matches, runAt: "document_start" },
    { id: IDS[1]!, js: ["recorder-hooks.js"], matches, runAt: "document_start", world: "MAIN" },
  ]);
}

async function inject(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["recorder.js"], injectImmediately: true });
  await chrome.scripting.executeScript({ target: { tabId }, files: ["recorder-hooks.js"], world: "MAIN", injectImmediately: true });
}
const tell = (tabId: number, message: Record<string, unknown>): Promise<unknown> => chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => undefined);

/** Undefined when this page was not being recorded; from now on it is. */
export async function readMoments(tabId: number): Promise<Moment[] | undefined> {
  const answer = await tell(tabId, { type: "recorder-read" }) as { moments?: Moment[] } | undefined;
  if (answer?.moments) return answer.moments;
  await inject(tabId);
  return undefined;
}

// Steps arrive faster than storage answers, so they are written one after another.
let writing: Promise<unknown> = Promise.resolve();
const inOrder = <T>(work: () => Promise<T>): Promise<T> => { const done = writing.then(work, work); writing = done.catch(() => undefined); return done; };
async function learningOf(tabId: number): Promise<Learning | undefined> { const key = `learning:${tabId}`; return (await chrome.storage.session.get(key))[key] as Learning | undefined; }

export async function startLearning(tabId: number): Promise<void> {
  const { url = "" } = await chrome.tabs.get(tabId);
  await inOrder(() => chrome.storage.session.set({ [`learning:${tabId}`]: { startUrl: url, steps: [] } satisfies Learning }));
  await inject(tabId);
  await tell(tabId, { type: "recorder-learn", on: true });
}

export async function stopLearning(tabId: number): Promise<Learning | undefined> {
  await tell(tabId, { type: "recorder-learn", on: false });
  // The last field reports what was typed as it is told to stop.
  await new Promise((resolve) => setTimeout(resolve, 120));
  return inOrder(async () => { const learned = await learningOf(tabId); await chrome.storage.session.remove(`learning:${tabId}`); return learned; });
}

/** Typing in a field twice, or a field reporting itself twice, is one step: what it held in the end. */
export function addStep(steps: LearnedStep[], step: LearnedStep): LearnedStep[] {
  const last = steps.at(-1);
  if (last && ["fill", "select"].includes(step.action) && last.action === step.action && last.target === step.target && last.within === step.within) return [...steps.slice(0, -1), step];
  return steps.length >= MAX_STEPS ? steps : [...steps, step];
}

export function listenToRecorders(allowed: (tabId: number) => boolean): void {
  chrome.runtime.onMessage.addListener((message: { type?: string; moments?: Moment[]; step?: LearnedStep }, sender, respond) => {
    const tabId = sender.tab?.id;
    if (sender.id !== chrome.runtime.id || tabId === undefined || sender.frameId !== 0 || !String(message?.type).startsWith("recorder-")) return;
    const key = `rewind:${tabId}`;
    if (message.type === "recorder-keep" && Array.isArray(message.moments)) void chrome.storage.session.set({ [key]: trim(message.moments, Date.now()) }).catch(() => undefined);
    if (message.type === "recorder-step" && message.step) {
      const { step } = message;
      void inOrder(async () => {
        const learned = await learningOf(tabId);
        if (learned && (covered(sender.tab?.url) || allowed(tabId))) await chrome.storage.session.set({ [`learning:${tabId}`]: { ...learned, steps: addStep(learned.steps, step) } });
      }).catch(() => undefined);
    }
    if (message.type !== "recorder-hello") return;
    void Promise.all([chrome.storage.session.get(key), learningOf(tabId)])
      .then(([stored, learned]) => respond({ moments: stored[key] ?? [], learning: learned !== undefined }), () => respond({}));
    return true;
  });
  // A task often goes over several pages, and each new one has to be joined.
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.status !== "loading" && change.status !== "complete") return;
    void learningOf(tabId).then((learned) => (learned ? inject(tabId) : undefined)).catch(() => undefined);
  });
  chrome.tabs.onRemoved.addListener((tabId) => { void chrome.storage.session.remove([`rewind:${tabId}`, `learning:${tabId}`]).catch(() => undefined); });
}
