/** Compares "0.10.2" with "0.9.0" by number. */
function newer(candidate: string, current: string): boolean {
  const [a, b] = [candidate, current].map((version) => version.split(".").map(Number)) as [number[], number[]];
  for (let part = 0; part < Math.max(a.length, b.length); part += 1) if ((a[part] ?? 0) !== (b[part] ?? 0)) return (a[part] ?? 0) > (b[part] ?? 0);
  return false;
}

/**
 * An extension loaded from a folder keeps running its old code after the files in it
 * change. This reads its own manifest from disk and restarts when that is newer.
 * From the store the two are always the same, and Chrome does the updating.
 */
export async function reloadIfUpdated(isIdle: () => boolean): Promise<void> {
  if (!isIdle()) return;
  const response = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
  const onDisk = await response.json() as { name?: string; version?: string };
  const running = chrome.runtime.getManifest();
  if (onDisk.name !== running.name || typeof onDisk.version !== "string" || !/^\d+(\.\d+){1,3}$/.test(onDisk.version)) return;
  if (newer(onDisk.version, running.version) && isIdle()) chrome.runtime.reload();
}
