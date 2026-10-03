import type { Point, Rect, VisualProbe } from "../phase5/types.js";

const TTL_MS = 90_000;
const MAX_TARGETS = 8_192;
const MAX_DEPTH = 96;
const MAX_RECTS = 32;
const MAX_ACTIONS = 1_024;
const EDGE_TOLERANCE = 1;
const SCROLL_TOLERANCE = 0.5;
const ATTRIBUTES = [
  "type", "role", "href", "xlink:href", "id", "name", "title", "alt", "src", "poster",
  "aria-label", "aria-labelledby", "aria-controls", "aria-owns",
  "aria-haspopup", "aria-expanded", "aria-pressed", "aria-checked", "aria-selected",
  "aria-disabled", "aria-hidden", "tabindex", "for", "form", "action", "formaction",
  "target", "formtarget", "method", "formmethod", "enctype", "formenctype", "download",
  "rel", "disabled", "inert", "hidden", "contenteditable", "open", "controls",
] as const;
// aria-describedby is deliberately excluded: hover tooltips commonly attach or
// replace it without changing the control's action identity.
const CONTROL_ROLES = new Set([
  "button", "link", "checkbox", "radio", "switch", "menuitem", "menuitemcheckbox",
  "menuitemradio", "option", "tab", "treeitem", "slider", "spinbutton", "textbox",
  "searchbox", "combobox", "listbox", "scrollbar", "gridcell",
]);
const CONTROL_TAGS = new Set(["button", "input", "select", "textarea", "summary", "label", "option"]);

type ErrorCode =
  | "VISUAL_TARGET_NOT_CAPTURED" | "VISUAL_TARGET_CHANGED" | "VISUAL_TARGET_MOVED"
  | "VISUAL_VIEWPORT_CHANGED" | "VISUAL_TARGET_CONTEXT_CHANGED" | "VISUAL_TARGET_UNAVAILABLE";
const MESSAGES: Record<ErrorCode, string> = {
  VISUAL_TARGET_NOT_CAPTURED: "The visual target has no eligible capture-time baseline. Capture again.",
  VISUAL_TARGET_CHANGED: "The visual target or action binding changed. Capture again.",
  VISUAL_TARGET_MOVED: "The visual target geometry changed. Capture again.",
  VISUAL_VIEWPORT_CHANGED: "The captured viewport or scrolling changed. Capture again.",
  VISUAL_TARGET_CONTEXT_CHANGED: "The visual target context changed. Capture again.",
  VISUAL_TARGET_UNAVAILABLE: "The visual target is unavailable. Capture again.",
};

export class VisualTargetError extends Error {
  public constructor(public readonly code: ErrorCode) {
    super(MESSAGES[code]);
    this.name = "VisualTargetError";
  }
}

interface Facts {
  element: Element;
  parent: Element | null;
  rects: Rect[];
  fingerprint: string;
  scrollX: number;
  scrollY: number;
  clips: boolean;
  unavailable: boolean;
}
interface Target {
  // Facts are shared by all targets with the same ancestors, never recomputed per target at capture.
  chain: readonly Facts[];
  witness: Point;
}
interface View {
  viewport: Rect;
  scrollX: number;
  scrollY: number;
  devicePixelRatio: number;
  visualScale: number;
}
interface LiveView extends View { offsetX: number; offsetY: number }
interface Snapshot {
  id: string;
  expires: number;
  document: Document;
  documentId: string;
  origin: string;
  href: string;
  baseURI: string;
  view: View;
  live: LiveView;
  masks: Rect[];
  targets: WeakMap<Element, Target>;
}
interface Binding {
  snapshotId: string;
  point: Point;
  target?: WeakRef<Element>;
  targetId?: string;
  failure?: ErrorCode;
}

function uuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parentOf(element: Element): Element | null {
  const slot = (element as HTMLElement).assignedSlot;
  if (slot) return slot;
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode();
  return root.nodeType === 11 && "host" in root ? (root as ShadowRoot).host : null;
}

function actionable(element: Element): boolean {
  const tag = element.localName.toLowerCase();
  if (CONTROL_TAGS.has(tag) || element.hasAttribute("tabindex")) return true;
  if ((tag === "a" || tag === "area") && (element.hasAttribute("href") || element.hasAttribute("xlink:href"))) return true;
  const role = element.getAttribute("role") ?? "";
  return role.length <= 512 && role.toLowerCase().split(/\s+/).some((token) => CONTROL_ROLES.has(token));
}

