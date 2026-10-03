import { isSensitiveElement } from "../observation/redaction.js";
import type { Point, Rect, VisualProbe, VisualPointPreparation } from "../phase5/types.js";
import { VisualTargetRegistry, VisualTargetError } from "./targets.js";

const MAX_HIT_DEPTH = 96;
const MAX_MASKS = 2_048;
const MAX_SURFACES = 80;
const MASK_PADDING = 6;
const FRAME_TAGS = new Set(["iframe", "frame", "object", "embed", "fencedframe"]);
const FIELD_TAGS = new Set(["input", "textarea", "select"]);
const SURFACE_TAGS = new Set(["canvas", "svg", "video"]);

class VisualProbeError extends Error {
  public constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "VisualProbeError";
  }
}

interface ViewState {
  viewport: Rect;
  scrollX: number;
  scrollY: number;
  devicePixelRatio: number;
  visualScale: number;
  origin: string;
}

function documentUuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function assertTopFrame(): void {
  if (window.top !== window) {
    throw new VisualProbeError("VISUAL_TOP_FRAME_REQUIRED", "Visual probing requires the top frame.");
  }
}

function viewState(): ViewState {
  assertTopFrame();
  const visual = window.visualViewport;
  const visualScale = visual?.scale ?? 1;
  const viewport = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  if (
    !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) ||
    viewport.width <= 0 || viewport.height <= 0 ||
    !Number.isFinite(window.scrollX) || !Number.isFinite(window.scrollY) ||
    !Number.isFinite(window.devicePixelRatio) || window.devicePixelRatio <= 0 ||
    !Number.isFinite(visualScale) || Math.abs(visualScale - 1) > 0.000001 ||
    (visual !== null && visual !== undefined && (
      !Number.isFinite(visual.offsetLeft) || !Number.isFinite(visual.offsetTop) ||
      Math.abs(visual.offsetLeft) > 0.000001 || Math.abs(visual.offsetTop) > 0.000001
    ))
  ) {
    // The wire contract has no visual-viewport offset; never issue a probe
    // whose screenshot could not be mapped to layout-viewport CSS coordinates.
    throw new VisualProbeError("VISUAL_UNSUPPORTED_VIEWPORT", "The visual viewport is unsupported.");
  }
  return {
    viewport,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    devicePixelRatio: window.devicePixelRatio,
    visualScale,
    origin: location.origin,
  };
}

function inspectShadow(element: Element): { root: ShadowRoot | null; opaque: boolean } {
  if (element.shadowRoot) return { root: element.shadowRoot, opaque: false };
  if (element.namespaceURI !== "http://www.w3.org/1999/xhtml") return { root: null, opaque: false };
  const dom = (globalThis as unknown as {
    chrome?: { dom?: { openOrClosedShadowRoot?: (host: Element) => ShadowRoot | null } };
  }).chrome?.dom;
  try {
    if (typeof dom?.openOrClosedShadowRoot === "function") {
      return { root: dom.openOrClosedShadowRoot(element) ?? null, opaque: false };
    }
  } catch {
    // Optional Chrome inspection can reject ordinary HTML/SVG elements.
  }
  // Hyphenated markup alone does not establish a custom-element implementation.
  const name = element.getAttribute("is") || element.localName;
  const registered = Boolean(window.customElements?.get(name)) ||
    (element.localName.includes("-") && element.matches(":defined"));
  return { root: null, opaque: registered };
}

function privateElement(element: Element): boolean {
  return FIELD_TAGS.has(element.localName.toLowerCase()) ||
    FRAME_TAGS.has(element.localName.toLowerCase()) ||
    element.hasAttribute("contenteditable") ||
    (element as HTMLElement).isContentEditable === true ||
    element.hasAttribute("data-private") || element.hasAttribute("data-sensitive") ||
    isSensitiveElement(element);
}

