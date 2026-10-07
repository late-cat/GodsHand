import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SemanticCollector } from "../src/observation/semantic.js";

class FakeElement {
  public readonly tagName: string;
  public readonly ownerDocument: FakeDocument;
  public parentElement: FakeElement | null = null;
  public textContent = "";
  public disabled = false;
  public isContentEditable = false;
  public isConnected = true;
  public scrollHeight = 20;
  public clientHeight = 20;
  public scrollWidth = 20;
  public clientWidth = 20;
  public pointerEvents = "auto";
  public shadowRoot: null = null;
  private readonly attributes = new Map<string, string>();

  public constructor(ownerDocument: FakeDocument, tagName: string, text = "") {
    this.ownerDocument = ownerDocument;
    this.tagName = tagName.toUpperCase();
    this.textContent = text;
  }

  public hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  public getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  public matches(selector: string): boolean {
    return selector.split(",").some((part) => part.trim() === this.tagName.toLowerCase());
  }

  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  public getRootNode(): FakeDocument {
    return this.ownerDocument;
  }

  public getClientRects(): DOMRect[] {
    return [this.getBoundingClientRect() as DOMRect];
  }

  public getBoundingClientRect(): DOMRect {
    return {
      x: 20,
      y: 20,
      left: 20,
      top: 20,
      right: 100,
      bottom: 60,
      width: 80,
      height: 40,
      toJSON: () => ({}),
    } as DOMRect;
  }
}

class FakeDocument {
  public readonly documentElement = new FakeElement(this, "html");
  public readonly body = new FakeElement(this, "body");
  public readonly elements: FakeElement[] = [];
  public activeElement: FakeElement | null = null;
  public title = "fixture";

  public querySelectorAll(): FakeElement[] {
    return this.elements;
  }

  public getElementById(): FakeElement | null {
    return null;
  }

  public addEventListener(): void {
    // The fixture does not need to dispatch document events.
  }
}

class FakeMutationObserver {
  public constructor(_callback: MutationCallback) {}

  public observe(): void {
    // The test marks the collector dirty directly to model the callback.
  }
}

class FakeShadowRoot {}

const originalGlobals = new Map<string, unknown>();

function installDom(): FakeDocument {
  const document = new FakeDocument();
  const window = {
    innerWidth: 800,
    innerHeight: 600,
    devicePixelRatio: 1,
    scrollX: 0,
    scrollY: 0,
    addEventListener: () => undefined,
  };
  const globals: Record<string, unknown> = {
    document,
    window,
    location: { href: "https://fixture.test/" },
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: class extends FakeElement {},
    HTMLTextAreaElement: class extends FakeElement {},
    HTMLSelectElement: class extends FakeElement {},
    MutationObserver: FakeMutationObserver,
    ShadowRoot: FakeShadowRoot,
    getComputedStyle: (element: FakeElement) => ({
      display: "block",
      visibility: "visible",
      pointerEvents: element.pointerEvents,
    }),
  };
  for (const [key, value] of Object.entries(globals)) {
    originalGlobals.set(key, (globalThis as Record<string, unknown>)[key]);
    (globalThis as Record<string, unknown>)[key] = value;
  }
  return document;
}

afterEach(() => {
  for (const [key, value] of originalGlobals) {
    if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
    else (globalThis as Record<string, unknown>)[key] = value;
  }
  originalGlobals.clear();
});

describe("semantic target leases", () => {
  beforeEach(() => {
    installDom();
  });

  it("allows unrelated dynamic mutations without reusing a changed target", () => {
    const document = globalThis.document as unknown as FakeDocument;
    const button = new FakeElement(document, "button", "Save");
    const clock = new FakeElement(document, "span", "12:00");
    document.elements.push(button, clock);
    const collector = new SemanticCollector();
    const snapshot = collector.observe({ includeOffscreen: true });
    const node = snapshot.nodes[0];
    expect(node).toBeDefined();

    clock.textContent = "12:01";
    collector.markDirty();

    expect(collector.resolve(node!.ref, snapshot.snapshotId, snapshot.revision).element).toBe(button);
  });

  it.each([
    ["replacement", (button: FakeElement) => { button.isConnected = false; }],
    ["meaning change", (button: FakeElement) => { button.textContent = "Delete"; }],
    ["disabled target", (button: FakeElement) => { button.disabled = true; }],
    ["occluded target", (button: FakeElement) => { button.pointerEvents = "none"; }],
  ])("rejects a %s after the snapshot", (_case, change) => {
    const document = globalThis.document as unknown as FakeDocument;
    const button = new FakeElement(document, "button", "Save");
    document.elements.push(button);
    const collector = new SemanticCollector();
    const snapshot = collector.observe({ includeOffscreen: true });
    const node = snapshot.nodes[0]!;
    change(button);
    collector.markDirty();

    expect(() => collector.resolve(node.ref, snapshot.snapshotId, snapshot.revision)).toThrow(/page changed|hidden|disabled/);
  });
});
