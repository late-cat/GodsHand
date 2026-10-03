import { z } from "zod";
import { OperationDeadline } from "../deadline.js";

const KEY = "godsHandActionJournalV1";
const MAX_CLAIMS = 1_024;
const recordSchema = z.object({
  actionId: z.string().min(1).max(128), receiptId: z.string().min(1).max(128),
  tabId: z.number().int().positive(), documentId: z.string().min(1).max(128),
  epoch: z.string().min(1).max(128), hash: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(["running", "completed", "failed_before_input", "outcome_unknown"]),
  submittedAt: z.number().int().positive(), finishedAt: z.number().int().positive().optional(),
  inputMayHaveBeenDispatched: z.boolean(), taskSuccessVerified: z.boolean(),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).optional(),
  stage: z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/).optional(),
}).strict();
type ActionRecord = z.infer<typeof recordSchema>;
export interface ActionClaim { receiptId: string; duplicate: boolean; receipt: Record<string, unknown> }

function error(code: string): Error & { code: string; stage: string } {
  return Object.assign(new Error(code), { code, stage: "action.journal" });
}

/** Metadata-only at-most-once claims. This is NOT an approval/policy engine. */
export class ActionJournal {
  private readonly records = new Map<string, ActionRecord>();
  private ready: Promise<void> | undefined;
  private transitions: Promise<void> = Promise.resolve();
  private writes: Promise<void> = Promise.resolve();
  private failedStorage = false;

  public async claim(context: { tabId: number; documentId: string; epoch: string }, actionId: string, binding: unknown): Promise<ActionClaim> {
    await this.initialise();
    return this.serial(async () => {
      if (this.failedStorage) throw error("ACTION_STORE_UNAVAILABLE");
      const key = `${context.tabId}:${actionId}`;
      const bytes = new TextEncoder().encode(JSON.stringify({ context, binding }));
      const digest = await OperationDeadline.after(1_000).run("action.hash", () => crypto.subtle.digest("SHA-256", bytes));
      const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      const existing = this.records.get(key);
      if (existing) {
        if (existing.hash !== hash) throw error("ACTION_ID_CONFLICT");
        return { receiptId: existing.receiptId, duplicate: true, receipt: this.receipt(existing) };
      }
      if (this.records.size >= MAX_CLAIMS) throw error("ACTION_JOURNAL_FULL");
      const record: ActionRecord = {
        ...context, actionId, hash, receiptId: crypto.randomUUID(), status: "running",
        submittedAt: Date.now(), inputMayHaveBeenDispatched: false, taskSuccessVerified: false,
      };
      if (!recordSchema.safeParse(record).success) throw error("INVALID_ACTION_CLAIM");
      this.records.set(key, record);
      // Persist intent before any input; an uncertain write blocks new actions.
      try { await this.persist(); }
      catch (failure) {
        record.status = "failed_before_input";
        record.errorCode = "ACTION_STORE_UNAVAILABLE";
        record.finishedAt = Date.now();
        throw failure;
      }
      return { receiptId: record.receiptId, duplicate: false, receipt: this.receipt(record) };
    });
  }

  public async finish(receiptId: string, outcome: { inputMayHaveBeenDispatched: boolean; verified?: boolean; failure?: unknown }): Promise<void> {
    await this.initialise();
    const record = [...this.records.values()].find((candidate) => candidate.receiptId === receiptId);
    if (!record || record.status !== "running") return;
    record.inputMayHaveBeenDispatched = outcome.inputMayHaveBeenDispatched;
    record.taskSuccessVerified = outcome.failure === undefined && outcome.verified === true;
    record.status = outcome.failure === undefined ? "completed" : outcome.inputMayHaveBeenDispatched ? "outcome_unknown" : "failed_before_input";
    record.finishedAt = Date.now();
    if (outcome.failure instanceof Error) {
      const code = "code" in outcome.failure ? outcome.failure.code : undefined;
      const stage = "stage" in outcome.failure ? outcome.failure.stage : undefined;
      record.errorCode = typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "ACTION_FAILED";
      if (typeof stage === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(stage)) record.stage = stage;
    }
    try { await this.persist(); }
    catch (failure) {
      record.status = outcome.inputMayHaveBeenDispatched ? "outcome_unknown" : "failed_before_input";
      record.taskSuccessVerified = false;
      record.errorCode = "ACTION_STORE_UNAVAILABLE";
      throw failure;
    }
  }

  public async status(actionId: string, tabId?: number): Promise<Record<string, unknown>> {
    await this.initialise();
    const matching = [...this.records.values()].filter((record) => record.actionId === actionId && (tabId === undefined || record.tabId === tabId));
    if (matching.length > 1) throw error("AMBIGUOUS_ACTION_ID");
    if (!matching[0]) throw error("ACTION_NOT_FOUND");
    return this.receipt(matching[0]);
  }

  private receipt(record: ActionRecord): Record<string, unknown> {
    const { hash: _hash, ...metadata } = record;
    return { ...metadata, executionCompleted: record.status === "completed", limits: { maxClaims: MAX_CLAIMS }, durability: this.failedStorage ? "unavailable" : "chrome_storage_session" };
  }

  private initialise(): Promise<void> { return this.ready ??= this.restore(); }
  private async restore(): Promise<void> {
    const stored = await OperationDeadline.after(2_000).run("action.restore", () => chrome.storage.session.get({ [KEY]: [] }));
    const parsed = z.array(recordSchema).max(MAX_CLAIMS).safeParse(stored[KEY]);
    if (!parsed.success) throw error("ACTION_STORE_INVALID");
    let changed = false;
    for (const record of parsed.data) {
      const key = `${record.tabId}:${record.actionId}`;
      if (this.records.has(key)) throw error("ACTION_STORE_INVALID");
      if (record.status === "running") {
        record.status = "outcome_unknown";
        record.inputMayHaveBeenDispatched = true;
        record.taskSuccessVerified = false;
        record.errorCode = "WORKER_RESTART";
        record.stage = "action.restore";
        record.finishedAt = Date.now();
        changed = true;
      }
      this.records.set(key, record);
    }
    if (changed) await this.persist();
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.transitions.then(operation);
    this.transitions = result.then(() => undefined, () => undefined);
    return result;
  }

  private persist(): Promise<void> {
    const snapshot = [...this.records.values()].map((record) => ({ ...record }));
    const work = this.writes.then(async () => {
      if (this.failedStorage) throw error("ACTION_STORE_UNAVAILABLE");
      try {
        await OperationDeadline.after(2_000).run("action.persist", () => chrome.storage.session.set({ [KEY]: snapshot }));
      } catch {
        this.failedStorage = true;
        throw error("ACTION_STORE_UNAVAILABLE");
      }
    });
    this.writes = work.catch(() => undefined);
    return work;
  }
}
