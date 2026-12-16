import { redactUrl } from "../observation/redaction.js";

type Query = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

// Runs in the page because framework internals are invisible to extensions. It only
// reads, and is a constant: nothing from the page or the model is ever evaluated.
const COMPONENTS = `function () {
  const out = { components: [] };
  const add = (name, file) => { if (name && out.components.length < 8 && out.components.at(-1)?.name !== name) out.components.push(file ? { name, file } : { name }); };
  for (let el = this; el && !out.components.length; el = el.parentElement) {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
    if (key) {
      out.framework = "React";
      for (let f = el[key]; f; f = f.return) {
        const type = f.type && (typeof f.type === "function" ? f.type : f.type.render || f.type.type);
        const source = f._debugSource;
        if (type) add(type.displayName || type.name, source && source.fileName + ":" + source.lineNumber);
      }
    } else if (el.__vueParentComponent) {
      out.framework = "Vue";
      for (let c = el.__vueParentComponent; c; c = c.parent) add(c.type.name || c.type.__name, c.type.__file);
    } else if (el.__svelte_meta) {
      out.framework = "Svelte";
      const loc = el.__svelte_meta.loc;
      add(loc.file.split("/").pop(), loc.file + ":" + loc.line);
    }
  }
  return JSON.stringify(out);
}`;

interface Listener { type: string; scriptId: string; lineNumber: number; columnNumber: number }

/** Click handlers on the element and its ancestors, with the component that rendered it. */
export async function inspectCode(query: Query, point: { x: number; y: number }, scriptUrl: (id: string) => string | undefined, worksAlone: boolean): Promise<Record<string, unknown>> {
  await query("DOM.enable");
  await query("DOM.getDocument", { depth: 0 });
  const { backendNodeId } = await query("DOM.getNodeForLocation", { x: Math.round(point.x), y: Math.round(point.y) }) as { backendNodeId: number };
  const { object } = await query("DOM.resolveNode", { backendNodeId, objectGroup: "gods-hand" }) as { object: { objectId: string } };
  try {
    const { result } = await query("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: COMPONENTS, returnByValue: true }) as { result: { value?: string } };
    const handlers: string[] = [];
    let current: string | undefined = object.objectId;
    for (let depth = 0; current && depth < 40; depth += 1) {
      const { listeners } = await query("DOMDebugger.getEventListeners", { objectId: current }) as { listeners: Listener[] };
      for (const listener of listeners) {
        if (!/^(click|mousedown|mouseup|pointerdown|pointerup|submit|keydown|change|input|touchstart)$/.test(listener.type) || handlers.length >= 20) continue;
        const url = scriptUrl(listener.scriptId);
        handlers.push(`${listener.type} on ${depth === 0 ? "the element" : `ancestor ${depth}`}${url ? ` at ${redactUrl(url)}:${listener.lineNumber + 1}:${listener.columnNumber + 1}` : ""}`);
      }
      const parent = await query("Runtime.callFunctionOn", { objectId: current, functionDeclaration: "function () { return this.parentNode || this.host || (this.defaultView && this !== window ? this.defaultView : null); }", objectGroup: "gods-hand" }) as { result: { objectId?: string } };
      current = parent.result.objectId;
    }
    return { ...JSON.parse(result.value ?? "{}") as object, handlers, ...(!worksAlone && !handlers.some((handler) => /^(click|mouse|pointer|submit|touch)/.test(handler)) ? { noHandlers: "Nothing listens for clicks here. The handler was never attached, or the page's script crashed before attaching it" } : {}) };
  } finally {
    await query("Runtime.releaseObjectGroup", { objectGroup: "gods-hand" }).catch(() => undefined);
  }
}
