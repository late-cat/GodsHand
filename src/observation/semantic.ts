import { isSensitiveElement, redactText, redactValue } from "./redaction.js";
import type {
  FindOptions,
  ObserveOptions,
  SemanticAction,
  SemanticFingerprint,
  SemanticNode,
  SemanticSnapshot,
  SemanticState,
  ViewportBounds,
} from "./types.js";

type DomRoot = Document | ShadowRoot;

interface Candidate {
  element: Element;
  shadowPath: string[];
}

interface SemanticLease {
  valueHash: string;
  node: SemanticNode;
}

export class SemanticResolutionError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = "SemanticResolutionError";
    this.code = code;
  }
}

function randomDocumentId(): string {
  const cryptoObject = globalThis.crypto as Crypto | undefined;
  if (cryptoObject?.randomUUID) {
    return `doc-${cryptoObject.randomUUID()}`;
  }
  return `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function normalize(value: string | null | undefined): string {
  return value?.replace(/\s+/g, " ").trim() ?? "";
}

function hash(value: string): string {
  let result = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 16_777_619);
  }
  return (result >>> 0).toString(16).padStart(8, "0");
}

function toBounds(rect: DOMRect): ViewportBounds {
  return {
    x: Math.round(rect.x * 100) / 100,
    y: Math.round(rect.y * 100) / 100,
    width: Math.round(rect.width * 100) / 100,
    height: Math.round(rect.height * 100) / 100,
  };
}

/**
 * Text as it looks on screen: "Quality" and "720p" in two columns are two words,
 * though nothing in the page's source separates them.
 */
const ICON_FONT = 'mat-icon, .mat-icon, [class*="material-icons"], [class*="material-symbols"]';

export function separateWords(element: Element): string {
  // Reading styles is slow, and long text reads well enough without it.
  if (!element.childElementCount || element.getElementsByTagName("*").length > 40) return element.textContent ?? "";
  let text = "";
  for (const node of element.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) text += node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE || ["SCRIPT", "STYLE", "NOSCRIPT"].includes((node as Element).tagName)) continue;
    // Icon fonts draw a picture from a word such as "school" or "shopping_cart"; nobody reads that word.
    if ((node as Element).matches(ICON_FONT)) continue;
    const { display } = getComputedStyle(node as Element);
    text += ["inline", "contents"].includes(display) ? separateWords(node as Element) : ` ${separateWords(node as Element)} `;
  }
  return text;
}

function getText(element: Element): string {
  return redactText(separateWords(element), 320);
}

function isContentEditable(element: Element): boolean {
  return element instanceof HTMLElement && element.isContentEditable;
}

export function isEditableElement(element: Element): boolean {
  if (isDisabled(element)) return false;
  if (element instanceof HTMLInputElement) {
    return !element.readOnly && ![
      "button", "submit", "reset", "checkbox", "radio", "file", "hidden", "image", "range", "color",
    ].includes(element.type);
  }
  if (element instanceof HTMLTextAreaElement) return !element.readOnly;
  return isContentEditable(element);
}

function getRole(element: Element): string {
  const explicitRole = normalize(element.getAttribute("role"));
  if (explicitRole) {
    return explicitRole.split(/\s+/)[0] ?? "generic";
  }

  const tagName = element.tagName.toLowerCase();
  if (tagName === "a" && element.hasAttribute("href")) return "link";
  if (tagName === "button") return "button";
  if (tagName === "textarea") return "textbox";
  if (tagName === "select") return "combobox";
  if (tagName === "option") return "option";
  if (tagName === "summary") return "button";
  if (tagName === "input") {
    const type = (element.getAttribute("type") ?? "text").toLowerCase();
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    if (type === "range") return "slider";
    if (type === "submit" || type === "button" || type === "reset") return "button";
    return "textbox";
  }
  if (element.hasAttribute("contenteditable") && isContentEditable(element)) return "textbox";
  if (element.hasAttribute("tabindex")) return "generic";
  return "generic";
}

/** The role and name an agent would use for this control. */
export function describeControl(element: Element): { role: string; name: string } {
  const role = getRole(element);
  return { role, name: getAccessibleName(element, role) };
}

function textFromReferencedLabels(element: Element): string {
  const ids = normalize(element.getAttribute("aria-labelledby"));
  if (!ids) return "";
  return ids
    .split(/\s+/)
    .map((id) => element.ownerDocument.getElementById(id)?.textContent ?? "")
    .map(normalize)
    .filter(Boolean)
    .join(" ");
}

/** A label often wraps its control; a dropdown's options are not part of its name. */
function labelOwnText(label: Element): string {
  const copy = label.cloneNode(true) as Element;
  for (const control of copy.querySelectorAll("select, textarea, input, button, script, style")) control.remove();
  return copy.textContent ?? "";
}

/** Many apps print "Name" beside a box without connecting the two; a person still reads it as the label. */
function wordsBefore(element: Element): string {
  let current: Element | null = element;
  for (let level = 0; current && level < 4; level += 1) {
    const before: Element | null = current.previousElementSibling;
    if (before) {
      const words = normalize(before.textContent).replace(/[:*\s]+$/, "");
      // Another control in between means the words belong to that one.
      if (before.matches("input, select, textarea, button") || before.querySelector("input, select, textarea, button")) return "";
      if (words) return words.length <= 40 ? words : "";
    }
    current = current.parentElement;
  }
  return "";
}

function getAccessibleName(element: Element, role: string): string {
  const ariaLabel = normalize(element.getAttribute("aria-label"));
  if (ariaLabel) return ariaLabel;

  const referenced = textFromReferencedLabels(element);
  if (referenced) return referenced;

  const input = element as HTMLInputElement;
  const labels = "labels" in input ? input.labels : null;
  const labelText = labels ? normalize(Array.from(labels).map(labelOwnText).join(" ")) : "";
  if (labelText) return labelText;

  const tagName = element.tagName.toLowerCase();
  if (tagName === "img") {
    return normalize(element.getAttribute("alt")) || normalize(element.getAttribute("title"));
  }
  if (tagName === "input" && ["submit", "button", "reset"].includes(input.type.toLowerCase())) {
    return normalize(input.value) || normalize(element.getAttribute("title"));
  }

  const placeholder = normalize(element.getAttribute("placeholder"));
  const text = getText(element);
  if (text && role !== "textbox" && tagName !== "select") return text;
  const named = placeholder || normalize(element.getAttribute("title"));
  return named || (["input", "textarea", "select"].includes(tagName) ? wordsBefore(element) : "");
}

function isDisabled(element: Element): boolean {
  if (element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true") {
    return true;
  }
  const candidate = element as HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  return "disabled" in candidate && candidate.disabled === true;
}

function hasHiddenAncestor(element: Element): boolean {
  // Visibility and pointer-events are inherited but can be overridden by a
  // descendant. Only the target's computed visibility determines its painting;
  // pointer eligibility is checked separately when resolving an action target.
  const targetStyle = getComputedStyle(element);
  if (targetStyle.visibility === "hidden" || targetStyle.visibility === "collapse") return true;
  let current: Element | null = element;
  while (current) {
    if (
      current.hasAttribute("hidden") ||
      current.hasAttribute("inert") ||
      current.getAttribute("aria-hidden") === "true"
    ) {
      return true;
    }
    const style = getComputedStyle(current);
    if (style.display === "none") {
      return true;
    }
    if (current.parentElement) {
      current = current.parentElement;
      continue;
    }
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? root.host : null;
  }
  return false;
}

function hasViewportIntersection(rect: DOMRect): boolean {
  return rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight;
}

function isInteractive(element: Element): boolean {
  const role = getRole(element);
  const tagName = element.tagName.toLowerCase();
  return (
    ["a", "button", "input", "textarea", "select", "option", "summary"].includes(tagName) ||
    role !== "generic" ||
    (element.hasAttribute("contenteditable") && isContentEditable(element)) ||
    (element.hasAttribute("tabindex") && element.getAttribute("tabindex") !== "-1")
  );
}

function getActions(element: Element, role: string): SemanticAction[] {
  const actions: SemanticAction[] = [];
  const tagName = element.tagName.toLowerCase();
  if (
    ["a", "link", "button", "summary", "checkbox", "radio", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "switch", "combobox", "textbox", "searchbox", "slider", "spinbutton", "treeitem", "gridcell"].includes(role) ||
    ["a", "button", "summary", "input", "textarea", "select"].includes(tagName) || isContentEditable(element)
  ) {
    actions.push("click");
  }
  if (isEditableElement(element) || tagName === "select") actions.push("fill");
  if (
    ["input", "textarea", "select"].includes(tagName) ||
    isContentEditable(element) ||
    role === "textbox" ||
    role === "combobox"
  ) actions.push("press");
  if (tagName === "select" || role === "combobox") actions.push("select");
  if (element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth) actions.push("scroll");
  return [...new Set(actions)];
}

function getClosedOrOpenShadowRoot(element: Element): ShadowRoot | null {
  if (element.shadowRoot) return element.shadowRoot;
  try {
    const extensionChrome = (globalThis as unknown as {
      chrome?: { dom?: { openOrClosedShadowRoot?: (host: Element) => ShadowRoot | null } };
    }).chrome;
    return extensionChrome?.dom?.openOrClosedShadowRoot?.(element) ?? null;
  } catch {
    return null;
  }
}

function hostName(element: Element): string {
  const role = getRole(element);
  const label = normalize(element.getAttribute("aria-label"));
  return `${element.tagName.toLowerCase()}:${role}:${label.slice(0, 40)}`;
}

function ancestorFingerprint(element: Element): string {
  const parts: string[] = [];
  let current: Element | null = element.parentElement;
  for (let count = 0; count < 5 && current; count += 1) {
    parts.push(`${current.tagName.toLowerCase()}:${getRole(current)}`);
    current = current.parentElement;
  }
  return hash(parts.join("/"));
}

function isElementInViewport(element: Element, rect: DOMRect): boolean {
  if (hasHiddenAncestor(element) || rect.width <= 0 || rect.height <= 0) return false;
  return hasViewportIntersection(rect);
}

export interface ResolvedSemanticTarget {
  element: Element;
  node: SemanticNode;
  snapshot: SemanticSnapshot;
}

export class SemanticCollector {
  private readonly elementRefs = new WeakMap<Element, string>();
  private readonly observedRoots = new WeakSet<Node>();
  private readonly mutationObserver: MutationObserver;
  private readonly resizeObserver: ResizeObserver | null;
  private readonly observedRects = new WeakMap<Element, string>();
  private readonly snapshotId = randomDocumentId();
  private nextRef = 1;
  private revision = 0;
  private dirty = true;
  private lastMutationAt = Date.now();
  private currentSnapshot: SemanticSnapshot | null = null;
  private readonly refToElement = new Map<string, Element>();
  private readonly leases = new Map<string, SemanticLease>();
  private lastUrl = location.href;

  public constructor() {
    this.mutationObserver = new MutationObserver(() => {
      this.dirty = true;
      this.lastMutationAt = Date.now();
    });
    this.resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver((entries) => {
          let changed = false;
          for (const entry of entries) {
            const rect = entry.target.getBoundingClientRect();
            const signature = `${rect.x}:${rect.y}:${rect.width}:${rect.height}`;
            const previous = this.observedRects.get(entry.target);
            this.observedRects.set(entry.target, signature);
            if (previous !== undefined && previous !== signature) changed = true;
          }
          if (changed) this.markDirty();
        });
    this.observeRoot(document);
    document.addEventListener("input", () => this.markDirty(), true);
    document.addEventListener("change", () => this.markDirty(), true);
    document.addEventListener("focusin", () => this.markDirty(), true);
    document.addEventListener("focusout", () => this.markDirty(), true);
    window.addEventListener("popstate", () => this.markDirty());
    window.addEventListener("hashchange", () => this.markDirty());
    window.addEventListener("resize", () => this.markDirty(), { passive: true });
    window.addEventListener("scroll", () => this.markDirty(), { passive: true, capture: true });
  }

  public observe(options: ObserveOptions = {}): SemanticSnapshot {
    if (location.href !== this.lastUrl) this.markDirty();
    this.lastUrl = location.href;
    const dirtyAtStart = this.dirty;
    const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
    const query = normalize(options.query).toLocaleLowerCase();
    const roleFilter = normalize(options.role).toLocaleLowerCase();
    const candidates = this.collectCandidates();
    const nodes: SemanticNode[] = [];
    let omittedNodeCount = 0;
    this.refToElement.clear();
    this.leases.clear();
    if (this.currentSnapshot === null || dirtyAtStart) this.revision += 1;

    for (const candidate of candidates) {
      if (!isInteractive(candidate.element)) continue;
      const node = this.describe(candidate.element, candidate.shadowPath, options.includeValues === true);
      if (!node) continue;
      this.refToElement.set(node.ref, candidate.element);
      this.leases.set(node.ref, {
        valueHash: this.valueHash(candidate.element),
        node,
      });
      const inViewport = node.rect ? isElementInViewport(candidate.element, candidate.element.getBoundingClientRect()) : false;
      if (!options.includeOffscreen && !inViewport) continue;
      const haystack = `${node.role} ${node.name} ${node.description ?? ""}`.toLocaleLowerCase();
      if (query && !haystack.includes(query)) continue;
      if (roleFilter && node.role.toLocaleLowerCase() !== roleFilter) continue;
      if (nodes.length >= limit) {
        omittedNodeCount += 1;
        continue;
      }
      nodes.push(node);
    }

    const snapshot: SemanticSnapshot = {
      schemaVersion: 1,
      untrustedContent: true,
      snapshotId: this.snapshotId,
      revision: this.revision,
      capturedAt: new Date().toISOString(),
      url: location.href,
      title: redactText(document.title, 200),
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
      },
      nodes,
      omittedNodeCount,
      dirty: dirtyAtStart || this.dirty,
    };
    this.currentSnapshot = snapshot;
    this.dirty = false;
    return snapshot;
  }

  public find(options: FindOptions): SemanticSnapshot {
    return this.observe({
      ...(options.query === undefined ? {} : { query: options.query }),
      ...(options.role === undefined ? {} : { role: options.role }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.includeOffscreen === undefined ? {} : { includeOffscreen: options.includeOffscreen }),
    });
  }

  /** Resolve two semantic selectors from one bounded, current snapshot. This
   * avoids carrying a source ref from one find through a second find that may
   * advance the document revision. */
  public findPair(source: FindOptions, target: FindOptions): {
    snapshot: SemanticSnapshot;
    source: ResolvedSemanticTarget;
    target: ResolvedSemanticTarget;
  } {
    const snapshot = this.observe({ includeOffscreen: false, limit: 500 });
    const match = (options: FindOptions): SemanticNode | undefined => {
      const query = normalize(options.query).toLocaleLowerCase();
      const role = normalize(options.role).toLocaleLowerCase();
      for (const node of snapshot.nodes) {
        const haystack = `${node.role} ${node.name} ${node.description ?? ""}`.toLocaleLowerCase();
        if (query && !haystack.includes(query)) continue;
        if (role && node.role.toLocaleLowerCase() !== role) continue;
        return node;
      }
      return undefined;
    };
    const sourceNode = match(source);
    const targetNode = match(target);
    if (!sourceNode || !targetNode) throw new SemanticResolutionError("REF_NOT_FOUND", "drag source or target was not found");
    if (sourceNode.ref === targetNode.ref) throw new SemanticResolutionError("INVALID_ACTION", "drag source and target must be different elements");
    return {
      snapshot,
      source: this.resolve(sourceNode.ref, snapshot.snapshotId, snapshot.revision),
      target: this.resolve(targetNode.ref, snapshot.snapshotId, snapshot.revision),
    };
  }

  /** What a ref stands for, as last seen. */
  public known(ref: string): string | undefined { const node = this.leases.get(ref)?.node; return node && `${node.role} ${node.name}`; }

  public elementFor(ref: string): Element | null { return this.refToElement.get(ref) ?? null; }

  public resolve(ref: string, snapshotId?: string, revision?: number): ResolvedSemanticTarget {
    const snapshot = this.currentSnapshot ?? this.observe({ includeOffscreen: true });
    if (snapshotId && snapshot.snapshotId !== snapshotId) {
      throw new SemanticResolutionError("STALE_SNAPSHOT", "snapshot belongs to a different document");
    }
    if (snapshot.url !== location.href) {
      throw new SemanticResolutionError("STALE_SNAPSHOT", "page navigated after the target was observed");
    }
    if (revision !== undefined && snapshot.revision !== revision) {
      throw new SemanticResolutionError("STALE_SNAPSHOT", "page changed after the target was observed");
    }
    const element = this.refToElement.get(ref);
    // Long pages are cut off in the answer, but a control past the cut is still there.
    const node = snapshot.nodes.find((candidate) => candidate.ref === ref) ?? this.leases.get(ref)?.node;
    if (!element || !node) {
      throw new SemanticResolutionError("REF_NOT_FOUND", "semantic target is no longer present");
    }
    // MutationObserver dirtiness is document-wide. Revalidate the lease before
    // rejecting it: clocks, ads, and other unrelated mutations must not make an
    // unchanged target unusable, while replacement or a changed target still
    // fails closed. A later observed revision remains a hard boundary above.
    if (!this.matchesLease(ref, element, node)) {
      throw new SemanticResolutionError("STALE_SNAPSHOT", "page changed after the target was observed");
    }
    if (!this.isActionable(element)) {
      throw new SemanticResolutionError("NOT_ACTIONABLE", "semantic target is hidden, disabled, or empty");
    }
    return { element, node, snapshot };
  }

  public getCurrentSnapshot(): SemanticSnapshot | null {
    return this.currentSnapshot;
  }

  public markDirty(): void {
    this.dirty = true;
    this.lastMutationAt = Date.now();
  }

  public isDirty(): boolean {
    return this.dirty;
  }

  public stableFor(milliseconds: number): boolean {
    return Date.now() - this.lastMutationAt >= milliseconds && !this.dirty;
  }

  private observeRoot(root: DomRoot): void {
    if (this.observedRoots.has(root)) return;
    this.observedRoots.add(root);
    this.mutationObserver.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  }

  private collectCandidates(): Candidate[] {
    const candidates: Candidate[] = [];
    const roots: Array<{ root: DomRoot; shadowPath: string[] }> = [{ root: document, shadowPath: [] }];
    const visitedRoots = new Set<DomRoot>();

    while (roots.length > 0) {
      const current = roots.shift();
      if (!current || visitedRoots.has(current.root)) continue;
      visitedRoots.add(current.root);
      this.observeRoot(current.root);
      const elements = Array.from(current.root.querySelectorAll("*"));
      for (const element of elements) {
        if (isInteractive(element)) {
          candidates.push({ element, shadowPath: current.shadowPath });
        }
        const shadowRoot = getClosedOrOpenShadowRoot(element);
        if (shadowRoot && !visitedRoots.has(shadowRoot)) {
          roots.push({ root: shadowRoot, shadowPath: [...current.shadowPath, hostName(element)] });
        }
      }
    }
    return candidates;
  }

  private describe(element: Element, shadowPath: string[], includeValues: boolean): SemanticNode | null {
    const rects = Array.from(element.getClientRects()).map(toBounds);
    const rect = element.getBoundingClientRect();
    this.observedRects.set(element, `${rect.x}:${rect.y}:${rect.width}:${rect.height}`);
    this.resizeObserver?.observe(element);
    const role = getRole(element);
    const name = getAccessibleName(element, role);
    const sensitive = isSensitiveElement(element);
    const state: SemanticState = {
      visible: isElementInViewport(element, rect),
      enabled: !isDisabled(element),
      focused: document.activeElement === element,
      editable: isEditableElement(element),
      sensitive,
    };
    if (element.hasAttribute("aria-checked")) state.checked = element.getAttribute("aria-checked") === "true";
    if (element.hasAttribute("checked")) state.checked = true;
    if (element.hasAttribute("aria-expanded")) state.expanded = element.getAttribute("aria-expanded") === "true";
    if (element.hasAttribute("aria-selected")) state.selected = element.getAttribute("aria-selected") === "true";
    if (element.hasAttribute("required")) state.required = true;

    const ref = this.elementRefs.get(element) ?? `r${this.nextRef++}`;
    this.elementRefs.set(element, ref);
    const fingerprint: SemanticFingerprint = {
      tagName: element.tagName.toLowerCase(),
      role,
      nameHash: hash(name),
      textHash: hash(getText(element)),
      ancestorHash: ancestorFingerprint(element),
      shadowPath,
    };
    const input = element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    const rawValue = "value" in input ? String(input.value ?? "") : "";
    const value = includeValues ? redactValue(rawValue, sensitive) : undefined;
    const node: SemanticNode = {
      ref,
      role,
      name: redactText(name, 240),
      tagName: element.tagName.toLowerCase(),
      state,
      actions: getActions(element, role),
      rect: rect.width > 0 && rect.height > 0 ? toBounds(rect) : null,
      clientRects: rects,
      fingerprint,
    };
    const description = redactText(element.getAttribute("aria-description") ?? element.getAttribute("title") ?? "", 240);
    if (description) node.description = description;
    if (value !== undefined) node.value = value;
    return node;
  }

  private valueHash(element: Element): string {
    const input = element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    return "value" in input ? hash(String(input.value ?? "")) : "";
  }

  private matchesLease(ref: string, element: Element, node: SemanticNode): boolean {
    if (element.ownerDocument !== document || !element.isConnected) return false;
    const lease = this.leases.get(ref);
    if (!lease || lease.node !== node) return false;

    const current = this.describe(element, node.fingerprint.shadowPath, node.value !== undefined);
    if (!current) return false;
    if (!sameFingerprint(current.fingerprint, node.fingerprint)) return false;
    if (current.role !== node.role || current.tagName !== node.tagName || current.name !== node.name) return false;
    if ((current.description ?? "") !== (node.description ?? "")) return false;
    if (!sameState(current.state, node.state)) return false;
    if (!sameActions(current.actions, node.actions)) return false;
    if (!sameBounds(current.rect, node.rect) || !sameBoundsList(current.clientRects, node.clientRects)) return false;
    return this.valueHash(element) === lease.valueHash;
  }

  private isActionable(element: Element): boolean {
    const rect = element.getBoundingClientRect();
    return !hasHiddenAncestor(element) &&
      getComputedStyle(element).pointerEvents !== "none" &&
      !isDisabled(element) && rect.width > 0 && rect.height > 0;
  }
}

function sameFingerprint(left: SemanticFingerprint, right: SemanticFingerprint): boolean {
  return left.tagName === right.tagName &&
    left.role === right.role &&
    left.nameHash === right.nameHash &&
    left.textHash === right.textHash &&
    left.ancestorHash === right.ancestorHash &&
    left.shadowPath.length === right.shadowPath.length &&
    left.shadowPath.every((part, index) => part === right.shadowPath[index]);
}

function sameState(left: SemanticState, right: SemanticState): boolean {
  // Focus is deliberately excluded: a focus transition is not a target
  // replacement and the action executor may focus the target itself.
  return left.visible === right.visible &&
    left.enabled === right.enabled &&
    left.editable === right.editable &&
    left.sensitive === right.sensitive &&
    left.checked === right.checked &&
    left.expanded === right.expanded &&
    left.selected === right.selected &&
    left.required === right.required;
}

function sameActions(left: SemanticAction[], right: SemanticAction[]): boolean {
  return left.length === right.length && left.every((action, index) => action === right[index]);
}

function sameBounds(left: ViewportBounds | null, right: ViewportBounds | null): boolean {
  if (left === null || right === null) return left === right;
  return left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
}

function sameBoundsList(left: ViewportBounds[], right: ViewportBounds[]): boolean {
  return left.length === right.length && left.every((bounds, index) => sameBounds(bounds, right[index] ?? null));
}