function boundedRect(rect: Rect, viewport: Rect, padding = 0): Rect | null {
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width < 0 || rect.height < 0) {
    throw new VisualProbeError("VISUAL_INVALID_GEOMETRY", "Page geometry is unavailable.");
  }
  if (rect.width === 0 || rect.height === 0) return null;
  const left = Math.max(0, rect.x - padding);
  const top = Math.max(0, rect.y - padding);
  const right = Math.min(viewport.width, rect.x + rect.width + padding);
  const bottom = Math.min(viewport.height, rect.y + rect.height + padding);
  return right > left && bottom > top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null;
}

function containsPoint(rect: Rect, point: Point): boolean {
  return point.x >= rect.x && point.y >= rect.y &&
    point.x <= rect.x + rect.width && point.y <= rect.y + rect.height;
}

function unionRect(left: Rect, right: Rect): Rect {
  const x = Math.min(left.x, right.x);
  const y = Math.min(left.y, right.y);
  return {
    x, y,
    width: Math.max(left.x + left.width, right.x + right.width) - x,
    height: Math.max(left.y + left.height, right.y + right.height) - y,
  };
}

function sameView(left: ViewState, right: ViewState): boolean {
  return left.origin === right.origin &&
    left.viewport.x === right.viewport.x && left.viewport.y === right.viewport.y &&
    left.viewport.width === right.viewport.width && left.viewport.height === right.viewport.height &&
    left.scrollX === right.scrollX && left.scrollY === right.scrollY &&
    left.devicePixelRatio === right.devicePixelRatio && left.visualScale === right.visualScale;
}

/** Non-mutating, top-frame geometry only. No page text or field values are read. */
export class VisualPageProbe {
  private readonly documentId: string;
  private readonly observer: MutationObserver;
  private readonly roots = new Set<ShadowRoot>();
  private readonly refs = new WeakMap<Element, string>();
  private readonly targets = new VisualTargetRegistry((point) => this.hitAt(point));
  private nextRef = 1;
  private revision = 0;
  private lastUrl: string;
  private lastGeometry: string | null = null;
  private lastView: ViewState | null = null;
  private readonly markChanged = (): void => {
    if (this.revision >= Number.MAX_SAFE_INTEGER) {
      this.exhausted = true;
      return;
    }
    this.revision += 1;
  };
  private exhausted = false;
  private hiddenDocument = false;

  public constructor() {
    try {
      assertTopFrame();
      this.documentId = documentUuid();
      this.lastUrl = location.href;
      this.observer = new MutationObserver((records) => {
        if (records.length > 0) this.markChanged();
      });
      this.observe(document);
      window.addEventListener("scroll", this.markChanged, { capture: true, passive: true });
      window.addEventListener("resize", this.markChanged, { passive: true });
      window.addEventListener("popstate", this.markChanged);
      window.addEventListener("hashchange", this.markChanged);
      window.addEventListener("pageshow", this.markChanged);
      window.addEventListener("pagehide", () => {
        this.hiddenDocument = true;
        this.targets.clear();
        this.markChanged();
      });
      window.addEventListener("pageshow", () => { this.hiddenDocument = false; });
      window.visualViewport?.addEventListener("scroll", this.markChanged, { passive: true });
      window.visualViewport?.addEventListener("resize", this.markChanged, { passive: true });
      const navigation = (window as unknown as { navigation?: EventTarget }).navigation;
      navigation?.addEventListener("currententrychange", this.markChanged);
      document.addEventListener("input", this.markChanged, true);
      document.addEventListener("change", this.markChanged, true);
      document.addEventListener("pointerdown", this.markChanged, true);
      document.addEventListener("keydown", this.markChanged, true);
      document.addEventListener("wheel", this.markChanged, { capture: true, passive: true });
      document.addEventListener("load", this.markChanged, true);
      document.addEventListener("focusin", this.markChanged, true);
      document.addEventListener("focusout", this.markChanged, true);
      document.fonts?.addEventListener("loadingdone", this.markChanged);
    } catch (error) {
      if (error instanceof VisualProbeError) throw error;
      throw new VisualProbeError("VISUAL_PROBE_UNAVAILABLE", "Visual probing is unavailable.");
    }
  }

  private observe(root: Document | ShadowRoot): void {
    this.observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  }

