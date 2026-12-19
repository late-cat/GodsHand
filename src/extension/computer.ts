import { notesToEvents, parseKeys, parseModifiers, type ComputerRequest } from "../input/computer.js";
import type { InputMouseButton } from "../input/events.js";
import type { DebuggerController, InputOptions } from "./debugger-controller.js";
import type { RequestContext } from "./request-context.js";

export interface ComputerHost {
  controller(): DebuggerController;
  attach(tabId: number, context: RequestContext): Promise<void>;
  exclusive<T>(tabId: number, operation: () => Promise<T>): Promise<T>;
  play(tabId: number, events: ReturnType<typeof notesToEvents>, context: RequestContext): Promise<Record<string, unknown>>;
  navigate(tabId: number, request: ComputerRequest, context: RequestContext): Promise<void>;
  dialog(tabId: number): { type: string; message: string } | undefined;
  screenshotsAllowed(): Promise<boolean>;
  focused(tabId: number, context: RequestContext): Promise<{ kind: string; name: string }>;
  /** Resolves a name or ref, scrolls it into view and returns its click point in page pixels. */
  locate(tabId: number, request: ComputerRequest, kind: "click" | "fill", context: RequestContext): Promise<{ x: number; y: number; name: string }>;
  select(tabId: number, request: ComputerRequest, context: RequestContext): Promise<string>;
  /** Waits for the page to finish talking to its server about what just happened. */
  quiet(tabId: number, since: number, limitMs?: number): Promise<void>;
  /** Where to turn the wheel to move the main part of the page, or the part at a point. */
  scrollSpot(tabId: number, sideways: boolean, at: { x: number; y: number } | undefined, context: RequestContext): Promise<{ x: number; y: number }>;
  scrollOutcome(tabId: number, context: RequestContext): Promise<Record<string, unknown>>;
  /** What a person would notice after an action, in words. */
  describe(tabId: number, context: RequestContext): Promise<Record<string, unknown>>;
  /** Tabs opened by the action that just ran, now usable. */
  openedTabs(tabId: number, since: number): Promise<{ usable: number[]; ignored: string[] }>;
  /** Remembers where the link under a click leads, to tell its page from a pop-up. */
  /** Shows the user where the agent is working. Never worth waiting or failing for. */
  ghost(tabId: number, at: { x: number; y: number } | { hidden: boolean }, words: string, click: boolean): Promise<void>;
  /** After a fill: whether the words arrived in a field, and what is in the way if not. */
  filled(tabId: number, phase: "before" | "after", text: string, context: RequestContext): Promise<{ arrived: boolean; cursorIn: string; dialog?: string }>;
  /** True when the last action left for another page, once that page is there. */
  arrived(tabId: number, since: number): Promise<boolean>;
  waitFor(tabId: number, request: ComputerRequest, context: RequestContext): Promise<Record<string, unknown>>;
  noteLink(tabId: number, at: { x: number; y: number }, context: RequestContext): Promise<void>;
}
interface Frame { scale: number; width: number; height: number; pageWidth: number }
const FRAMES_KEY = "screenshotFrames";

// Models locate targets less reliably in images larger than this.
const MAX_WIDTH = 1_280;
const MAX_HEIGHT = 960;
const MAX_IMAGE_BASE64 = 620 * 1024;
const WHEEL_TICK_PX = 100;
const SETTLE_MS = 350;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code, inputMayHaveBeenDispatched: false });
}

/** Computer-use style control of one browser tab: look at pixels, then act on them. */
export class ComputerTool {
  private readonly frames = new Map<number, Frame>();
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private recalled: Promise<void> | undefined;
  public constructor(private readonly host: ComputerHost) {}

  /** Chrome stops the worker when idle; an agent's last screenshot must outlive that. */
  public recall(): Promise<void> {
    this.recalled ??= chrome.storage.session.get({ [FRAMES_KEY]: {} }).then((stored) => {
      for (const [tabId, frame] of Object.entries(stored[FRAMES_KEY] as Record<string, Frame>)) if (!this.frames.has(Number(tabId))) this.frames.set(Number(tabId), frame);
    }).catch(() => undefined);
    return this.recalled;
  }
  private remember(): void {
    void chrome.storage.session.set({ [FRAMES_KEY]: Object.fromEntries(this.frames) }).catch(() => undefined);
  }

