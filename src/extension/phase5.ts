import { processScreenshot, imagePixelToViewport } from "../visual/image.js";
import type { NativeDiscovery, NativeCallRequest, VisualCaptureRequest, VisualClickRequest, VisualProbe, VisualPointPreparation, ProcessedImage, Point, Rect, BatchReadRequest } from "../phase5/types.js";
import { Phase5Reviews } from "./reviews.js";
import { validateToolInput } from "../page-native/schema.js";

export interface Phase5Agent {
  tabId: number;
  frameId: number;
  documentId: string | null;
  port: chrome.runtime.Port;
}
export interface Phase5Host {
  resolveTab(tabId?: number): Promise<number>;
  agent(tabId: number, frameId: number): Promise<Phase5Agent>;
  call(agent: Phase5Agent, method: "visual_probe" | "visual_prepare" | "native_tools" | "native_call", payload: unknown): Promise<Record<string, unknown>>;
  attach(tabId: number): Promise<void>;
  capture(tabId: number, probe: VisualProbe): Promise<string>;
  click(tabId: number, point: Point, guard: () => Promise<void>): Promise<void>;
  mouseMove(tabId: number, x: number, y: number): Promise<void>;
  scrollWheel(tabId: number, x: number, y: number, deltaX: number, deltaY: number): Promise<void>;
  observe(payload: Record<string, unknown>): Promise<unknown>;
  find(payload: Record<string, unknown>): Promise<unknown>;
  authorization(): string | null;
}

interface CaptureLease {
  id: string;
  tabId: number;
  documentId: string;
  authorization: string | null;
  expiresAt: number;
  probe: VisualProbe;
  image: Omit<ProcessedImage, "data">;
  preview: string;
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

function validOpaqueId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function validRect(rect: Rect): boolean {
  return rect !== null && typeof rect === "object" &&
    [rect.x, rect.y, rect.width, rect.height, rect.x + rect.width, rect.y + rect.height].every(Number.isFinite) &&
    rect.width > 0 && rect.height > 0;
}

function sameCaptureGeometry(left: VisualProbe, right: VisualProbe): boolean {
  return left.documentId === right.documentId && left.origin === right.origin;
}

/** Orchestration stays in the extension. Unredacted screenshots never cross the bridge. */
export class Phase5Engine {
  public readonly reviews = new Phase5Reviews();
  private readonly captures = new Map<number, CaptureLease>();
  private readonly lastCapture = new Map<number, number>();
  private readonly busy = new Set<number>();
  private generation = 0;
  public constructor(private readonly host: Phase5Host) {}

  public revoke(): void {
    this.generation++;
    this.captures.clear();
    this.reviews.revoke();
  }

  public invalidateVisual(tabId: number): void {
    this.generation++;
    this.captures.delete(tabId);
  }

  public async semanticMutation<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
    return this.exclusive(tabId, async () => {
      this.invalidateVisual(tabId);
      return operation();
    });
  }

  private async allowed(feature: "visualCaptureEnabled" | "visualClickEnabled" | "pageNativeEnabled"): Promise<void> {
    const settings = await chrome.storage.local.get({ [feature]: false });
    if (settings[feature] !== true) fail("FEATURE_DISABLED", `Enable ${feature} in God's Hand extension options first`);
  }