  private drain(): boolean {
    const changed = this.observer.takeRecords().length > 0;
    if (changed) this.markChanged();
    // History pushState/replaceState do not emit popstate. Compare privately on
    // every read as well as listening to native navigation events; never patch history.
    if (location.href !== this.lastUrl) {
      this.lastUrl = location.href;
      this.targets.clear();
      this.markChanged();
    }
    if (this.exhausted) throw new VisualProbeError("VISUAL_PROBE_EXHAUSTED", "Visual probing must be restarted.");
    return changed;
  }

  private rootEvents(root: ShadowRoot, add: boolean): void {
    for (const event of ["scroll", "slotchange", "input", "change", "load"]) {
      if (add) root.addEventListener(event, this.markChanged, { capture: true, passive: true });
      else root.removeEventListener(event, this.markChanged, true);
    }
  }

  private pruneRoots(): void {
    let removed = false;
    for (const root of this.roots) {
      if (!root.host.isConnected || root.host.ownerDocument !== document) {
        this.roots.delete(root);
        this.rootEvents(root, false);
        removed = true;
      }
    }
    if (removed) {
      this.drain();
      this.observer.disconnect();
      this.observe(document);
      for (const root of this.roots) this.observe(root);
    }
  }

  private ref(element: Element): string {
    let ref = this.refs.get(element);
    if (ref === undefined) {
      ref = `v${(this.nextRef++).toString(36)}`;
      this.refs.set(element, ref);
    }
    return ref;
  }