  /** Image pixels per page pixel, so page_read can report positions an agent can click. */
  public scale(tabId: number): number { return this.frames.get(tabId)?.scale ?? 1; }
  public forget(tabId: number): void { this.frames.delete(tabId); this.pointers.delete(tabId); this.remember(); }

  public async run(tabId: number, request: ComputerRequest, context: RequestContext): Promise<Record<string, unknown>> {
    const { action } = request;
    const options: InputOptions = { deadline: context.deadline, signal: context.signal };
    await this.recall();
    const before = this.host.controller().isAttached(tabId);
    await this.host.attach(tabId, context);
    // Chrome's "started debugging" bar slides in on the first attach and shortens the page.
    if (!before) await this.settleViewport(tabId, options);
    if (request.coordinate && (request.target !== undefined || request.ref !== undefined)) fail("INVALID_INPUT", "Use only one of target, ref and coordinate");
    if (action === "accept_dialog" || action === "dismiss_dialog") {
      const dialog = this.host.dialog(tabId) ?? fail("NO_DIALOG", "No alert or confirm box is open on this page");
      await this.host.controller().query(tabId, "Page.handleJavaScriptDialog", { accept: action === "accept_dialog", ...(request.text === undefined ? {} : { promptText: request.text }) }, options);
      await sleep(SETTLE_MS);
      return this.finish(tabId, request, { dialog }, true, context);
    }
    const open = this.host.dialog(tabId);
    if (open) fail("DIALOG_OPEN", `The page is blocked by a ${open.type} box saying "${open.message.slice(0, 150)}". Use accept_dialog or dismiss_dialog`);

    if (request.coordinate || request.start_coordinate || request.region || request.notes?.some((note) => note.coordinate)) await this.checkFrame(tabId, options);
    if (action === "screenshot") return { status: "ok", action, tabId, ...await this.look(tabId, context) };
    if (action === "zoom") {
      const [x0, y0, x1, y1] = request.region ?? fail("INVALID_INPUT", "zoom needs region");
      const from = this.toPage(tabId, [x0!, y0!]); const to = this.toPage(tabId, [x1!, y1!]);
      if (to.x - from.x < 2 || to.y - from.y < 2) fail("INVALID_INPUT", "region must be [left, top, right, bottom]");
      return { status: "ok", action, tabId, ...await this.look(tabId, context, { ...from, width: to.x - from.x, height: to.y - from.y }) };
    }
    if (action === "cursor_position") {
      const at = this.pointers.get(tabId); const scale = this.frames.get(tabId)?.scale ?? 1;
      return { status: "ok", action, tabId, coordinate: at ? [Math.round(at.x * scale), Math.round(at.y * scale)] : null };
    }
    if (action === "wait") {
      if (request.text !== undefined || request.url !== undefined) return this.finish(tabId, request, await this.host.waitFor(tabId, request, context), true, context);
      if (request.gone) fail("INVALID_INPUT", "gone needs text: the words that should disappear");
      await context.run("computer.wait", () => sleep((request.duration ?? 1) * 1_000));
      return this.finish(tabId, request, {}, true, context);
    }
    if (action === "navigate" || action === "go_back" || action === "go_forward") {
      await this.host.navigate(tabId, request, context);
      return this.finish(tabId, request, {}, true, context);
    }
    if (action === "play") {
      const notes = request.notes ?? fail("INVALID_INPUT", "play needs notes");
      const result = await this.host.play(tabId, notesToEvents(notes, (coordinate) => this.toPage(tabId, coordinate)), context);
      return this.finish(tabId, request, result, false, context);
    }
    let showByDefault = true;
    const extra: Record<string, unknown> = {};
    const began = Date.now();
    this.acted.set(tabId, began);
    await this.host.exclusive(tabId, async () => {
      if (action === "select") { extra.target = await this.host.select(tabId, request, context); return; }
      if (request.target !== undefined || request.ref !== undefined) {
        const { name, ...at } = await this.host.locate(tabId, request, action === "fill" ? "fill" : "click", context);
        extra.target = name;
        this.pointers.set(tabId, at);
      }
      showByDefault = await this.input(tabId, request, options, context);
    });
    const { usable: opened, ignored } = await this.host.openedTabs(tabId, began);
    if (ignored.length > 0) extra.popupIgnored = `${ignored.join(", ")} opened in a new tab and was not followed, because it is not this site or the clicked link. If the task needs it, ask the user to switch that tab on`;
    if (opened.length > 0) extra.openedTab = { tabId: opened[0], note: "The page opened a new tab. It is now the selected tab" };
    return this.finish(opened[0] ?? tabId, request, extra, showByDefault, context);
  }

