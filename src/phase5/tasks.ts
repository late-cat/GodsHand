import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

const stepSchema = z.object({ action: z.enum(["left_click", "fill", "select", "key"]), target: z.string().min(1).max(256).optional(), within: z.string().min(1).max(200).optional(), text: z.string().max(20_000).optional(), secret: z.literal(true).optional() });
const taskSchema = z.object({ startUrl: z.string().regex(/^https?:\/\//i).max(2_048), steps: z.array(stepSchema).min(1).max(60), saved: z.string() });
export type TaskStep = z.infer<typeof stepSchema>;
export type Task = z.infer<typeof taskSchema>;

const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code, inputMayHaveBeenDispatched: false }); };
const same = (name: string): string => name.trim().toLowerCase().replace(/\s+/g, " ");

/** Tasks the user showed once. One readable file in their own folder, and nowhere else. */
export class Tasks {
  public constructor(private readonly file = join(homedir(), ".config", "gods-hand", "tasks.json")) {}

  public all(): Record<string, Task> {
    let stored: unknown;
    try { stored = JSON.parse(readFileSync(this.file, "utf8")); } catch { return {}; }
    if (typeof stored !== "object" || stored === null) return {};
    return Object.fromEntries(Object.entries(stored).flatMap(([name, value]) => { const task = taskSchema.safeParse(value); return task.success ? [[name, task.data]] : []; }));
  }

  public get(name: string): { name: string; task: Task } {
    const tasks = this.all();
    const found = Object.keys(tasks).find((known) => same(known) === same(name));
    if (found === undefined) return fail("TASK_NOT_FOUND", `No task is called "${name.slice(0, 60)}". Saved: ${Object.keys(tasks).join(", ").slice(0, 150) || "none yet"}`);
    return { name: found, task: tasks[found]! };
  }

  public save(name: string, startUrl: string, steps: unknown): Task {
    const task = taskSchema.safeParse({ startUrl, steps, saved: new Date().toISOString() });
    if (!task.success) return fail("NOTHING_LEARNED", "No steps were seen. Start again, and let the user do the task in that tab before saving");
    const tasks = Object.fromEntries(Object.entries(this.all()).filter(([known]) => same(known) !== same(name)));
    this.write({ ...tasks, [name.trim()]: task.data });
    return task.data;
  }

  public forget(name: string): string {
    const { name: found } = this.get(name);
    this.write(Object.fromEntries(Object.entries(this.all()).filter(([known]) => known !== found)));
    return found;
  }

  private write(tasks: Record<string, Task>): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const next = `${this.file}.new`;
    // What was typed while showing a task is in here, so only this user may read it.
    writeFileSync(next, `${JSON.stringify(tasks, null, 2)}\n`, { mode: 0o600 });
    chmodSync(next, 0o600);
    renameSync(next, this.file);
  }
}

export const describeStep = ({ action, target, within, text, secret }: TaskStep): string =>
  `${{ left_click: "Click", fill: "Fill", select: "Choose in", key: "Press" }[action]} ${target ? `"${target}"` : ""}${within ? ` near "${within}"` : ""}${secret ? " (the user types this)" : action === "key" ? text ?? "" : text === undefined ? "" : `: ${text.slice(0, 60)}`}`.trim();
