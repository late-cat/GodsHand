import { processScreenshot, imagePixelToViewport } from "../visual/image.js";
import type { NativeDiscovery, NativeCallRequest, VisualCaptureRequest, VisualClickRequest, VisualProbe, VisualPointPreparation, ProcessedImage, Point, Rect, BatchReadRequest } from "../phase5/types.js";
import { Phase5Reviews, type ReviewFailure } from "./reviews.js";
import { validateToolInput } from "../page-native/schema.js";
import type { RequestContext } from "./request-context.js";

export interface Phase5Agent {
  tabId: number;
  frameId: number;
  documentId: string | null;
  port: chrome.runtime.Port;
}
export interface Phase5Host {
  resolveTab(tabId?: number, context?: RequestContext): Promise<number>;
  agent(tabId: number, frameId: number, context?: RequestContext): Promise<Phase5Agent>;
  call(agent: Phase5Agent, method: "visual_probe" | "visual_prepare" | "native_tools" | "native_call", payload: unknown, context?: RequestContext): Promise<Record<string, unknown>>;
  attach(tabId: number, context?: RequestContext): Promise<void>;
  capture(tabId: number, probe: VisualProbe, context?: RequestContext): Promise<string>;
  click(tabId: number, point: Point, guard: () => Promise<void>, context?: RequestContext): Promise<void>;
  mouseMove(tabId: number, x: number, y: number, context?: RequestContext): Promise<void>;
  scrollWheel(tabId: number, x: number, y: number, deltaX: number, deltaY: number, context?: RequestContext): Promise<void>;
  observe(payload: Record<string, unknown>, context?: RequestContext): Promise<unknown>;
  find(payload: Record<string, unknown>, context?: RequestContext): Promise<unknown>;
  authorization(tabId?: number): string | null;
  inputBusy?(tabId: number): boolean;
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

function failureMetadata(error: unknown): ReviewFailure {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const stage = error instanceof Error && "stage" in error ? error.stage : undefined;
  return {
    errorCode: typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "EXTENSION_ERROR",
    ...(typeof stage === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(stage) ? { stage } : {}),
    ...(error instanceof Error && "inputMayHaveBeenDispatched" in error && typeof error.inputMayHaveBeenDispatched === "boolean" ? { inputMayHaveBeenDispatched: error.inputMayHaveBeenDispatched } : {}),
  };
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
  private readonly tabGenerations = new Map<number, number>();
  public constructor(private readonly host: Phase5Host) {}

  public revoke(tabId?: number): void {
    if (tabId === undefined) {
      this.generation++;
      this.captures.clear();
    } else this.invalidateVisual(tabId);
    this.reviews.revoke(tabId);
  }

  public invalidateVisual(tabId: number): void {
    this.tabGenerations.set(tabId, (this.tabGenerations.get(tabId) ?? 0) + 1);
    this.captures.delete(tabId);
  }

  private version(tabId: number): string { return `${this.generation}:${this.tabGenerations.get(tabId) ?? 0}`; }
  public isBusy(tabId: number): boolean { return this.busy.has(tabId); }
  public async submitInput<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
    return this.exclusive(tabId, async () => { this.invalidateVisual(tabId); return operation(); }, true);
  }

