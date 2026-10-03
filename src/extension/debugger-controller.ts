import type { NativeInputPlan } from "../observation/types.js";
import type { VisualProbe } from "../phase5/types.js";

interface DebuggerEventSource {
  tabId?: number;
  sessionId?: string;
}

interface DebuggerChildSession {
  tabId: number;
  sessionId: string;
}

export class CdpInputError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = "CdpInputError";
    this.code = code;
  }
}

export class DebuggerController {
  private readonly attachedTabs = new Set<number>();
  private readonly attaching = new Map<number, Promise<void>>();
  private readonly childSessions = new Map<string, DebuggerChildSession>();

  public constructor() {
    chrome.debugger.onDetach.addListener((source) => {
      if (source.tabId !== undefined) this.attachedTabs.delete(source.tabId);
    });
    chrome.debugger.onEvent.addListener((source, method, params) => {
      void this.handleEvent(source, method, params as Record<string, unknown> | undefined);
    });
  }

  public isAttached(tabId: number): boolean {
    return this.attachedTabs.has(tabId);
  }

  public async attach(tabId: number): Promise<void> {
    const pending = this.attaching.get(tabId);
    if (pending) return pending;
    if (this.attachedTabs.has(tabId)) return;
    const work = this.attachOnce(tabId);
    this.attaching.set(tabId, work);
    try { await work; }
    finally { this.attaching.delete(tabId); }
  }

  private async attachOnce(tabId: number): Promise<void> {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
      this.attachedTabs.add(tabId);
      await chrome.debugger.sendCommand({ tabId }, "Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: "iframe", exclude: false }],
      });
    } catch (error) {
      this.attachedTabs.delete(tabId);
      throw new CdpInputError("CDP_ATTACH_FAILED", error instanceof Error ? error.message : "unable to attach debugger");
    }
  }

  public async detach(tabId: number): Promise<void> {
    if (!this.attachedTabs.has(tabId)) return;
    try {
      await chrome.debugger.detach({ tabId });
    } finally {
      this.attachedTabs.delete(tabId);
      for (const [sessionId, session] of this.childSessions) {
        if (session.tabId === tabId) this.childSessions.delete(sessionId);
      }
    }
  }

  /** Captures only this authorized tab's viewport. Caller MUST redact before export. */
  public async captureViewport(tabId: number, probe: VisualProbe): Promise<string> {
    await this.attach(tabId);
    const metrics = await chrome.debugger.sendCommand({ tabId }, "Page.getLayoutMetrics") as {
      cssVisualViewport?: { pageX: number; pageY: number; scale: number };
    } | undefined;
    const viewport = metrics?.cssVisualViewport;
    if (!viewport || Math.abs(viewport.pageX - probe.scrollX) > 1 || Math.abs(viewport.pageY - probe.scrollY) > 1 || Math.abs(viewport.scale - 1) > 0.001) {
      throw new CdpInputError("VISUAL_VIEWPORT_CHANGED", "Capture viewport no longer matches the privacy scan");
    }
    const response = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", {
      format: "png", fromSurface: true, captureBeyondViewport: false,
      clip: { x: probe.scrollX, y: probe.scrollY, width: probe.viewport.width, height: probe.viewport.height, scale: 1 },
    }) as { data?: unknown } | undefined;
    if (typeof response?.data !== "string" || response.data.length === 0 || response.data.length > 32 * 1024 * 1024) {
      throw new CdpInputError("VISUAL_CAPTURE_FAILED", "Viewport screenshot is unavailable or exceeds the local limit");
    }
    return response.data;
  }

  public async click(tabId: number, plan: NativeInputPlan, guard?: () => Promise<void>): Promise<void> {
    if (!plan.complete || plan.coordinateSpace !== "top-viewport-css-px") {
      return;
    }
    await this.attach(tabId);
    await guard?.();
    const target = { tabId };
    try {
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: plan.x,
        y: plan.y,
        pointerType: "mouse",
      });
      // Hover can change layout. Phase 5 rechecks its document and capture lease
      // after moving the pointer and immediately before pressing the button.
      await guard?.();
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: plan.x,
        y: plan.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
        pointerType: "mouse",
      });
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: plan.x,
        y: plan.y,
        button: "left",
        buttons: 0,
        clickCount: 1,
        pointerType: "mouse",
      });
    } catch (error) {
      throw new CdpInputError("CDP_INPUT_FAILED", error instanceof Error ? error.message : "native click failed");
    }
  }

  public async mouseMove(tabId: number, x: number, y: number): Promise<void> {
    await this.attach(tabId);
    try {
      await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        pointerType: "mouse",
      });
    } catch (error) {
      throw new CdpInputError("CDP_INPUT_FAILED", error instanceof Error ? error.message : "native mouse move failed");
    }
  }

  public async scrollWheel(tabId: number, x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.attach(tabId);
    try {
      await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX,
        deltaY,
        pointerType: "mouse",
      });
    } catch (error) {
      throw new CdpInputError("CDP_INPUT_FAILED", error instanceof Error ? error.message : "native mouse wheel failed");
    }
  }

  public async key(tabId: number, key: string): Promise<void> {
    await this.attach(tabId);
    try {
      await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key,
      });
      await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key,
      });
    } catch (error) {
      throw new CdpInputError("CDP_INPUT_FAILED", error instanceof Error ? error.message : "native key input failed");
    }
  }

  public async typeText(tabId: number, text: string): Promise<void> {
    await this.attach(tabId);
    try {
      await chrome.debugger.sendCommand({ tabId }, "Input.insertText", { text });
    } catch (error) {
      throw new CdpInputError("CDP_INPUT_FAILED", error instanceof Error ? error.message : "native text input failed");
    }
  }

  private async handleEvent(source: DebuggerEventSource, method: string, params?: Record<string, unknown>): Promise<void> {
    if (source.tabId === undefined || method !== "Target.attachedToTarget" || !params) return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (!sessionId) return;
    this.childSessions.set(sessionId, { tabId: source.tabId, sessionId });
    try {
      await chrome.debugger.sendCommand(
        { tabId: source.tabId, sessionId },
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe", exclude: false }] },
      );
    } catch {
      // The child may detach between the event and the command. The root
      // debugger session remains useful for top-level input in that case.
    }
  }
}
