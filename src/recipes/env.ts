import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function fromFile(name: string): string | undefined {
  // Keep source and compiled layouts working, while also supporting callers
  // launched from the repository root. Values never enter diagnostics.
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const paths = [join(moduleDir, "../../.env"), join(process.cwd(), ".env")];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const line = readFileSync(path, "utf8").split(/\r?\n/).find((value) => {
      const trimmed = value.trimStart();
      const assignment = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      return assignment?.[1] === name;
    });
    if (!line) continue;
    const raw = line.slice(line.indexOf("=") + 1).trim();
    return raw.replace(/^("|')(.*)\1$/, "$2");
  }
  return undefined;
}

export function readServerEnv(name: string): string | undefined {
  const current = process.env[name];
  return current && current.length > 0 ? current : fromFile(name);
}