  /** Coordinates from a picture of a differently sized page would land somewhere else. */
  private async checkFrame(tabId: number, options: InputOptions): Promise<void> {
    const frame = this.frames.get(tabId);
    if (!frame) fail("SCREENSHOT_REQUIRED", "Nothing was done: no screenshot of this tab has been taken yet, so the coordinate has no meaning. Use the attached screenshot, or call screenshot");
    const { cssVisualViewport } = await this.host.controller().query(tabId, "Page.getLayoutMetrics", undefined, options) as { cssVisualViewport: { clientWidth: number } };
    if (Math.abs(cssVisualViewport.clientWidth - frame.pageWidth) > 20) fail("SCREENSHOT_OUTDATED", "Nothing was done: the window was resized since the last screenshot. Take a new one and use its coordinates");
  }

  private async settleViewport(tabId: number, options: InputOptions): Promise<void> {
    let last = -1;
    for (let stable = 0, attempt = 0; stable < 3 && attempt < 12; attempt += 1) {
      const { cssVisualViewport } = await this.host.controller().query(tabId, "Page.getLayoutMetrics", undefined, options) as { cssVisualViewport: { clientHeight: number } };
      stable = cssVisualViewport.clientHeight === last ? stable + 1 : 0;
      last = cssVisualViewport.clientHeight;
      await sleep(80);
    }
  }

