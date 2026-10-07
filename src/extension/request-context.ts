import { OperationDeadline, OperationDeadlineError } from "../deadline.js";
import { boundedTrace, elapsedMs, MAX_TRACE_SPANS, type TraceMetadata, type TraceSpan } from "../observability.js";

/** One absolute budget and pinned grant for a single MCP request. Jobs have
 * their own execution lifetime after a successful, durable submission. */
export class RequestContext {
  public readonly deadline: OperationDeadline;
  public readonly traceId: string;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly startedAt = performance.now();
  private readonly spans: TraceSpan[] = [];
  private traceTruncated = false;
  private target: { tabId: number; epoch: string } | undefined;
  private abortCode: "OPERATION_TIMEOUT" | "OPERATION_ABORTED" | undefined;

  public constructor(deadlineAt: number, traceId: string = crypto.randomUUID()) {
    this.deadline = new OperationDeadline(deadlineAt);
    this.traceId = traceId.slice(0, 128);
    const remaining = Math.max(0, deadlineAt - Date.now());
    this.timer = setTimeout(() => this.abort("OPERATION_TIMEOUT"), Math.min(remaining, 2_147_483_647));
  }

  public get signal(): AbortSignal { return this.controller.signal; }
  public get tabId(): number | undefined { return this.target?.tabId; }

  public pin(tabId: number, epoch: string): void {
    this.check("session.pin");
    if (this.target && (this.target.tabId !== tabId || this.target.epoch !== epoch)) {
      throw Object.assign(new Error("The pinned tab session changed"), { code: "SESSION_CHANGED", stage: "session.pin" });
    }
    this.target ??= { tabId, epoch };
  }

  public check(stage: string): void {
    this.deadline.throwIfExpired(stage);
    if (this.signal.aborted) throw new OperationDeadlineError(this.abortCode ?? "OPERATION_ABORTED", stage);
  }

  public async run<T>(stage: string, operation: (signal: AbortSignal) => Promise<T>, capMs?: number): Promise<T> {
    this.check(stage);
    const stageStartedAt = performance.now();
    let original: unknown;
    try {
      return await this.deadline.run(stage, (deadlineSignal) => {
        const controller = new AbortController();
        const abort = (): void => controller.abort();
        this.signal.addEventListener("abort", abort, { once: true });
        deadlineSignal.addEventListener("abort", abort, { once: true });
        if (this.signal.aborted || deadlineSignal.aborted) abort();
        return new Promise<T>((resolve, reject) => {
          const cancelled = (): void => reject(new OperationDeadlineError(this.signal.aborted ? this.abortCode ?? "OPERATION_ABORTED" : "OPERATION_TIMEOUT", stage));
          controller.signal.addEventListener("abort", cancelled, { once: true });
          const work = Promise.resolve().then(() => {
            this.check(stage);
            if (controller.signal.aborted) throw new OperationDeadlineError(this.signal.aborted ? this.abortCode ?? "OPERATION_ABORTED" : "OPERATION_TIMEOUT", stage);
            return operation(controller.signal);
          });
          work.then(resolve, (error: unknown) => { original = error; reject(error); }).finally(() => {
            controller.signal.removeEventListener("abort", cancelled);
            this.signal.removeEventListener("abort", abort);
            deadlineSignal.removeEventListener("abort", abort);
          }).catch(() => undefined);
          if (controller.signal.aborted) cancelled();
        });
      }, capMs);
    } catch (error) {
      // Preserve typed input disposition/cleanup without copying page payloads.
      if (original !== undefined && !(error instanceof OperationDeadlineError && error.code === "OPERATION_TIMEOUT")) throw original;
      throw error;
    } finally {
      if (this.spans.length >= MAX_TRACE_SPANS) this.traceTruncated = true;
      else this.spans.push({ stage, durationMs: elapsedMs(stageStartedAt) });
    }
  }

  public observability(): TraceMetadata {
    return boundedTrace({
      traceId: this.traceId,
      totalMs: elapsedMs(this.startedAt),
      spans: [...this.spans],
      ...(this.traceTruncated ? { truncated: true } : {}),
    });
  }

  public close(): void { clearTimeout(this.timer); }
  public abort(code: "OPERATION_TIMEOUT" | "OPERATION_ABORTED" = "OPERATION_ABORTED"): void {
    this.abortCode ??= code;
    this.controller.abort();
  }
}

export function requestStage(error: unknown): string | undefined {
  const value = error instanceof Error && "stage" in error ? error.stage : undefined;
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(value) ? value : undefined;
}
