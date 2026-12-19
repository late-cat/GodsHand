/** Why a page is slow, from what the browser measured while it loaded. Nothing is loaded again. */
const kb = (bytes: number): string => (bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`);
const short = (url: string): string => { try { const { pathname, host } = new URL(url, location.href); return `${host === location.host ? "" : host}${pathname}`.slice(-70); } catch { return url.slice(-70); } };

/** Entries the browser kept from before anyone asked, such as when the largest part of the page appeared. */
function kept<T extends PerformanceEntry>(type: string): Promise<T[]> {
  return new Promise((resolve) => {
    const entries: T[] = [];
    try {
      const observer = new PerformanceObserver((list) => { entries.push(...list.getEntries() as T[]); });
      observer.observe({ type, buffered: true });
      setTimeout(() => { entries.push(...observer.takeRecords() as T[]); observer.disconnect(); resolve(entries); }, 80);
    } catch { resolve(entries); }
  });
}

/** Files as a development server hands them out: one by one, unshrunk. The built site sends something else. */
const DEV_SERVER = /\/node_modules\/|\/@vite\/|\/@fs\/|\/@id\/|\/@react-refresh|[?&]t=\d{10,}|\.hot-update\.|\/_next\/static\/development\/|\/__webpack|\/webpack-dev-server/;

export async function speedLook(): Promise<{ timings: Record<string, number>; findings: string[]; development?: string }> {
  const findings: string[] = [];
  const [page] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  const every = performance.getEntriesByType("resource") as Array<PerformanceResourceTiming & { renderBlockingStatus?: string }>;
  const development = every.some((entry) => DEV_SERVER.test(entry.name));
  // Judging a development server by size and number of files would blame it for doing its job.
  const resources = development ? every.filter((entry) => !DEV_SERVER.test(entry.name) && !/\.(tsx?|jsx|vue|svelte|css)(\?|$)/.test(entry.name)) : every;
  const [paints, shifts] = await Promise.all([kept<PerformanceEntry & { element?: Element; url?: string }>("largest-contentful-paint"), kept<PerformanceEntry & { value: number; hadRecentInput: boolean }>("layout-shift")]);
  const largest = paints.at(-1);
  const shift = shifts.filter((entry) => !entry.hadRecentInput).reduce((sum, entry) => sum + entry.value, 0);
  const timings = {
    ...(page ? { firstByteMs: Math.round(page.responseStart), contentReadyMs: Math.round(page.domContentLoadedEventEnd), loadedMs: Math.round(page.loadEventEnd) } : {}),
    ...(largest ? { mainContentMs: Math.round(largest.startTime) } : {}),
    layoutShift: Math.round(shift * 100) / 100, requests: every.length, transferred: every.reduce((sum, entry) => sum + entry.transferSize, 0) + (page?.transferSize ?? 0),
  };

  if (page && page.responseStart > 800) findings.push(`The server took ${Math.round(page.responseStart)}ms to start answering for the page itself. That part is slow on the server, before the browser has anything to do`);
  if (largest && largest.startTime > 2_500) {
    const what = largest.element ? `${largest.element.tagName.toLowerCase()}${largest.element.id ? `#${largest.element.id}` : ""}${largest.url ? ` (${short(largest.url)})` : ""}` : "the main content";
    findings.push(`The main content appeared after ${(largest.startTime / 1000).toFixed(1)}s (it is ${what}). Under 2.5s feels fast`);
  }
  const blocking = resources.filter((entry) => entry.renderBlockingStatus === "blocking" && entry.initiatorType === "script").sort((a, b) => b.duration - a.duration);
  if (blocking.length > 0 && blocking[0]!.duration > 150) findings.push(`${blocking.length} ${blocking.length === 1 ? "script holds" : "scripts hold"} back the first paint until loaded: ${blocking.slice(0, 3).map((entry) => `${short(entry.name)} (${Math.round(entry.duration)}ms)`).join(", ")}. Add defer or async, or move them to the end of the page`);
  const slow = resources.filter((entry) => entry.duration > 1_000 && !blocking.includes(entry)).sort((a, b) => b.duration - a.duration);
  if (slow.length > 0) findings.push(`${slow.length} ${slow.length === 1 ? "request took" : "requests took"} over a second: ${slow.slice(0, 3).map((entry) => `${short(entry.name)} ${Math.round(entry.duration)}ms${entry.responseStart - entry.requestStart > entry.duration * 0.7 ? " (waiting for the server)" : ""}`).join(", ")}`);
  const big = resources.filter((entry) => Math.max(entry.transferSize, entry.encodedBodySize) > 400 * 1024).sort((a, b) => b.encodedBodySize - a.encodedBodySize);
  if (big.length > 0) findings.push(`${big.length} large ${big.length === 1 ? "file" : "files"}: ${big.slice(0, 3).map((entry) => `${short(entry.name)} ${kb(Math.max(entry.transferSize, entry.encodedBodySize))}`).join(", ")}. Split, shrink or load them only when needed`);
  const plain = resources.filter((entry) => ["script", "link", "css", "fetch", "xmlhttprequest"].includes(entry.initiatorType) && entry.encodedBodySize > 30 * 1024 && entry.decodedBodySize > 0 && entry.decodedBodySize / entry.encodedBodySize < 1.05 && /\.(js|css|json|svg|html)(\?|$)/i.test(entry.name));
  if (plain.length > 0) findings.push(`${plain.length} text ${plain.length === 1 ? "file is" : "files are"} sent without compression: ${plain.slice(0, 3).map((entry) => `${short(entry.name)} ${kb(entry.encodedBodySize)}`).join(", ")}. Switching on gzip or brotli on the server makes them several times smaller`);
  const oversized = [...document.images].filter((image) => image.complete && image.naturalWidth > 0 && image.clientWidth > 0 && image.naturalWidth > image.clientWidth * devicePixelRatio * 2.5 && image.naturalWidth * image.naturalHeight > 1_000_000);
  if (oversized.length > 0) findings.push(`${oversized.length} ${oversized.length === 1 ? "image is" : "images are"} far larger than shown: ${oversized.slice(0, 3).map((image) => `${short(image.currentSrc || image.src)} is ${image.naturalWidth}×${image.naturalHeight}, shown at ${image.clientWidth}×${image.clientHeight}`).join(", ")}. Serve them at the size they are shown`);
  const below = [...document.images].filter((image) => image.loading !== "lazy" && image.getBoundingClientRect().top > innerHeight * 2);
  if (below.length > 4) findings.push(`${below.length} images far below the screen are loaded at once. Add loading="lazy" to them`);
  if (shift > 0.1) findings.push(`The page jumps while it loads (layout shift ${timings.layoutShift}; under 0.1 is steady). Give images and banners their size up front, so later content does not push things down`);
  if (!development && resources.length > 120) findings.push(`The page makes ${resources.length} requests. Bundling files and dropping unused ones would help`);
  const elements = document.getElementsByTagName("*").length;
  if (elements > 4_000) findings.push(`The page has ${elements} elements, which makes every change to it slower. Long lists are better shown a part at a time`);
  return { timings, findings, ...(development ? { development: "This page comes from a development server, which sends files one by one and unshrunk. Sizes, the number of requests and compression were left out: measure the built site for those" } : {}) };
}
