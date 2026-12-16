/** One mutation at a time per tab, so a click cannot land in the middle of a melody or a drag. */
export class TabGate {
  private readonly busy = new Set<number>();
  public constructor(private readonly inputRunning: (tabId: number) => boolean) {}

  public isBusy(tabId: number): boolean { return this.busy.has(tabId); }

  /** Queued input is allowed to join a running sequence; everything else waits its turn. */
  public submitInput<T>(tabId: number, operation: () => Promise<T>): Promise<T> { return this.hold(tabId, operation); }

  public async exclusive<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
    if (this.inputRunning(tabId)) this.refuse();
    return this.hold(tabId, operation);
  }

  private async hold<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
    if (this.busy.has(tabId)) this.refuse();
    this.busy.add(tabId);
    try { return await operation(); }
    finally { this.busy.delete(tabId); }
  }

  private refuse(): never {
    throw Object.assign(new Error("Another action is still running on this tab. Wait for it to finish"), { code: "PAGE_BUSY", inputMayHaveBeenDispatched: false });
  }
}