/** A nonsemantic surface keeps its exact hit identity; only semantic controls absorb descendant churn. */
function ownerOf(hit: Element, cache?: WeakMap<Element, Element | null>): Element {
  const path: Element[] = [];
  const seen = new Set<Element>();
  let current: Element | null = hit;
  let owner: Element | null = null;
  while (current) {
    if (seen.has(current) || path.length >= MAX_DEPTH) throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
    if (cache?.has(current)) { owner = cache.get(current) ?? null; break; }
    path.push(current);
    seen.add(current);
    if (actionable(current)) { owner = current; break; }
    current = parentOf(current);
  }
  if (cache) for (const element of path) cache.set(element, owner);
  return owner ?? hit;
}

function contains(rect: Rect, point: Point): boolean {
  return point.x >= rect.x && point.y >= rect.y && point.x < rect.x + rect.width && point.y < rect.y + rect.height;
}

function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

function near(a: number, b: number, tolerance: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tolerance;
}

function sameRects(a: readonly Rect[], b: readonly Rect[], tolerance = EDGE_TOLERANCE): boolean {
  return a.length === b.length && a.every((rect, index) => {
    const next = b[index];
    return next !== undefined && near(rect.x, next.x, tolerance) && near(rect.y, next.y, tolerance) &&
      near(rect.x + rect.width, next.x + next.width, tolerance) &&
      near(rect.y + rect.height, next.y + next.height, tolerance);
  });
}

function sameView(a: View, b: View): boolean {
  return sameRects([a.viewport], [b.viewport], 0.000001) &&
    near(a.scrollX, b.scrollX, SCROLL_TOLERANCE) && near(a.scrollY, b.scrollY, SCROLL_TOLERANCE) &&
    near(a.devicePixelRatio, b.devicePixelRatio, 0.000001) && near(a.visualScale, b.visualScale, 0.000001);
}

function liveView(doc: Document): LiveView {
  const win = doc.defaultView;
  if (!win) throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
  const visual = win.visualViewport;
  return {
    viewport: { x: 0, y: 0, width: win.innerWidth, height: win.innerHeight },
    scrollX: win.scrollX, scrollY: win.scrollY, devicePixelRatio: win.devicePixelRatio,
    visualScale: visual?.scale ?? 1, offsetX: visual?.offsetLeft ?? 0, offsetY: visual?.offsetTop ?? 0,
  };
}