  public async semanticMutation<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
    return this.exclusive(tabId, async () => {
      this.invalidateVisual(tabId);
      return operation();
    });
  }

  private async allowed(feature: "visualCaptureEnabled" | "visualClickEnabled" | "pageNativeEnabled", context?: RequestContext): Promise<void> {
    const read = () => chrome.storage.local.get({ [feature]: false });
    const settings = context ? await context.run("feature.settings", read) : await read();
    if (settings[feature] !== true) fail("FEATURE_DISABLED", `Enable ${feature} in God's Hand extension options first`);
  }

  private async exclusive<T>(tabId: number, operation: () => Promise<T>, submittingInput = false): Promise<T> {
    if (this.busy.has(tabId) || (!submittingInput && this.host.inputBusy?.(tabId))) fail("PAGE_BUSY", "An operation or input sequence is already running on this tab");
    this.busy.add(tabId);
    try { return await operation(); }
    finally { this.busy.delete(tabId); }
  }

  private async probe(agent: Phase5Agent, captureTargets = false, context?: RequestContext): Promise<VisualProbe> {
    const result = await this.host.call(agent, "visual_probe", { captureTargets }, context);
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

  public async regions(tabId?: number, context?: RequestContext): Promise<Record<string, unknown>> {
    const selected = await this.host.resolveTab(tabId, context);
    const agent = await this.host.agent(selected, 0, context);
    const probe = await this.probe(agent, false, context);
    return {
      tabId: selected, frameId: 0, surfaces: probe.surfaces, viewport: probe.viewport,
      redactedRegions: probe.masks.length, coordinateSpace: "viewport-css-pixels", untrustedContent: true,
      fallbackPolicy: "Prefer page_native_tools and semantic refs. Explicitly request page_capture for non-semantic or ambiguous regions. No screenshot has been taken.",
    };
  }

  public async capture(request: VisualCaptureRequest, context?: RequestContext): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId, context);
    await this.allowed("visualCaptureEnabled", context);
    return this.exclusive(tabId, async () => {
      if (Date.now() - (this.lastCapture.get(tabId) ?? 0) < 600) fail("CAPTURE_RATE_LIMIT", "Wait before requesting another screenshot");
      this.lastCapture.set(tabId, Date.now());
      this.captures.delete(tabId);
      const generation = this.version(tabId);
      await this.host.attach(tabId, context); // Attach BEFORE geometry; the Chrome banner may resize the viewport.
      const agent = await this.host.agent(tabId, 0, context);
      if (!agent.documentId) fail("DOCUMENT_ID_UNAVAILABLE", "Chrome document identity is required for visual capture");
      // Pure vision users do not pay for target geometry. Enabling visual clicks
      // revokes existing captures, so the next capture will include a baseline.
      const readClickSettings = () => chrome.storage.local.get({ visualClickEnabled: false });
      const clickSettings = context ? await context.run("capture.settings", readClickSettings) : await readClickSettings();
      const captureTargets = clickSettings.visualClickEnabled === true;
      const before = await this.probe(agent, captureTargets, context);
      const targetSnapshotId = before.targetSnapshotId;
      if (captureTargets && targetSnapshotId === undefined) {
        fail("VISUAL_AGENT_RELOAD_REQUIRED", "Reload this page after updating the extension to enable capture-time target validation");
      }
      if (captureTargets && !validOpaqueId(targetSnapshotId)) {
        fail("VISUAL_PROBE_UNAVAILABLE", "Cannot safely capture: capture-time target snapshot identity is malformed");
      }
      let raw = await this.host.capture(tabId, before, context);
      let image: ProcessedImage;
      try {
        const after = await this.probe(agent, false, context);
        if (!sameCaptureGeometry(before, after)) fail("VISUAL_PAGE_CHANGED", "The document, viewport, or privacy masks changed during capture; request a fresh capture");
        image = context ? await context.run("capture.encode", () => processScreenshot(raw, before, request)) : await processScreenshot(raw, before, request);
      } finally { raw = ""; }
      // These fixed pixels are already redacted; later DOM changes only affect click eligibility.
      await this.host.resolveTab(tabId, context);
      await this.allowed("visualCaptureEnabled", context);
      if (generation !== this.version(tabId)) fail("SESSION_CHANGED", "Authorization changed during capture");
      const { data, ...mapping } = image;
      const lease: CaptureLease = {
        id: crypto.randomUUID(), tabId, documentId: agent.documentId, authorization: this.host.authorization(tabId),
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
        policy: "Explicit visual fallback. Privacy masking is disabled in this deployment. Canvas-only paint changes cannot be version-checked. Verify website outcomes separately from dispatched input.",
      };
    });
  }

  public async click(request: VisualClickRequest, context?: RequestContext): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId, context);
    await this.allowed("visualCaptureEnabled", context);
    await this.allowed("visualClickEnabled", context);
    const key = `visual:${tabId}:${request.actionId}`;
    const prior = this.reviews.completed(key);
    if (prior) return prior;
    return this.exclusive(tabId, async () => {
      const generation = this.version(tabId);
      const lease = this.captures.get(tabId);
      if (!lease || lease.id !== request.captureId || lease.expiresAt < Date.now() || lease.authorization !== this.host.authorization(tabId)) {
        fail("STALE_CAPTURE", "Capture expired or was consumed. Capture again rather than replaying an action");
      }
      if (!validOpaqueId(lease.probe.targetSnapshotId)) {
        fail("VISUAL_TARGET_NOT_CAPTURED", "Enable visual clicks, then capture again to obtain a target baseline");
      }
      const point = imagePixelToViewport(request, lease.image);
      const agent = await this.host.agent(tabId, 0, context);
      if (agent.documentId !== lease.documentId) fail("STALE_CAPTURE", "The captured document is no longer current");
      // Revalidate the original capture target; never create a new baseline on approval or guard checks.
      const prepareTarget = async (): Promise<VisualPointPreparation> => {
        const prepared = await this.host.call(agent, "visual_prepare", {
          probe: lease.probe, point, actionId: request.actionId,
        }, context) as unknown as VisualPointPreparation;
        if (!prepared || typeof prepared !== "object" || !prepared.point || typeof prepared.point !== "object" ||
          !Number.isFinite(prepared.point.x) || !Number.isFinite(prepared.point.y) ||
          prepared.point.x !== point.x || prepared.point.y !== point.y || !validOpaqueId(prepared.targetId)) {
          fail("VISUAL_INVALID_PREPARATION", "Cannot safely click: target preparation is missing, malformed, or does not match the requested point");
        }
        return prepared;
      };
      const { targetId } = await prepareTarget();
      const prepareReview = () => this.reviews.prepare(key, {
        request, documentId: lease.documentId, authorization: lease.authorization,
        targetSnapshotId: lease.probe.targetSnapshotId, targetId,
      }, "Visual CDP click", {
        tabId, origin: lease.probe.origin, captureId: lease.id, imagePoint: { x: request.x, y: request.y },
        viewportPoint: point, warning: "This click can change website state. Check the captured image and requested point before approving.",
      }, { data: lease.preview, width: lease.image.width, height: lease.image.height, x: request.x, y: request.y });
      const approval = context ? await context.run("visual.claim", prepareReview) : await prepareReview();
      if (!approval.approved) return approval.receipt;
      // Do not consume the capture, allow the agent to rapidly reuse it for blazing fast multi-clicks.
      try {
        const guard = async (): Promise<void> => {
          await this.host.resolveTab(tabId, context);
          await this.allowed("visualCaptureEnabled", context);
          await this.allowed("visualClickEnabled", context);
          if (generation !== this.version(tabId) || lease.expiresAt < Date.now()) fail("STALE_CAPTURE", "Capture authorization changed");
          // Moving the pointer may replace/reposition a target or expose an
          // overlay. Recheck the original identity, never adopt a new target.
          const fresh = await prepareTarget();
          if (fresh.targetId !== targetId) fail("VISUAL_TARGET_CHANGED", "The captured click target changed during hover");
        };
        await this.host.click(tabId, point, guard, context);
        const result = { status: "dispatched", actionId: request.actionId, execution: "native", taskSuccessVerified: false,
          message: "Browser input was dispatched. Observe or capture again to verify the website outcome; do not repeat this click." };
        this.reviews.finish(approval.receiptId, result, false);
        return { ...result, receiptId: approval.receiptId };
      } catch (error) {
        this.reviews.unknown(approval.receiptId, failureMetadata(error));
        return this.reviews.result(approval.receiptId);
      }
    });
  }

  public async visualMouseMove(request: { tabId?: number | undefined; x: number; y: number }, context?: RequestContext): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId, context);
    return this.exclusive(tabId, async () => {
      await this.host.mouseMove(tabId, request.x, request.y, context);
      return { status: "moved", x: request.x, y: request.y, execution: "native", untrustedContent: true };
    });
  }

  public async visualMouseWheel(request: { tabId?: number | undefined; x: number; y: number; deltaX: number; deltaY: number }, context?: RequestContext): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId, context);
    return this.exclusive(tabId, async () => {
      await this.host.scrollWheel(tabId, request.x, request.y, request.deltaX, request.deltaY, context);
      return { status: "scrolled", x: request.x, y: request.y, deltaX: request.deltaX, deltaY: request.deltaY, execution: "native", untrustedContent: true };
    });
  }

  public async nativeTools(request: { tabId?: number; frameId?: number }, context?: RequestContext): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId, context);
    await this.allowed("pageNativeEnabled", context);
    const frameId = request.frameId ?? 0;
    const agent = await this.host.agent(tabId, frameId, context);
    const result = await this.host.call(agent, "native_tools", {}, context);
    return { ...result, tabId, frameId, untrustedContent: true };
  }

  public async nativeCall(request: NativeCallRequest, context?: RequestContext): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId, context);
    await this.allowed("pageNativeEnabled", context);
    const frameId = request.frameId ?? 0;
    const key = `native:${tabId}:${frameId}:${request.invocationId}`;
    const previous = this.reviews.completed(key);
    if (previous) return previous;
    return this.exclusive(tabId, async () => {
      const generation = this.version(tabId);
      const agent = await this.host.agent(tabId, frameId, context);
      const discovery = await this.host.call(agent, "native_tools", {}, context) as unknown as NativeDiscovery;
      const tool = discovery.tools?.find((candidate) => candidate.toolId === request.toolId);
      if (!discovery.supported || !tool) fail("STALE_TOOL", "Discover a currently supported page-native tool first");
      request = { ...request, input: validateToolInput(tool.inputSchema, request.input) };
      const prepareReview = () => this.reviews.prepare(key, { request, tool, documentId: agent.documentId, authorization: this.host.authorization(tabId) }, "Page-native tool invocation", {
        tabId, frameId, origin: tool.origin, name: tool.name, input: request.input,
        warning: "Tool descriptions and safety hints are supplied by the website and are not trusted. Approve only the exact intended operation.",
      });
      const approval = context ? await context.run("native.claim", prepareReview) : await prepareReview();
      if (!approval.approved) return approval.receipt;
      try {
        await this.host.resolveTab(tabId, context);
        await this.allowed("pageNativeEnabled", context);
        if (generation !== this.version(tabId)) fail("SESSION_CHANGED", "Authorization changed");
        this.captures.delete(tabId);
        const result = await this.host.call(agent, "native_call", request, context);
        this.reviews.finish(approval.receiptId, result, true);
      } catch (error) {
        // No retry, including after navigation, timeout, abort, or lost response.
        this.reviews.unknown(approval.receiptId, failureMetadata(error));
        return this.reviews.result(approval.receiptId);
      }
      return this.reviews.result(approval.receiptId);
    });
  }

  public async batch(request: BatchReadRequest, context?: RequestContext): Promise<Record<string, unknown>> {
    const tabId = await this.host.resolveTab(request.tabId, context);
    return this.exclusive(tabId, async () => {
      const generation = this.version(tabId);
      const results: unknown[] = [];
      for (const operation of request.operations) {
        await this.host.resolveTab(tabId, context);
        if (generation !== this.version(tabId)) fail("SESSION_CHANGED", "Batch stopped because authorization changed");
        const { method, ...payload } = operation;
        // An explicit allowlist, not an arbitrary method dispatcher or script runner.
        try {
          const frameContext = { ...payload, tabId, frameId: payload.frameId ?? 0 };
          const result = operation.method === "observe" ? await this.host.observe({ ...frameContext, limit: operation.limit ?? 50 }, context)
            : operation.method === "find" ? await this.host.find({ ...frameContext, limit: operation.limit ?? 50 }, context)
              : await this.nativeTools({ tabId, frameId: operation.frameId ?? 0 }, context);
          if (new TextEncoder().encode(JSON.stringify([...results, { method, result }])).byteLength > 800 * 1024) {
            return { status: "stopped", completed: results.length, results, failedMethod: method, errorCode: "BATCH_OUTPUT_LIMIT", untrustedContent: true };
          }
          results.push({ method, result });
        } catch (error) {
          return { status: "stopped", completed: results.length, results, failedMethod: method, ...failureMetadata(error), untrustedContent: true };
        }
      }
      return { status: "completed", results, untrustedContent: true };
    });
  }
}