  public read(options: { captureTargets?: boolean } = {}): VisualProbe {
    try {
      if (this.hiddenDocument) throw new VisualProbeError("VISUAL_STALE_DOCUMENT", "The captured document is no longer active.");
      this.drain();
      this.pruneRoots();
      if (!document.documentElement) {
        throw new VisualProbeError("VISUAL_PROBE_UNAVAILABLE", "The document is unavailable.");
      }
      const state = viewState();
      if (this.lastView !== null && !sameView(this.lastView, state)) this.markChanged();
      const editingDocument = document.designMode.toLowerCase() === "on";
      const masks: Rect[] = editingDocument ? [{ ...state.viewport }] : [];
      const surfaces: VisualProbe["surfaces"] = [];
      // Keep candidate references only for the pre-capture pass. Ordinary privacy
      // probes and click guards must never replace the original target baseline.
      const candidates = options.captureTargets ? new Set<Element>() : null;
      const pending: Array<{ root: Document | ShadowRoot | Element; masked: boolean }> =
        editingDocument ? [] : [{ root: document, masked: false }];
      const visited = new Set<Node>();
      const privateVisited = new Set<Node>();
      const maskedElements = new WeakSet<Element>();
      const range = document.createRange();

      const addMask = (rect: Rect): void => {
        const clipped = boundedRect(rect, state.viewport, MASK_PADDING);
        if (clipped === null || masks.some((mask) =>
          clipped.x >= mask.x && clipped.y >= mask.y &&
          clipped.x + clipped.width <= mask.x + mask.width &&
          clipped.y + clipped.height <= mask.y + mask.height
        )) return;
        if (masks.length >= MAX_MASKS) {
          // Keep every covered pixel; a crowded page may receive a broader mask.
          masks.splice(0, masks.length, masks.reduce(unionRect, clipped));
          return;
        }
        masks.push(clipped);
      };
      const maskContents = (node: Node): void => {
        range.selectNodeContents(node);
        addMask(range.getBoundingClientRect());
      };

      try {
        while (pending.length > 0) {
          const entry = pending.pop();
          if (!entry) break;
          const { root, masked: privateRoot } = entry;
          // A light subtree can be revisited once when a private slot assigns it.
          if ((privateRoot ? privateVisited : visited).has(root)) continue;
          visited.add(root);
          if (privateRoot) {
            privateVisited.add(root);
            if (root instanceof Element) addMask(root.getBoundingClientRect());
            maskContents(root);
          }

          const elements = Array.from(root.querySelectorAll("*"));
          if (root instanceof Element) elements.unshift(root);
          for (const element of elements) {
            const tag = element.localName.toLowerCase();
            // Inspect roots, never the document inside an embedded frame.
            const shadow = FRAME_TAGS.has(tag) ? { root: null, opaque: false } : inspectShadow(element);
            const inherited = privateRoot || (element.parentElement !== null && maskedElements.has(element.parentElement));
            const masked = inherited || privateElement(element) || shadow.opaque;
            if (masked) maskedElements.add(element);
            else candidates?.add(element);
            if (masked && !inherited) {
              addMask(element.getBoundingClientRect());
              // A single contents range also covers text overflow/display:contents.
              if (!FIELD_TAGS.has(tag) && !FRAME_TAGS.has(tag)) maskContents(element);
            }
            if (masked && tag === "slot" && typeof (element as HTMLSlotElement).assignedNodes === "function") {
              for (const assigned of (element as HTMLSlotElement).assignedNodes()) {
                if (assigned instanceof Element) pending.push({ root: assigned, masked: true });
                else if (assigned.nodeType === Node.TEXT_NODE) maskContents(assigned);
              }
            }
            if (shadow.root) {
              if (!this.roots.has(shadow.root)) {
                this.roots.add(shadow.root);
                this.observe(shadow.root);
                this.rootEvents(shadow.root, true);
                this.markChanged();
              }
              pending.push({ root: shadow.root, masked });
            }

            if (masked || surfaces.length >= MAX_SURFACES || !(
              SURFACE_TAGS.has(tag) || tag.includes("-") || element.hasAttribute("is")
            )) continue;
            try {
              const rect = boundedRect(element.getBoundingClientRect(), state.viewport);
              if (!rect || rect.width < 64 || rect.height < 64 || rect.width * rect.height < 16_384) continue;
              const style = getComputedStyle(element);
              if (style.display !== "none" && style.visibility !== "hidden" &&
                style.visibility !== "collapse" && Number(style.opacity) !== 0) {
                surfaces.push({
                  ref: this.ref(element),
                  tag: /^[a-z][a-z0-9-]{0,39}$/.test(tag) ? tag : "custom-element",
                  rect,
                });
              }
            } catch {
              // An annotation is optional; its absence does not omit a privacy mask.
            }
          }
        }
      } finally {
        range.detach();
      }

      this.drain();
      if (!sameView(state, viewState())) {
        this.markChanged();
        throw new VisualProbeError("VISUAL_STALE_PROBE", "The viewport changed during visual probing.");
      }
      // Only mask/surface geometry supplements mutation/event revisions. Paint-only
      // changes (including canvas drawing and video frames) remain unobservable.
      const signature = `${JSON.stringify(masks)}|${JSON.stringify(surfaces)}`;
      if (this.lastGeometry !== null && this.lastGeometry !== signature) this.markChanged();
      this.lastGeometry = signature;
      this.lastView = { ...state, viewport: { ...state.viewport } };
      if (this.exhausted) throw new VisualProbeError("VISUAL_PROBE_EXHAUSTED", "Visual probing must be restarted.");
      const probe: VisualProbe = { documentId: this.documentId, revision: this.revision, ...state, masks, surfaces, truncated: false };
      if (candidates) {
        // A private slot can mask an earlier light-DOM candidate, so filter after
        // the complete privacy pass. No target metadata leaves this page agent.
        probe.targetSnapshotId = this.targets.capture(probe, [...candidates].filter((element) => !maskedElements.has(element)));
        if (!sameView(state, viewState())) {
          this.targets.clear();
          throw new VisualProbeError("VISUAL_VIEWPORT_CHANGED", "The viewport changed while recording capture targets.");
        }
      }
      return probe;
    } catch (error) {
      if (error instanceof VisualProbeError) throw error;
      throw new VisualProbeError("VISUAL_PROBE_FAILED", "Visual probing failed.");
    }
  }

