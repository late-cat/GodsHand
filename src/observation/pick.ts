/** Lets the user point at something on the page instead of describing it. The click itself never reaches the page. */
export function letUserPick(limitMs: number): Promise<Element | undefined> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "closed" });
    const box = document.createElement("div");
    Object.assign(box.style, { position: "fixed", zIndex: "2147483647", pointerEvents: "none", border: "2px solid #7c5cff", background: "#7c5cff22", borderRadius: "4px", display: "none" });
    const note = document.createElement("div");
    note.textContent = "Click what you mean. Esc to cancel.";
    Object.assign(note.style, { position: "fixed", top: "14px", left: "50%", transform: "translateX(-50%)", zIndex: "2147483647", pointerEvents: "none", background: "#14121f", color: "#fff", font: "500 13px system-ui", padding: "8px 14px", borderRadius: "999px" });
    root.append(box, note);
    document.documentElement.append(host);
    const under = (event: MouseEvent): Element | undefined => { const [first] = event.composedPath(); return first instanceof Element ? first : undefined; };
    const move = (event: MouseEvent): void => {
      const { left, top, width, height } = under(event)?.getBoundingClientRect() ?? new DOMRect();
      Object.assign(box.style, { display: "block", left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
    };
    const swallow = (event: Event): void => { event.preventDefault(); event.stopImmediatePropagation(); };
    const quiet = ["pointerdown", "mousedown", "pointerup", "mouseup", "dblclick", "auxclick"];
    const finish = (element?: Element): void => {
      clearTimeout(timer);
      removeEventListener("mousemove", move, true); removeEventListener("click", click, true); removeEventListener("keydown", key, true);
      for (const type of quiet) removeEventListener(type, swallow, true);
      host.remove();
      resolve(element);
    };
    const click = (event: MouseEvent): void => { if (!event.isTrusted) return; swallow(event); finish(under(event)); };
    const key = (event: KeyboardEvent): void => { if (event.key !== "Escape") return; swallow(event); finish(); };
    const timer = setTimeout(() => finish(), limitMs);
    addEventListener("mousemove", move, true); addEventListener("click", click, true); addEventListener("keydown", key, true);
    for (const type of quiet) addEventListener(type, swallow, true);
  });
}