  /** Returns whether the action usually changes what is on screen. */
  private async input(tabId: number, request: ComputerRequest, options: InputOptions, context: RequestContext): Promise<boolean> {
    const controller = this.host.controller();
    const point = (): { x: number; y: number } => {
      const at = request.coordinate ? this.toPage(tabId, request.coordinate) : this.pointers.get(tabId) ?? fail("INVALID_INPUT", `${request.action} needs target, ref or coordinate`);
      this.pointers.set(tabId, at);
      return at;
    };
    const click = async (button: InputMouseButton, count: number): Promise<boolean> => {
      const at = point();
      void this.host.ghost(tabId, at, this.saying(request), true);
      await this.host.noteLink(tabId, at, context).catch(() => undefined);
      await controller.clickAt(tabId, at.x, at.y, { ...options, button, count, modifiers: parseModifiers(request.text) });
      return true;
    };
    switch (request.action) {
      case "left_click": return click("left", 1);
      case "right_click": return click("right", 1);
      case "middle_click": return click("middle", 1);
      case "double_click": return click("left", 2);
      case "triple_click": return click("left", 3);
      case "fill": {
        const at = point();
        void this.host.ghost(tabId, at, this.saying(request), true);
        const text = request.text ?? fail("INVALID_INPUT", "fill needs text");
        await controller.clickAt(tabId, at.x, at.y, { ...options, button: "left", count: 1 });
        // Something may have opened over the field. Typing then would go somewhere else, and saying "done" would be a guess.
        const named = request.target ? `"${request.target.slice(0, 60)}"` : "the field";
        const refuse = (check: { arrived: boolean; cursorIn: string; dialog?: string } | undefined, what: string): void => {
          if (!check || check.arrived) return;
          throw Object.assign(new Error(`${what}${check.dialog ? `: a dialog is open over the page, "${check.dialog}". Close it first, then fill again` : check.cursorIn ? `: the cursor is in "${check.cursorIn}"` : ""}`), { code: "FILL_NOT_APPLIED", inputMayHaveBeenDispatched: true });
        };
        refuse(await this.host.filled(tabId, "before", text, context).catch(() => undefined), `Nothing was typed, because the click did not land in ${named}`);
        await controller.replaceText(tabId, text, options);
        refuse(await this.host.filled(tabId, "after", text, context).catch(() => undefined), `The text did not arrive in ${named}, which is still empty`);
        return true;
      }
      case "mouse_move": { const at = point(); void this.host.ghost(tabId, at, "", false); await controller.mouseMove(tabId, at.x, at.y, options); return false; }
      case "left_mouse_down": { const at = point(); await controller.mouseDown(tabId, at.x, at.y, "left", options); return false; }
      case "left_mouse_up": { const at = point(); await controller.mouseUp(tabId, at.x, at.y, "left", options); return true; }
      case "left_click_drag": {
        const from = request.start_coordinate ? this.toPage(tabId, request.start_coordinate) : this.pointers.get(tabId) ?? fail("INVALID_INPUT", "left_click_drag needs start_coordinate");
        if (!request.coordinate) fail("INVALID_INPUT", "left_click_drag needs coordinate");
        void this.host.ghost(tabId, this.toPage(tabId, request.coordinate!), "Dragging", false);
        await controller.dragSmoothly(tabId, from, point(), { ...options, modifiers: parseModifiers(request.text) });
        return true;
      }
      case "scroll": {
        const named = request.target !== undefined || request.ref !== undefined;
        // Naming something without a direction means: bring it into view, which finding it has done.
        if (named && request.scroll_direction === undefined) return true;
        const given = request.coordinate || named ? point() : undefined;
        const at = await this.host.scrollSpot(tabId, ["left", "right"].includes(request.scroll_direction ?? "down"), given, context).catch(() => given ?? { x: 400, y: 400 });
        const distance = (request.scroll_amount ?? 3) * WHEEL_TICK_PX * (["up", "left"].includes(request.scroll_direction ?? "down") ? -1 : 1);
        const sideways = request.scroll_direction === "left" || request.scroll_direction === "right";
        await controller.scrollSmoothly(tabId, at.x, at.y, sideways ? distance : 0, sideways ? 0 : distance, { ...options, modifiers: parseModifiers(request.text) });
        return true;
      }
      case "type": {
        const focus = await this.host.focused(tabId, context).catch(() => undefined);
        // Typing a space or a line break here would press it, for instance submitting a form.
        if (focus?.kind === "button") fail("NOT_IN_A_FIELD", `The cursor is on "${focus.name}", not in a text field. Click a field first, or use fill with target`);
        await controller.typeKeys(tabId, request.text ?? fail("INVALID_INPUT", "type needs text"), options);
        return true;
      }
      case "key":
        for (const press of parseKeys(request.text ?? "")) {
          if (press.modifiers.length === 1 && press.modifiers[0] === (/Mac/i.test(navigator.platform) ? "Meta" : "Control") && ["t", "n", "w"].includes(press.key)) {
            fail("BROWSER_SHORTCUT", "Browser shortcuts do not reach Chrome from here. Use open_tab, close_tab, navigate, go_back or go_forward");
          }
        }
        for (const press of parseKeys(request.text ?? fail("INVALID_INPUT", "key needs text"))) await controller.key(tabId, press.key, { ...options, ...(press.modifiers.length ? { modifiers: press.modifiers } : {}) });
        return false;
      case "hold_key": {
        const [press, extra] = parseKeys(request.text ?? fail("INVALID_INPUT", "hold_key needs text"));
        if (extra) fail("INVALID_INPUT", "hold_key takes one key or shortcut; use play to overlap keys");
        await controller.key(tabId, press!.key, { ...options, holdMs: Math.min(10_000, Math.round((request.duration ?? 1) * 1_000)), ...(press!.modifiers.length ? { modifiers: press!.modifiers } : {}) });
        return false;
      }
      default: return fail("INVALID_INPUT", "Unsupported action");
    }
  }

  /** What the agent is doing, for the user watching. Typed text is left out, because it can be private. */
  private saying(request: ComputerRequest): string {
    const name = (request.target ?? "").slice(0, 40);
    const verb = request.action === "fill" ? "Filling in" : request.action === "right_click" ? "Right-clicking" : request.action === "double_click" ? "Double-clicking" : "Clicking";
    return name ? `${verb} ${name}` : verb;
  }

  private toPage(tabId: number, coordinate: number[]): { x: number; y: number } {
    const frame = this.frames.get(tabId) ?? fail("SCREENSHOT_REQUIRED", "Take a screenshot first; coordinates refer to the latest one");
    const [x, y] = coordinate as [number, number];
    if (x > frame.width || y > frame.height) fail("INVALID_INPUT", `[${x}, ${y}] is outside the ${frame.width}x${frame.height} screenshot`);
    return { x: x / frame.scale, y: y / frame.scale };
  }

