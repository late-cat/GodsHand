export interface WatchRequest { tabId: number; errors?: boolean | undefined; text?: string | undefined; url?: string | undefined; gone?: boolean | undefined; minutes?: number | undefined; reloadMinutes?: number | undefined; message?: string | undefined }
interface Watch extends WatchRequest { id: number; started: number; state: "watching" | "happened" | "gave up" | "stopped"; ended?: number; reason?: string; timer?: ReturnType<typeof setTimeout>; reloadedAt: number; lastSeen?: number; toldAt?: number; caught: string[] }
type Peek = (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;

const EVERY_MS = 5_000;
const ENDS_IT = ["TAB_CLOSED", "SITE_BLOCKED", "NOT_ALLOWED", "EXTENSION_OUTDATED", "INVALID_FIELD", "OLDER_SERVER_RUNNING"];

/** Keeps an eye on pages while the user does something else, and tells them once when it happens. */
export class Watches {
  private readonly all = new Map<number, Watch>();
  private next = 1;
  public constructor(private readonly peek: Peek, private readonly tell: (title: string, message: string) => Promise<unknown>, private readonly everyMs = EVERY_MS) {}

  public async start(request: WatchRequest): Promise<Record<string, unknown>> {
    if ([...this.all.values()].filter(({ state }) => state === "watching").length >= 10) throw Object.assign(new Error("Ten watches are already running. Stop one first"), { code: "TOO_MANY_WATCHES" });
    const watch: Watch = { ...request, id: this.next++, started: Date.now(), state: "watching", reloadedAt: Date.now(), caught: [] };
    if (request.errors) {
      // A guard: stays, and speaks up every time the page breaks. What is already broken is not news.
      const first = await this.peek({ tabId: request.tabId, problems: true });
      watch.lastSeen = typeof first.now === "number" ? first.now : Date.now();
      this.all.set(watch.id, watch);
      this.later(watch);
      return { status: "guarding", watchId: watch.id, minutes: request.minutes ?? 120, note: "The user gets a notification whenever this page throws an error or a request fails, while this editor and the tab stay open. Ask for the list to read what was caught" };
    }
    // The first look is made now, so a wrong tab or words that are already there come out at once.
    if (await this.look(watch, false)) return { status: "already", note: request.gone ? "Those words are not on the page now, so there is nothing to wait for" : "It is already so. Nothing was started" };
    this.all.set(watch.id, watch);
    this.later(watch);
    return { status: "watching", watchId: watch.id, minutes: request.minutes ?? 60, note: "The user gets a notification when it happens. It runs while this editor stays open and the tab stays open. Do not wait for it" };
  }

  public list(): Array<Record<string, unknown>> {
    return [...this.all.values()].map(({ id, tabId, text, url, gone, state, started, ended, reason, errors, caught }) => ({ watchId: id, tabId, for: errors ? "anything that breaks" : `${text ?? url}${gone ? " to go" : ""}`, state, ...(errors ? { caught } : {}), startedMinutesAgo: Math.round((Date.now() - started) / 60_000), ...(ended ? { endedMinutesAgo: Math.round((Date.now() - ended) / 60_000) } : {}), ...(reason ? { reason } : {}) }));
  }

  public stop(id?: number): number {
    const running = [...this.all.values()].filter((watch) => watch.state === "watching" && (id === undefined || watch.id === id));
    for (const watch of running) this.end(watch, "stopped");
    return running.length;
  }

  private later(watch: Watch): void {
    watch.timer = setTimeout(() => { void this.round(watch); }, this.everyMs);
    // A watch must not keep the server alive after the editor has closed.
    watch.timer.unref?.();
  }

  private async round(watch: Watch): Promise<void> {
    const what = (watch.message ?? (watch.errors ? "the guard on your page" : `${watch.text ?? watch.url}${watch.gone ? " is gone" : ""}`)).slice(0, 200);
    try {
      if (watch.errors) {
        const seen = await this.peek({ tabId: watch.tabId, problems: true, since: watch.lastSeen ?? Date.now() });
        const fresh = Array.isArray(seen.problems) ? seen.problems as Array<{ at: number; what: string }> : [];
        if (watch.state !== "watching") return;
        if (fresh.length > 0) {
          watch.lastSeen = Math.max(...fresh.map(({ at }) => at));
          watch.caught = [...watch.caught, ...fresh.map(({ what: words }) => words)].slice(-20);
          // One page fault often throws many errors; one tap on the shoulder is enough.
          if (Date.now() - (watch.toldAt ?? 0) > 20_000) { watch.toldAt = Date.now(); await this.tell("Gods Hand: your page just broke", `${fresh[0]!.what.slice(0, 180)}${fresh.length > 1 ? ` (and ${fresh.length - 1} more)` : ""}`); }
        }
        if (Date.now() - watch.started >= (watch.minutes ?? 120) * 60_000) { this.end(watch, "stopped", "Time was up"); return; }
        this.later(watch);
        return;
      }
      const reload = watch.reloadMinutes !== undefined && Date.now() - watch.reloadedAt >= watch.reloadMinutes * 60_000;
      if (reload) watch.reloadedAt = Date.now();
      const happened = await this.look(watch, reload);
      if (watch.state !== "watching") return;
      if (happened) { this.end(watch, "happened"); await this.tell("Gods Hand: it happened", what); return; }
    } catch (error) {
      const { code = "", message } = error as Error & { code?: string };
      if (watch.state !== "watching") return;
      // Anything else, such as Chrome restarting, may pass.
      if (ENDS_IT.includes(code)) { this.end(watch, "gave up", message.slice(0, 160)); await this.tell("Gods Hand stopped watching", code === "TAB_CLOSED" ? `The tab was closed: ${what}` : what); return; }
    }
    if (Date.now() - watch.started >= (watch.minutes ?? 60) * 60_000) { this.end(watch, "gave up", "Time was up"); await this.tell("Gods Hand stopped watching", `It did not happen in ${watch.minutes ?? 60} minutes: ${what}`); return; }
    this.later(watch);
  }

  private async look({ tabId, text, url, gone }: Watch, reload: boolean): Promise<boolean> {
    const seen = await this.peek({ tabId, ...(text === undefined ? {} : { text }), ...(url === undefined ? {} : { url }), ...(reload ? { reload } : {}) });
    // A page that is just loading cannot say, which is not the same as the words being gone.
    if ((text !== undefined && typeof seen.shown !== "boolean") || (url !== undefined && typeof seen.there !== "boolean")) return false;
    return (text === undefined || seen.shown === !gone) && (url === undefined || seen.there === true);
  }

  private end(watch: Watch, state: Watch["state"], reason?: string): void {
    clearTimeout(watch.timer);
    Object.assign(watch, { state, ended: Date.now(), ...(reason ? { reason } : {}) });
    const over = [...this.all.values()].filter((other) => other.state !== "watching");
    for (const old of over.slice(0, -20)) this.all.delete(old.id);
  }
}