  private assertSafeAncestry(element: Element): void {
    let current: Element | null = element;
    let depth = 0;
    const seen = new Set<Element>();
    while (current) {
      if (depth++ > MAX_HIT_DEPTH || seen.has(current) || privateElement(current) || inspectShadow(current).opaque) {
        throw new VisualProbeError("VISUAL_UNSAFE_HIT", "The visual point is not eligible for interaction.");
      }
      seen.add(current);
      const slot: HTMLSlotElement | null = (current as HTMLElement).assignedSlot ?? null;
      const root: Node = current.getRootNode();
      current = slot ?? current.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
  }

  public clearTargets(): void {
    this.targets.clear();
  }

  private hitAt(point: Point): Element {
    let hit = document.elementFromPoint(point.x, point.y);
    if (!hit) throw new VisualProbeError("VISUAL_UNSAFE_HIT", "The visual point has no eligible hit.");
    const visited = new Set<Element>();
    while (hit) {
      if (visited.size >= MAX_HIT_DEPTH || visited.has(hit)) {
        throw new VisualProbeError("VISUAL_UNSAFE_HIT", "The visual point has no eligible hit.");
      }
      visited.add(hit);
      this.assertSafeAncestry(hit);
      const { root, opaque } = inspectShadow(hit);
      if (opaque) throw new VisualProbeError("VISUAL_UNSAFE_HIT", "Shadow hit testing is unavailable.");
      if (!root) return hit;
      if (typeof root.elementFromPoint !== "function") {
        throw new VisualProbeError("VISUAL_UNSAFE_HIT", "Shadow hit testing is unavailable.");
      }
      const inner = root.elementFromPoint(point.x, point.y);
      if (!inner) throw new VisualProbeError("VISUAL_UNSAFE_HIT", "The visual point has no eligible hit.");
      if (inner === hit) return hit;
      hit = inner;
    }
    throw new VisualProbeError("VISUAL_UNSAFE_HIT", "The visual point has no eligible hit.");
  }

  public preparePoint(probe: VisualProbe, point: Point, actionId: string): VisualPointPreparation {
    try {
      if (!probe || !probe.viewport || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        throw new VisualProbeError("VISUAL_INVALID_POINT", "The visual point is invalid.");
      }
      const fresh = this.read();
      if (probe.truncated !== false || fresh.truncated) {
        throw new VisualProbeError("VISUAL_SCAN_INCOMPLETE", "The visual scan is incomplete.");
      }
      if (probe.documentId !== fresh.documentId || probe.origin !== fresh.origin) {
        throw new VisualProbeError("VISUAL_STALE_DOCUMENT", "The captured document is no longer current.");
      }
      if (point.x < 0 || point.y < 0 || point.x >= fresh.viewport.width || point.y >= fresh.viewport.height) {
        throw new VisualProbeError("VISUAL_INVALID_POINT", "The visual point is outside the viewport.");
      }
      if (!Array.isArray(probe.masks) || probe.masks.length > MAX_MASKS + 64 ||
        !probe.masks.every((mask) => mask && [mask.x, mask.y, mask.width, mask.height].every(Number.isFinite) &&
          mask.width > 0 && mask.height > 0)) {
        throw new VisualProbeError("VISUAL_STALE_PROBE", "The visual probe is invalid.");
      }
      if (fresh.masks.some((mask) => containsPoint(mask, point)) || probe.masks.some((mask) => containsPoint(mask, point))) {
        throw new VisualProbeError("VISUAL_POINT_MASKED", "The visual point is redacted.");
      }
      if (typeof probe.targetSnapshotId !== "string" || !probe.targetSnapshotId || probe.targetSnapshotId.length > 128) {
        throw new VisualProbeError("VISUAL_TARGET_NOT_CAPTURED", "Capture again to obtain a current target baseline.");
      }
      // Revision is still diagnostic, not an action veto: the registry compares
      // the original target, geometry, context, scrolling and current hit only.
      const targetId = this.targets.prepare(probe.targetSnapshotId, fresh, point, actionId);
      return { point: { x: point.x, y: point.y }, targetId };
    } catch (error) {
      if (error instanceof VisualProbeError || error instanceof VisualTargetError) throw error;
      throw new VisualProbeError("VISUAL_POINT_FAILED", "Visual point preparation failed.");
    }
  }
}