function factsOf(element: Element): Facts {
  const fingerprint: Array<string | null> = [element.namespaceURI, element.localName];
  let characters = 0;
  for (const attribute of ATTRIBUTES) {
    const value = element.getAttribute(attribute);
    characters += value?.length ?? 0;
    // Do not truncate into a falsely equal fingerprint or retain unbounded page data.
    if ((value?.length ?? 0) > 512 || characters > 4_096) throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
    fingerprint.push(value);
  }
  const list = element.getClientRects();
  if (list.length > MAX_RECTS) throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
  const rects: Rect[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const rect = list[index];
    if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width < 0 || rect.height < 0) {
      throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
    }
    if (rect.width > 0 && rect.height > 0) rects.push({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
  }
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  if (!style) throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
  const trueAttribute = (name: string): boolean => element.getAttribute(name)?.toLowerCase() === "true";
  const unavailable = !element.isConnected || element.hasAttribute("disabled") || element.matches(":disabled") ||
    element.hasAttribute("inert") || (element as HTMLElement).inert === true || element.hasAttribute("hidden") ||
    trueAttribute("aria-disabled") || trueAttribute("aria-hidden") || style.display === "none" ||
    style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0" ||
    style.contentVisibility === "hidden";
  // Changes to the clipping policy are context changes. Ancestors may grow with
  // live content; their full size is not compared if the target remains in place.
  const clips = [style.overflowX, style.overflowY].some((value) => ["hidden", "clip", "auto", "scroll"].includes(value)) ||
    (style.clipPath !== "" && style.clipPath !== "none") || /\b(paint|strict|content)\b/.test(style.contain);
  return {
    element, parent: parentOf(element), rects, fingerprint: JSON.stringify(fingerprint),
    scrollX: element.scrollLeft, scrollY: element.scrollTop, clips, unavailable,
  };
}

/**
 * Page-local evidence, not a raster/handler identity proof. Every target needs a capture-time
 * hit witness; wholly hit-test-occluded controls are ineligible. Samples cannot establish
 * every pixel of partial occlusion or detect paint overlays that ignore hit testing.
 * Canvas/video frames, paint-only changes and listener replacement remain unobservable.
 * Text contents, input values and class/style attributes are never read; page facts stay local.
 */
export class VisualTargetRegistry {
  private snapshot: Snapshot | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  // A small lifetime ledger prevents reusing an action ID to retarget a later capture. Old
  // entries hold only opaque IDs, coordinates and weak references, never old geometry.
  private readonly bindings = new Map<string, Binding>();

  public constructor(private readonly hitAt: (point: Point) => Element) {}

  public capture(probe: VisualProbe, elements: readonly Element[]): string {
    const id = uuid();
    this.snapshot = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    try {
      const doc = document;
      const snapshot: Snapshot = {
        id, expires: Date.now() + TTL_MS, document: doc, documentId: probe.documentId,
        origin: doc.location.origin, href: doc.location.href, baseURI: doc.baseURI,
        view: {
          viewport: { ...probe.viewport }, scrollX: probe.scrollX, scrollY: probe.scrollY,
          devicePixelRatio: probe.devicePixelRatio, visualScale: probe.visualScale,
        },
        live: liveView(doc), masks: probe.masks.map((rect) => ({ ...rect })), targets: new WeakMap(),
      };
      this.snapshot = snapshot;
      this.timer = setTimeout(() => {
        if (this.snapshot?.id === id) this.snapshot = null;
        this.timer = null;
      }, TTL_MS);
      // Do not keep a non-browser host alive just to expire page-local evidence.
      if (typeof this.timer === "object") this.timer.unref?.();
      if (probe.truncated || probe.origin !== snapshot.origin || !sameView(snapshot.view, snapshot.live)) return id;

      const allowed = new WeakSet(elements);
      const facts = new WeakMap<Element, Facts | null>();
      const owners = new WeakMap<Element, Element | null>();
      const hits = new Map<string, Element | null>();
      const retained = new WeakSet<Element>();
      let retainedFacts = 0;
      let targetCount = 0;
      const inspect = (element: Element): Facts | null => {
        if (facts.has(element)) return facts.get(element) ?? null;
        let value: Facts | null = null;
        try {
          if (allowed.has(element) && element.ownerDocument === doc) value = factsOf(element);
        } catch { /* An ineligible target must not interrupt the privacy scan/screenshot. */ }
        facts.set(element, value);
        return value;
      };

      for (const element of elements) {
        if (targetCount >= MAX_TARGETS) break;
        try {
          // Descendants of a button/link bind to that owner, so they need no independent record.
          if (snapshot.targets.has(element) || ownerOf(element, owners) !== element) continue;
          const own = inspect(element);
          if (!own || !own.rects.some((rect) => intersect(rect, snapshot.view.viewport))) continue;
          const chain: Facts[] = [];
          const seen = new Set<Element>();
          let current: Facts | null = own;
          while (current) {
            if (chain.length >= MAX_DEPTH || seen.has(current.element) || current.unavailable ||
              !Number.isFinite(current.scrollX) || !Number.isFinite(current.scrollY)) break;
            seen.add(current.element);
            chain.push(current);
            if (current.parent === null) { current = null; break; }
            const parent = inspect(current.parent);
            if (!parent) break;
            current = parent;
          }
          if (current !== null || chain.length === 0) continue;
          const additions = chain.filter((item) => !retained.has(item.element));
          // Shared ancestor facts have a separate bounded allowance. Overflow only removes eligibility.
          if (retainedFacts + additions.length > MAX_TARGETS * 2) continue;
          const witness = this.witness(element, own.rects, snapshot, owners, hits);
          if (!witness) continue;
          snapshot.targets.set(element, { chain, witness });
          for (const item of additions) retained.add(item.element);
          retainedFacts += additions.length;
          targetCount += 1;
        } catch { /* Missing or exotic geometry is a local omission, not a capture failure. */ }
      }
    } catch {
      // Capture remains usable as an image even if no local target evidence could be retained.
      this.snapshot = null;
    }
    return id;
  }

  private witness(
    element: Element, rects: readonly Rect[], snapshot: Snapshot,
    owners: WeakMap<Element, Element | null>, hits: Map<string, Element | null>,
  ): Point | null {
    const visible = rects.map((rect) => intersect(rect, snapshot.view.viewport))
      .filter((rect): rect is Rect => rect !== null).slice(0, 4);
    const points = visible.map((rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }));
    const first = visible[0];
    if (first) {
      for (const x of [0.2, 0.8]) for (const y of [0.2, 0.8]) {
        points.push({ x: first.x + first.width * x, y: first.y + first.height * y });
      }
    }
    for (const point of points) {
      if (snapshot.masks.some((rect) => contains(rect, point))) continue;
      const key = `${point.x},${point.y}`;
      let hit = hits.get(key);
      if (hit === undefined) {
        try { hit = ownerOf(this.hitAt(point), owners); } catch { hit = null; }
        // This cache is capture-local; shared wrapper centers otherwise repeat expensive hit tests.
        if (hits.size < MAX_TARGETS * 4) hits.set(key, hit);
      }
      if (hit === element) return point;
    }
    return null;
  }

  public prepare(snapshotId: string, fresh: VisualProbe, point: Point, actionId: string): string {
    if (!actionId || actionId.length > 128 || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
    }
    let binding = this.bindings.get(actionId);
    if (!binding) {
      if (this.bindings.size >= MAX_ACTIONS) throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
      binding = { snapshotId, point: { x: point.x, y: point.y } };
      this.bindings.set(actionId, binding);
    }
    try {
      if (binding.failure) throw new VisualTargetError(binding.failure);
      if (binding.snapshotId !== snapshotId || binding.point.x !== point.x || binding.point.y !== point.y) {
        throw new VisualTargetError("VISUAL_TARGET_CHANGED");
      }
      const snapshot = this.snapshot;
      if (!snapshot || snapshot.id !== snapshotId || Date.now() >= snapshot.expires) {
        if (snapshot && Date.now() >= snapshot.expires) this.snapshot = null;
        throw new VisualTargetError("VISUAL_TARGET_NOT_CAPTURED");
      }
      this.checkContext(snapshot, fresh);
      if (!contains(snapshot.view.viewport, point) || !contains(fresh.viewport, point) ||
        snapshot.masks.some((rect) => contains(rect, point)) || fresh.masks.some((rect) => contains(rect, point))) {
        throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
      }
      const target = ownerOf(this.hitAt(point));
      if (binding.target && binding.target.deref() !== target) throw new VisualTargetError("VISUAL_TARGET_CHANGED");
      const original = snapshot.targets.get(target);
      if (!original) throw new VisualTargetError("VISUAL_TARGET_NOT_CAPTURED");
      this.checkTarget(snapshot, target, original, point);
      // Revalidate exposure as well as the requested point. No new witness or baseline is adopted.
      if (ownerOf(this.hitAt(original.witness)) !== target || ownerOf(this.hitAt(point)) !== target) {
        throw new VisualTargetError("VISUAL_TARGET_CHANGED");
      }
      this.checkContext(snapshot, fresh);
      if (!binding.targetId) {
        binding.target = new WeakRef(target);
        binding.targetId = uuid();
      }
      return binding.targetId;
    } catch (error) {
      const code = error instanceof VisualTargetError ? error.code : "VISUAL_TARGET_UNAVAILABLE";
      // Even a failed first preparation is terminal for this action ID; callers must explicitly recapture.
      binding.failure = code;
      throw new VisualTargetError(code);
    }
  }

  private checkContext(snapshot: Snapshot, fresh: VisualProbe): void {
    if (document !== snapshot.document || fresh.documentId !== snapshot.documentId ||
      fresh.origin !== snapshot.origin || document.location.origin !== snapshot.origin ||
      document.location.href !== snapshot.href || document.baseURI !== snapshot.baseURI) {
      throw new VisualTargetError("VISUAL_TARGET_CONTEXT_CHANGED");
    }
    if (fresh.truncated) throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
    const live = liveView(document);
    if (!sameView(snapshot.view, fresh) || !sameView(snapshot.live, live) ||
      !near(snapshot.live.offsetX, live.offsetX, SCROLL_TOLERANCE) ||
      !near(snapshot.live.offsetY, live.offsetY, SCROLL_TOLERANCE)) {
      throw new VisualTargetError("VISUAL_VIEWPORT_CHANGED");
    }
  }

  private checkTarget(snapshot: Snapshot, target: Element, original: Target, point: Point): void {
    const own = original.chain[0];
    if (!own || own.element !== target) throw new VisualTargetError("VISUAL_TARGET_CHANGED");
    if (!own.rects.some((rect) => contains(rect, point))) throw new VisualTargetError("VISUAL_TARGET_NOT_CAPTURED");
    for (const baseline of original.chain) {
      const element = baseline.element;
      if (!element.isConnected || element.ownerDocument !== snapshot.document) {
        throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
      }
      const current = factsOf(element);
      if (current.unavailable) throw new VisualTargetError("VISUAL_TARGET_UNAVAILABLE");
      if (current.parent !== baseline.parent || current.fingerprint !== baseline.fingerprint || current.clips !== baseline.clips) {
        throw new VisualTargetError("VISUAL_TARGET_CONTEXT_CHANGED");
      }
      if (!near(current.scrollX, baseline.scrollX, SCROLL_TOLERANCE) || !near(current.scrollY, baseline.scrollY, SCROLL_TOLERANCE)) {
        throw new VisualTargetError("VISUAL_VIEWPORT_CHANGED");
      }
      // A feed/scroller can grow below the viewport without moving this target.
      // Compare the target's own geometry; current hit tests already enforce its
      // effective clipping/occlusion instead of comparing every ancestor's size.
      if (element === target && !sameRects(current.rects, baseline.rects)) {
        throw new VisualTargetError("VISUAL_TARGET_MOVED");
      }
      if (element === target && !current.rects.some((rect) => contains(rect, point))) {
        throw new VisualTargetError("VISUAL_TARGET_MOVED");
      }
    }
  }

  public clear(): void {
    this.snapshot = null;
    this.bindings.clear();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
