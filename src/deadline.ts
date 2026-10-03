const MAX_TIMER_DELAY_MS = 2_147_483_647;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const SAFE_STAGE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

function safeStage(stage: string | undefined): string {
  return typeof stage === "string" && SAFE_STAGE.test(stage) ? stage : "operation";
}

/** Deadline errors contain bounded metadata, never an operation's private data. */
export class OperationDeadlineError extends Error {
  public readonly code: string;
  public readonly stage: string;

  public constructor(code: string, stage?: string) {
    const safeCode = typeof code === "string" && SAFE_CODE.test(code) ? code : "OPERATION_FAILED";
    const message = safeCode === "OPERATION_TIMEOUT"
      ? "Operation exceeded its deadline"
      : safeCode === "INVALID_DEADLINE"
        ? "Operation deadline must be a positive safe-integer timestamp"
        : safeCode === "INVALID_TIMEOUT"
          ? "Operation timeout must be a positive safe integer"
          : "Operation failed";
    super(message);
    this.name = "OperationDeadlineError";
    this.code = safeCode;
    this.stage = safeStage(stage);
  }
}

function validateTimeout(timeoutMs: number, stage: string): number {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new OperationDeadlineError("INVALID_TIMEOUT", stage);
  }
  return timeoutMs;
}

function operationError(error: unknown, stage: string): OperationDeadlineError {
  if (error instanceof OperationDeadlineError) return error;
  let code = "OPERATION_FAILED";
  let failureStage = stage;
  try {
    if (error instanceof Error) {
      // Preserve bounded domain codes (including older code-only Error messages),
      // but do not copy arbitrary browser/website error text into diagnostics.
      const failureCode = "code" in error ? error.code : undefined;
      const errorStage = "stage" in error ? error.stage : undefined;
      if (typeof failureCode === "string" && SAFE_CODE.test(failureCode)) {
        code = failureCode;
      } else if (typeof error.message === "string" && SAFE_CODE.test(error.message)) {
        code = error.message;
      }
      if (typeof errorStage === "string" && SAFE_STAGE.test(errorStage)) {
        failureStage = errorStage;
      }
    }
  } catch {
    // An unusual error object may expose throwing accessors. It must not turn
    // the rejection handler itself into an unhandled rejected promise.
  }
  return new OperationDeadlineError(code, failureStage);
}

/** A shared absolute budget for browser and broker stages. No Node APIs needed. */
export class OperationDeadline {
  public readonly deadlineAt: number;

  public constructor(deadlineAt: number) {
    if (!Number.isSafeInteger(deadlineAt) || deadlineAt <= 0) {
      throw new OperationDeadlineError("INVALID_DEADLINE", "operation");
    }
    this.deadlineAt = deadlineAt;
  }

  public static after(timeoutMs: number): OperationDeadline {
    validateTimeout(timeoutMs, "operation");
    return new OperationDeadline(Date.now() + timeoutMs);
  }

  public remainingMs(stage?: string, capMs?: number): number {
    const currentStage = safeStage(stage);
    const remaining = this.deadlineAt - Date.now();
    if (remaining <= 0) throw new OperationDeadlineError("OPERATION_TIMEOUT", currentStage);
    return capMs === undefined ? remaining : Math.min(remaining, validateTimeout(capMs, currentStage));
  }

  public throwIfExpired(stage?: string): void {
    this.remainingMs(stage);
  }

  public async run<T>(
    stage: string,
    operation: (signal: AbortSignal) => Promise<T>,
    capMs?: number,
  ): Promise<T> {
    const currentStage = safeStage(stage);
    const budgetMs = this.remainingMs(currentStage, capMs);
    const stageDeadlineAt = Math.min(this.deadlineAt, Date.now() + budgetMs);
    const controller = new AbortController();

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearTimer = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      };
      const expire = (): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        const error = new OperationDeadlineError("OPERATION_TIMEOUT", currentStage);
        // Claim timeout before abort listeners can reject the same operation.
        reject(error);
        controller.abort(error);
      };
      const armTimer = (): void => {
        const remaining = stageDeadlineAt - Date.now();
        if (remaining <= 0) {
          expire();
          return;
        }
        // Browsers and Node clamp/overflow longer delays, so re-arm in chunks.
        timer = setTimeout(armTimer, Math.min(remaining, MAX_TIMER_DELAY_MS));
      };
      const fail = (error: unknown): void => {
        if (settled) return;
        if (Date.now() >= stageDeadlineAt) {
          expire();
          return;
        }
        settled = true;
        clearTimer();
        reject(operationError(error, currentStage));
      };

      armTimer();
      if (settled) return;
      try {
        // Attach both handlers immediately. A callback that ignores abort and
        // settles later is still consumed, including its late rejection.
        Promise.resolve(operation(controller.signal)).then((value) => {
          if (settled) return;
          if (Date.now() >= stageDeadlineAt) {
            expire();
            return;
          }
          settled = true;
          clearTimer();
          resolve(value);
        }, fail);
      } catch (error) {
        fail(error);
      }
    });
  }
}
