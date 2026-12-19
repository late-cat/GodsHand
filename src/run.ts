import { spawn } from "node:child_process";
import { OutputKeeper } from "./server-output.js";

/**
 * `godshand run npm run dev`: runs the user's own command exactly as typed, shows its output as
 * usual, and keeps a copy for the agent, so a failed request can be traced to what the server said.
 */
export async function runCommand(words: string[]): Promise<number> {
  if (words.length === 0) {
    console.error("Usage: npx godshand run <your usual command>\nFor example: npx godshand run npm run dev\n\nYour server runs as always. Gods Hand also remembers what it prints, so your agent can see why a request failed. Nothing leaves this computer.");
    return 2;
  }
  const command = words.join(" ");
  const keeper = new OutputKeeper(command);
  // One word is a command line of its own, as in: godshand run "npm run dev". Several are a command and its arguments.
  const child = words.length === 1
    ? spawn(command, { shell: true, stdio: ["inherit", "pipe", "pipe"], env: colours() })
    : spawn(words[0]!, words.slice(1), { shell: process.platform === "win32", stdio: ["inherit", "pipe", "pipe"], env: colours() });
  child.stdout.on("data", (data: Buffer) => { process.stdout.write(data); keeper.add(data.toString("utf8")); });
  child.stderr.on("data", (data: Buffer) => { process.stderr.write(data); keeper.add(data.toString("utf8")); });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => { child.kill(signal); });
  return new Promise((resolve) => {
    child.once("error", (error) => { console.error(`Gods Hand could not start "${words[0]}": ${error.message}`); keeper.close(); resolve(127); });
    child.once("close", (code, signal) => { keeper.close(); resolve(code ?? (signal ? 1 : 0)); });
  });
}

/** Tools drop their colours when their output is not a terminal; the user still looks at one. */
function colours(): NodeJS.ProcessEnv {
  return process.stdout.isTTY && process.env.NO_COLOR === undefined ? { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "1" } : process.env;
}