  private async finish(tabId: number, request: ComputerRequest, extra: Record<string, unknown>, showByDefault: boolean, context: RequestContext): Promise<Record<string, unknown>> {
    const result = { status: "ok", action: request.action, ...extra, tabId };
    // Some editors make the model spend a whole turn opening each picture, so one is
    // sent only where words cannot stand in for it: work by coordinate, and scrolling.
    const picture = request.screenshot ?? (showByDefault && (request.coordinate !== undefined || request.action === "scroll"));
    const actedAt = this.acted.get(tabId) ?? Date.now() - 50;
    if (!picture && request.screenshot === false && request.action !== "scroll") {
      // Steps sent together: the next one must not land on a page that is on its way out.
      if (/click$|^key$|^select$/.test(request.action)) await this.host.arrived(tabId, actedAt).catch(() => false);
      return result;
    }
    await sleep(SETTLE_MS);
    if (!this.host.dialog(tabId)) await this.host.quiet(tabId, actedAt, request.action === "scroll" ? 900 : undefined);
    const dialog = this.host.dialog(tabId);
    if (dialog) return { ...result, openDialog: dialog, next: "Use accept_dialog or dismiss_dialog" };
    if (request.action === "scroll") Object.assign(result, await this.host.scrollOutcome(tabId, context).catch(() => ({})));
    if (!picture && request.screenshot === false) return result;
    if (!picture) return { ...result, now: await this.host.describe(tabId, context).catch(() => ({})) };
    // The action already happened, so a failed picture must not look like a failed action.
    try { return { ...result, ...await this.look(tabId, context) }; }
    catch (error) { return { ...result, screenshotUnavailable: error instanceof Error ? error.message.slice(0, 200) : "failed" }; }
  }

  private readonly acted = new Map<number, number>();
  private async look(tabId: number, context: RequestContext, region?: { x: number; y: number; width: number; height: number }): Promise<Record<string, unknown>> {
    if (!await this.host.screenshotsAllowed()) fail("FEATURE_DISABLED", "Screenshots are turned off in the Gods Hand extension options");
    const options: InputOptions = { deadline: context.deadline, signal: context.signal };
    const controller = this.host.controller();
    const metrics = await controller.query(tabId, "Page.getLayoutMetrics", undefined, options) as { cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } };
    const view = metrics.cssVisualViewport;
    const area = region ?? { x: 0, y: 0, width: view.clientWidth, height: view.clientHeight };
    if (area.width < 1 || area.height < 1) fail("VISUAL_CAPTURE_FAILED", "The page has no visible area to capture");
    const fit = Math.min(MAX_WIDTH / area.width, MAX_HEIGHT / area.height);
    const scale = region ? Math.min(fit, 4) : Math.min(fit, 1);
    const size = { width: Math.round(area.width * scale), height: Math.round(area.height * scale) };
    await this.host.ghost(tabId, { hidden: true }, "", false);
    const shot = await controller.query(tabId, "Page.captureScreenshot", {
      format: "png", captureBeyondViewport: false,
      clip: { x: view.pageX + area.x, y: view.pageY + area.y, width: area.width, height: area.height, scale: region ? scale : 1 },
    }, options) as { data: string };
    void this.host.ghost(tabId, { hidden: false }, "", false);
    // Chrome multiplies by the display's pixel ratio; normalise so image pixels have one known scale.
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(shot.data), (character) => character.charCodeAt(0))], { type: "image/png" }));
    const canvas = new OffscreenCanvas(size.width, size.height);
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, size.width, size.height);
    bitmap.close();
    let data = "";
    for (const quality of [0.8, 0.6, 0.4, 0.25]) {
      const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality })).arrayBuffer());
      let binary = "";
      for (let index = 0; index < bytes.length; index += 32_768) binary += String.fromCharCode(...bytes.subarray(index, index + 32_768));
      data = btoa(binary);
      if (data.length <= MAX_IMAGE_BASE64) break;
    }
    if (data.length > MAX_IMAGE_BASE64) fail("VISUAL_CAPTURE_FAILED", "The screenshot is too large to send");
    if (!region) { this.frames.set(tabId, { scale, ...size, pageWidth: view.clientWidth }); this.remember(); }
    return { image: { data, mimeType: "image/jpeg", ...size }, ...(region ? { note: "Enlarged view. Click coordinates still refer to the last full screenshot" } : {}) };
  }
}
