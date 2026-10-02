import type { NativeInputPlan } from "../observation/types.js";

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
    if (this.attachedTabs.has(tabId)) return;
    try {
      await chrome.debugger.attach({ tabId }, "0.1");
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

  public async click(tabId: number, plan: NativeInputPlan): Promise<void> {
    if (!plan.complete || plan.coordinateSpace !== "top-viewport-css-px") {
      throw new CdpInputError("FRAME_COORDINATE_UNAVAILABLE", "target coordinate is not in the top-level viewport space");
    }
    await this.attach(tabId);
    const target = { tabId };
    try {
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: plan.x,
        y: plan.y,
        pointerType: "mouse",
      });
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
