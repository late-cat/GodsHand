/** What the toolbar icon promises: whether an editor can use the tab at this moment. */
export type TabAccess = "ready" | "waiting" | "off";

export const ACCESS_COLOR: Record<TabAccess, string> = { ready: "#2f9e5f", waiting: "#d48a1f", off: "#cf4238" };
const TITLE: Record<TabAccess, string> = {
  ready: "Gods Hand is on: your editor can use this tab",
  waiting: "Gods Hand is on for this tab, but no editor is connected",
  off: "Gods Hand is off for this tab. Click to switch it on",
};
const SIZES = [16, 32, 48];
let logo: Promise<ImageBitmap> | undefined;
const drawn = new Map<TabAccess, Promise<Record<number, ImageData>>>();

async function draw(access: TabAccess): Promise<Record<number, ImageData>> {
  logo ??= fetch(chrome.runtime.getURL("icon128.png")).then((response) => response.blob()).then((blob) => createImageBitmap(blob));
  const image = await logo;
  const result: Record<number, ImageData> = {};
  for (const size of SIZES) {
    const context = new OffscreenCanvas(size, size).getContext("2d")!;
    const ring = Math.max(1.75, size * 0.085);
    const inset = ring + size * 0.05;
    context.save();
    context.beginPath();
    context.arc(size / 2, size / 2, size / 2 - ring, 0, Math.PI * 2);
    context.clip();
    if (access === "off") context.globalAlpha = 0.65;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, inset, inset, size - inset * 2, size - inset * 2);
    context.restore();
    context.beginPath();
    context.arc(size / 2, size / 2, (size - ring) / 2, 0, Math.PI * 2);
    context.lineWidth = ring;
    context.strokeStyle = ACCESS_COLOR[access];
    context.stroke();
    result[size] = context.getImageData(0, 0, size, size);
  }
  return result;
}

/** Without a tab this sets the default for tabs that have no state of their own. */
export async function showAccess(access: TabAccess, tabId?: number): Promise<void> {
  let images = drawn.get(access);
  if (!images) { images = draw(access); drawn.set(access, images); }
  const target = tabId === undefined ? {} : { tabId };
  // The tab may close while this runs; its icon no longer matters then.
  await Promise.allSettled([
    images.then((imageData) => chrome.action.setIcon({ ...target, imageData: imageData as unknown as Record<string, ImageData> })),
    chrome.action.setTitle({ ...target, title: TITLE[access] }),
    chrome.action.setBadgeText({ ...target, text: "" }),
  ]);
}