  private async exclusive<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
    if (this.busy.has(tabId)) fail("PAGE_BUSY", "A Phase 5 operation is already running on this tab");
    this.busy.add(tabId);
    try { return await operation(); }
    finally { this.busy.delete(tabId); }
  }

  private async probe(agent: Phase5Agent, captureTargets = false): Promise<VisualProbe> {
    const result = await this.host.call(agent, "visual_probe", { captureTargets });
    const probe = result?.probe as VisualProbe | undefined;
    if (!probe || typeof probe !== "object" || typeof probe.documentId !== "string" || !probe.documentId ||
      !Number.isSafeInteger(probe.revision) || probe.revision < 0 || typeof probe.origin !== "string" ||
      !validRect(probe.viewport) || !Number.isFinite(probe.scrollX) || !Number.isFinite(probe.scrollY) ||
      !Number.isFinite(probe.devicePixelRatio) || probe.devicePixelRatio <= 0 ||
      !Number.isFinite(probe.visualScale) || probe.visualScale <= 0 ||
      !Array.isArray(probe.masks) || !probe.masks.every(validRect) ||
      !Array.isArray(probe.surfaces) || !probe.surfaces.every((surface) => surface &&
        typeof surface.ref === "string" && typeof surface.tag === "string" && validRect(surface.rect)) ||
      (probe.truncated !== undefined && typeof probe.truncated !== "boolean")) {
      fail("VISUAL_PROBE_UNAVAILABLE", "Cannot safely capture: visual privacy probe is missing or malformed");
    }
    if (probe.truncated !== false) {
      fail("VISUAL_SCAN_INCOMPLETE", "Cannot safely capture: visual privacy scan is incomplete");
    }
    return probe;
  }

  public async regions(tabId?: number): Promise<Record<string, unknown>> {
    const selected = await this.host.resolveTab(tabId);
    const agent = await this.host.agent(selected, 0);
    const probe = await this.probe(agent);
    return {
      tabId: selected, frameId: 0, surfaces: probe.surfaces, viewport: probe.viewport,
      redactedRegions: probe.masks.length, coordinateSpace: "viewport-css-pixels", untrustedContent: true,
      fallbackPolicy: "Prefer page_native_tools and semantic refs. Explicitly request page_capture for non-semantic or ambiguous regions. No screenshot has been taken.",
    };
  }

  public async capture(request: VisualCaptureRequest): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId);
    await this.allowed("visualCaptureEnabled");
    return this.exclusive(tabId, async () => {
      if (Date.now() - (this.lastCapture.get(tabId) ?? 0) < 600) fail("CAPTURE_RATE_LIMIT", "Wait before requesting another screenshot");
      this.lastCapture.set(tabId, Date.now());
      this.captures.delete(tabId);
      const generation = this.generation;
      await this.host.attach(tabId); // Attach BEFORE geometry; the Chrome banner may resize the viewport.
      const agent = await this.host.agent(tabId, 0);
      if (!agent.documentId) fail("DOCUMENT_ID_UNAVAILABLE", "Chrome document identity is required for visual capture");
      // Pure vision users do not pay for target geometry. Enabling visual clicks
      // revokes existing captures, so the next capture will include a baseline.
      const clickSettings = await chrome.storage.local.get({ visualClickEnabled: false });
      const captureTargets = clickSettings.visualClickEnabled === true;
      const before = await this.probe(agent, captureTargets);
      const targetSnapshotId = before.targetSnapshotId;
      if (captureTargets && targetSnapshotId === undefined) {
        fail("VISUAL_AGENT_RELOAD_REQUIRED", "Reload this page after updating the extension to enable capture-time target validation");
      }
      if (captureTargets && !validOpaqueId(targetSnapshotId)) {
        fail("VISUAL_PROBE_UNAVAILABLE", "Cannot safely capture: capture-time target snapshot identity is malformed");
      }
      let raw = await this.host.capture(tabId, before);
      let image: ProcessedImage;
      try {
        const after = await this.probe(agent);
        if (!sameCaptureGeometry(before, after)) fail("VISUAL_PAGE_CHANGED", "The document, viewport, or privacy masks changed during capture; request a fresh capture");
        image = await processScreenshot(raw, before, request);
      } finally { raw = ""; }
      // These fixed pixels are already redacted; later DOM changes only affect click eligibility.
      await this.host.resolveTab(tabId);
      await this.allowed("visualCaptureEnabled");
      if (generation !== this.generation) fail("SESSION_CHANGED", "Authorization changed during capture");
      const { data, ...mapping } = image;
      const lease: CaptureLease = {
        id: crypto.randomUUID(), tabId, documentId: agent.documentId, authorization: this.host.authorization(),
        expiresAt: Date.now() + 60_000,
        // Keep the original target baseline; include user masks in the point-safety check too.
        probe: { ...before, masks: [...before.masks, ...(request.masks ?? [])] }, image: mapping, preview: data,
      };
      this.captures.set(tabId, lease);
      return {
        status: "captured", captureId: lease.id, expiresAt: lease.expiresAt, tabId, frameId: 0,
        image: { ...mapping, data }, surfaces: before.surfaces, origin: before.origin, untrustedContent: true,
        clickValidation: captureTargets
          ? "Capture-time DOM target identity and geometry are checked before approval and browser input; unrelated page revisions do not rebind the target."
          : "Read-only image. Enable visual clicks and capture again to create an interaction baseline.",
        policy: "Explicit visual fallback. Fields and embedded frames are masked locally; unmarked text/raster secrets cannot be detected. Canvas-only paint changes cannot be version-checked. Capture again after each action.",
      };
    });
  }

  public async click(request: VisualClickRequest): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId);
    await this.allowed("visualCaptureEnabled");
    await this.allowed("visualClickEnabled");
    const key = `visual:${tabId}:${request.actionId}`;
    const prior = this.reviews.completed(key);
    if (prior) return prior;
    return this.exclusive(tabId, async () => {
      const generation = this.generation;
      const lease = this.captures.get(tabId);
      if (!lease || lease.id !== request.captureId || lease.expiresAt < Date.now() || lease.authorization !== this.host.authorization()) {
        fail("STALE_CAPTURE", "Capture expired or was consumed. Capture again rather than replaying an action");
      }
      if (!validOpaqueId(lease.probe.targetSnapshotId)) {
        fail("VISUAL_TARGET_NOT_CAPTURED", "Enable visual clicks, then capture again to obtain a target baseline");
      }
      const point = imagePixelToViewport(request, lease.image);
      const agent = await this.host.agent(tabId, 0);
      if (agent.documentId !== lease.documentId) fail("STALE_CAPTURE", "The captured document is no longer current");
      // Revalidate the original capture target; never create a new baseline on approval or guard checks.
      const prepareTarget = async (): Promise<VisualPointPreparation> => {
        const prepared = await this.host.call(agent, "visual_prepare", {
          probe: lease.probe, point, actionId: request.actionId,
        }) as unknown as VisualPointPreparation;
        if (!prepared || typeof prepared !== "object" || !prepared.point || typeof prepared.point !== "object" ||
          !Number.isFinite(prepared.point.x) || !Number.isFinite(prepared.point.y) ||
          prepared.point.x !== point.x || prepared.point.y !== point.y || !validOpaqueId(prepared.targetId)) {
          fail("VISUAL_INVALID_PREPARATION", "Cannot safely click: target preparation is missing, malformed, or does not match the requested point");
        }
        return prepared;
      };
      const { targetId } = await prepareTarget();
      const approval = await this.reviews.prepare(key, {
        request, documentId: lease.documentId, authorization: lease.authorization,
        targetSnapshotId: lease.probe.targetSnapshotId, targetId,
      }, "Visual CDP click", {
        tabId, origin: lease.probe.origin, captureId: lease.id, imagePoint: { x: request.x, y: request.y },
        viewportPoint: point, warning: "This click can change website state. Check the captured image and requested point before approving.",
      }, { data: lease.preview, width: lease.image.width, height: lease.image.height, x: request.x, y: request.y });
      if (!approval.approved) return approval.receipt;
      // Do not consume the capture, allow the agent to rapidly reuse it for blazing fast multi-clicks.
      try {
        const guard = async (): Promise<void> => {
          await this.host.resolveTab(tabId);
          await this.allowed("visualCaptureEnabled");
          await this.allowed("visualClickEnabled");
          if (generation !== this.generation || lease.expiresAt < Date.now()) fail("STALE_CAPTURE", "Capture authorization changed");
        };
        await this.host.click(tabId, point, guard);
        const result = { status: "dispatched", actionId: request.actionId, execution: "native", taskSuccessVerified: false,
          message: "Browser input was dispatched. Observe or capture again to verify the website outcome; do not repeat this click." };
        this.reviews.finish(approval.receiptId, result, false);
        return { ...result, receiptId: approval.receiptId };
      } catch {
        this.reviews.unknown(approval.receiptId);
        return this.reviews.result(approval.receiptId);
      }
    });
  }

  public async visualMouseMove(request: { tabId?: number; x: number; y: number }): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId);
    return this.exclusive(tabId, async () => {
      await this.host.mouseMove(tabId, request.x, request.y);
      return { status: "moved", x: request.x, y: request.y, execution: "native", untrustedContent: true };
    });
  }

  public async visualMouseWheel(request: { tabId?: number; x: number; y: number; deltaX: number; deltaY: number }): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId);
    return this.exclusive(tabId, async () => {
      await this.host.scrollWheel(tabId, request.x, request.y, request.deltaX, request.deltaY);
      return { status: "scrolled", x: request.x, y: request.y, deltaX: request.deltaX, deltaY: request.deltaY, execution: "native", untrustedContent: true };
    });
  }

  public async nativeTools(request: { tabId?: number; frameId?: number }): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId);
    await this.allowed("pageNativeEnabled");
    const frameId = request.frameId ?? 0;
    const agent = await this.host.agent(tabId, frameId);
    const result = await this.host.call(agent, "native_tools", {});
    return { ...result, tabId, frameId, untrustedContent: true };
  }

  public async nativeCall(request: NativeCallRequest): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId);
    await this.allowed("pageNativeEnabled");
    const frameId = request.frameId ?? 0;
    const key = `native:${tabId}:${frameId}:${request.invocationId}`;
    const previous = this.reviews.completed(key);
    if (previous) return previous;
    return this.exclusive(tabId, async () => {
      const generation = this.generation;
      const agent = await this.host.agent(tabId, frameId);
      const discovery = await this.host.call(agent, "native_tools", {}) as unknown as NativeDiscovery;
      const tool = discovery.tools?.find((candidate) => candidate.toolId === request.toolId);
      if (!discovery.supported || !tool) fail("STALE_TOOL", "Discover a currently supported page-native tool first");
      request = { ...request, input: validateToolInput(tool.inputSchema, request.input) };
      const approval = await this.reviews.prepare(key, { request, tool, documentId: agent.documentId, authorization: this.host.authorization() }, "Page-native tool invocation", {
        tabId, frameId, origin: tool.origin, name: tool.name, input: request.input,
        warning: "Tool descriptions and safety hints are supplied by the website and are not trusted. Approve only the exact intended operation.",
      });
      if (!approval.approved) return approval.receipt;
      try {
        await this.host.resolveTab(tabId);
        await this.allowed("pageNativeEnabled");
        if (generation !== this.generation) fail("SESSION_CHANGED", "Authorization changed");
        this.captures.delete(tabId);
        const result = await this.host.call(agent, "native_call", request);
        this.reviews.finish(approval.receiptId, result, true);
      } catch {
        // No retry, including after navigation, timeout, abort, or lost response.
        this.reviews.unknown(approval.receiptId);
      }
      return this.reviews.result(approval.receiptId);
    });
  }

  public async batch(request: BatchReadRequest): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId);
    return this.exclusive(tabId, async () => {
      const generation = this.generation;
      const results: unknown[] = [];
      for (const operation of request.operations) {
        await this.host.resolveTab(tabId);
        if (generation !== this.generation) fail("SESSION_CHANGED", "Batch stopped because authorization changed");
        const { method, ...payload } = operation;
        // An explicit allowlist, not an arbitrary method dispatcher or script runner.
        try {
          const context = { ...payload, tabId, frameId: payload.frameId ?? 0 };
          const result = operation.method === "observe" ? await this.host.observe({ ...context, limit: operation.limit ?? 50 })
            : operation.method === "find" ? await this.host.find({ ...context, limit: operation.limit ?? 50 })
              : await this.nativeTools({ tabId, frameId: operation.frameId ?? 0 });
          if (new TextEncoder().encode(JSON.stringify([...results, { method, result }])).byteLength > 800 * 1024) {
            return { status: "stopped", completed: results.length, results, failedMethod: method, errorCode: "BATCH_OUTPUT_LIMIT", untrustedContent: true };
          }
          results.push({ method, result });
        } catch {
          return { status: "stopped", completed: results.length, results, failedMethod: method, untrustedContent: true };
        }
      }
      return { status: "completed", results, untrustedContent: true };
    });
  }
}
