/** A cursor the user can follow while the agent works. It is never in the agent's own screenshots, and no click lands on it. */
let host: HTMLElement | undefined;
let cursor: HTMLElement;
let caption: HTMLElement;
let ring: HTMLElement;
let fade: ReturnType<typeof setTimeout> | undefined;
let last = { x: innerWidth / 2, y: innerHeight / 2 };

function build(): void {
  host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  Object.assign(host.style, { position: "fixed", inset: "0", pointerEvents: "none", zIndex: "2147483647", contain: "strict", transition: "opacity .3s" });
  const root = host.attachShadow({ mode: "closed" });
  cursor = document.createElement("div");
  Object.assign(cursor.style, { position: "absolute", left: "0", top: "0", transform: `translate(${last.x}px, ${last.y}px)`, transition: "transform .22s cubic-bezier(.3,.7,.2,1)" });
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "26"); svg.setAttribute("height", "30"); svg.setAttribute("viewBox", "0 0 26 30");
  svg.style.filter = "drop-shadow(0 0 7px #7c5cff)"; svg.style.display = "block";
  const shape = document.createElementNS("http://www.w3.org/2000/svg", "path");
  shape.setAttribute("d", "M2 2 L2 23 L8 18 L12 27 L16 25 L12 16 L20 16 Z"); shape.setAttribute("fill", "#7c5cff"); shape.setAttribute("stroke", "#fff"); shape.setAttribute("stroke-width", "2"); shape.setAttribute("stroke-linejoin", "round");
  svg.append(shape);
  ring = document.createElement("div");
  Object.assign(ring.style, { position: "absolute", left: "-16px", top: "-16px", width: "36px", height: "36px", borderRadius: "50%", border: "3px solid #7c5cff", opacity: "0" });
  caption = document.createElement("div");
  Object.assign(caption.style, { position: "absolute", top: "28px", left: "16px", maxWidth: "260px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", background: "#14121f", color: "#fff", font: "500 12px system-ui", padding: "4px 9px", borderRadius: "8px" });
  cursor.append(svg, ring, caption);
  root.append(cursor);
}

export function showGhost(x: number, y: number, words: string, click: boolean): void {
  if (!host) build();
  if (!host!.isConnected) document.documentElement.append(host!);
  clearTimeout(fade);
  last = { x, y };
  Object.assign(host!.style, { opacity: "1", visibility: "visible" });
  cursor.style.transform = `translate(${x - 2}px, ${y - 2}px)`;
  caption.textContent = words;
  caption.style.display = words ? "block" : "none";
  // Near the right or bottom edge the words go to the other side.
  Object.assign(caption.style, x > innerWidth - 280 ? { left: "auto", right: "8px" } : { left: "16px", right: "auto" }, y > innerHeight - 70 ? { top: "-26px" } : { top: "28px" });
  if (click) ring.animate([{ opacity: 1, transform: "scale(.3)" }, { opacity: 0, transform: "scale(1.5)" }], { duration: 480, delay: 200 });
  fade = setTimeout(() => { if (host) host.style.opacity = "0"; fade = setTimeout(() => host?.remove(), 400); }, 4_000);
}

/** For a screenshot: the agent should see the page, not its own cursor. */
export function hideGhost(hidden: boolean): void {
  if (host) host.style.visibility = hidden ? "hidden" : "visible";
}
