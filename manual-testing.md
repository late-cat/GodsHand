# God's Hand MVP Manual Test

All commands below run inside:

```bash
cd /Users/bapi/omnirush.ai/gods-hand
```

Do not run `npm test`; this walkthrough uses only typecheck, build, health checks, and manual browser testing.

## 1. Build the current MVP

```bash
npm ci
npm run typecheck
npm run build
```

The unpacked extension will be at:

```text
gods-hand/dist/extension
```

## 2. Load the Chrome extension

1. Open Chrome.
2. Navigate to `chrome://extensions`.
3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select:

```text
/Users/bapi/omnirush.ai/gods-hand/dist/extension
```

6. Copy the extension’s 32-character ID.

## 3. Start the local broker

Open a terminal in `gods-hand` and run:

```bash
cd /Users/bapi/omnirush.ai/gods-hand

export GODS_HAND_PAIRING_TOKEN="$(openssl rand -hex 24)"
export GODS_HAND_ALLOWED_ORIGINS="chrome-extension://PASTE_EXTENSION_ID_HERE"
export GODS_HAND_BRIDGE_PORT="8765"

printf 'Pairing token: %s\n' "$GODS_HAND_PAIRING_TOKEN"
printf 'Allowed origin: %s\n' "$GODS_HAND_ALLOWED_ORIGINS"

node dist/main.js
```

Generate this token only once. On broker restart, reuse the same shell
variable/token; do not generate a new token unless you also update the token
in the extension options. A broker restart does not require re-authorizing the
tab.

Keep this terminal running.

Do not use `npm start` for MCP operation; launching `node dist/main.js` directly keeps stdout clean for MCP JSON-RPC.

## 4. Pair the extension

1. In `chrome://extensions`, open the extension’s **Details** page.
2. Open **Extension options**.
3. Confirm the broker URL is:

```text
ws://127.0.0.1:8765/bridge
```

4. Paste the printed pairing token.
5. Click **Save settings**.

Verify pairing from another terminal:

```bash
curl -fsS http://127.0.0.1:8765/healthz
```

Expected output includes:

```json
{
  "service": "gods-hand-broker",
  "connected": true,
  "clientType": "extension"
}
```

If `connected` is `false`, check:

- extension ID spelling;
- pairing token;
- broker terminal errors;
- that Chrome has not reloaded the extension and changed its ID;
- `chrome://extensions` → **Service worker** → **Inspect**.

## 5. Authorize a browser tab

Open this safe public test page:

```text
https://the-internet.herokuapp.com/add_remove_elements/
```

Click the **God's Hand** toolbar icon once.

This enables the tab-scoped browser session and injects the page agent into available frames. The extension requires the Chrome debugger permission for native CDP clicks; Chrome may show a debugger-attached warning while it is active.

Clicking the toolbar icon again disables the session.

## 6. Invoke MCP tools with MCP Inspector

Stop the manually started broker with `Ctrl+C` first. The Inspector will launch its own broker process; two brokers cannot share port `8765`.

In the same terminal, with the environment variables still set, run:

```bash
npx @modelcontextprotocol/inspector node dist/main.js
```

The Inspector UI will open in a browser tab.

Use these tools in order:

### A. `page_session_status`

Expected:

```json
{
  "enabled": true,
  "tabId": 123,
  "agentCount": 1,
  "bridgeConnected": true
}
```

### B. `page_observe`

Use arguments:

```json
{
  "limit": 20,
  "includeOffscreen": false
}
```

Look for a node whose accessible name is:

```text
Add Element
```

Record:

- `snapshot.snapshotId`
- `snapshot.revision`
- that node’s `ref`
- its `frame.frameId`

### C. `page_act`

Call `page_act` with the values returned by `page_observe`:

```json
{
  "actionId": "manual-add-element-001",
  "ref": "REPLACE_WITH_ADD_ELEMENT_REF",
  "kind": "click",
  "inputMode": "native",
  "snapshotId": "REPLACE_WITH_SNAPSHOT_ID",
  "revision": 7,
  "expected": {
    "kind": "text",
    "value": "Delete"
  }
}
```

Replace `7` with the numeric `snapshot.revision` returned by your own
`page_observe` call. Re-observe if the page changes; do not hard-code a
revision from an earlier run.

The successful result should contain:

```json
{
  "status": "ok",
  "action": {
    "execution": "native",
    "status": "ok"
  }
}
```

The page should visibly add a **Delete** button. Chrome may display its debugger-attached notification while the CDP click is active.

## 7. Optional command-line observation

Instead of the Inspector UI, you can call a simple read-only tool from the terminal:

```bash
npx @modelcontextprotocol/inspector \
  --cli \
  node dist/main.js \
  --method tools/call \
  --tool-name page_observe \
  --tool-arg limit=20 \
  --format json
```

Use the Inspector UI for `page_act`, since its arguments contain nested JSON and snapshot-specific references.

## Expected failure states

- `SESSION_NOT_AUTHORIZED`: click the God's Hand toolbar icon on the target tab.
- `EXTENSION_NOT_CONNECTED`: check broker health and pairing settings.
- `CDP_ATTACH_FAILED`: approve debugger permission or check Chrome enterprise policy.
- `STALE_SNAPSHOT`: run `page_observe` again and use the newest `ref`, `snapshotId`, and `revision`.
- `TARGET_OCCLUDED`: dismiss overlays or cookie banners and retry observation.

This is the complete manual MVP test path.

## Phase 5 manual retest

The reported Phase 1–4 retest passed. The steps below are **new, unverified live
browser acceptance checks**, not claims that Chrome capture/WebMCP already work
in your environment. No fixtures, automated test suites or `npm test` are needed.

### A. Reload without changing your working integration

1. Inside `gods-hand`, run `npm run typecheck && npm run build`.
2. Reload the unpacked extension at `gods-hand/dist/extension`.
3. Restart your OmniRush MCP integration using the same wrapper and pairing
   token. Alternatively use Inspector, but never run both brokers on port 8765.
4. Reload the target page after the extension update to replace its old isolated
   page agent. Authorize the tab with the toolbar icon if needed.
5. Confirm `page_session_status` and `bridge_ping`. Status now includes a
   `phase5` object; all three feature flags should initially be false.
6. Confirm `page_observe` still returns semantic snapshots only. It must not
   return image blocks or automatically capture anything.
7. Try `page_capture` with `{"reason":"verification"}` before enabling it:
   expect `FEATURE_DISABLED` and no screenshot.

### B. Read a non-semantic board without modifying the website

Use a Lichess analysis/board-editor page with a static position, rather than a
live moving/clock-updating game, for the first check. Leave accessibility/blind
mode unchanged. No website-specific board parsing is implemented.

1. In extension options enable **Allow redacted screenshots**, then save. Leave
   visual clicks and page-native tools off for this read-only check.
2. Keep Inspector/OmniRush in front and the authorized page backgrounded.
3. Call `page_visual_regions` with `{}`. Expect geometry for sufficiently large
   non-semantic surfaces, including a visible `cg-board` when present. This call
   takes no screenshot; its `ref` is a visual annotation label only.
4. Request an initial viewport image:

   ```json
   { "reason": "non_semantic_surface", "maxWidth": 1600, "quality": 75, "annotate": true }
   ```

   Expected: an MCP **image/jpeg image block**, plus text metadata containing
   `captureId`, `expiresAt`, `image.width/height`, `image.crop` and scale mapping.
   You should see the board without any DOM/accessibility-mode changes. The tab
   should not be brought forward by the extension.
5. To narrow the image, copy the desired surface's `rect` from that capture's
   `surfaces` into a new capture's `crop`. Alternatively call
   `page_visual_regions` again. The first CDP attachment can resize the viewport
   through Chrome's debugger banner; do not reuse pre-attachment crop geometry.
6. The crop is in **viewport CSS pixels**. The returned JPEG may be scaled or
   compressed; action points use the JPEG's original output pixels instead.
7. Inspect only harmless test content: fields/contenteditable areas, marked
   private regions and embedded frames should be black. To check an extra mask,
   add `masks: [{x, y, width, height}]` with a known visible rectangle. Never use
   real passwords/payment data to test masking. Unmarked text/canvas secrets
   are not reliably detected.

Capture now checks document/viewport identity and privacy-mask geometry, not
every DOM mutation. An unrelated clock/text update should not block an image
when those masks stay in place. Real document, viewport or mask-geometry changes
still return `VISUAL_PAGE_CHANGED`, never an unredacted fallback. Visual clicks
now use capture-time target identity/geometry rather than global revision equality.

The privacy scan has no 150 ms cutoff or general node/depth budget. It measures
mask targets and candidate annotation surfaces, not every DOM/text node.
Annotations stop at 80 without failing capture; excessive masks merge into a
larger conservative mask instead of being dropped. Optional closed-shadow-root
inspection failures do not abort ordinary pages. Registered custom hosts that
cannot be inspected are masked conservatively, which may hide their content.

**Retest the reported Lichess failure:** reload `gods-hand/dist/extension`, then
refresh the Lichess tab so it receives the rebuilt page agent. Confirm the tab
session is authorized and screenshots are enabled, keep the tab foregrounded at
100% zoom, and repeat `page_capture` with
`{"reason":"non_semantic_surface","annotate":true}`. Check that the board is
visible and masking still works on harmless fields. Then try with an unrelated
clock/text update if available. The user subsequently reported successful
Twitter feed/video/dark-mode capture and redaction; this is not a claim of
coverage for every site or of verified visual-click behavior.

`VISUAL_SCAN_INCOMPLETE` now indicates a legacy/incomplete probe, not annotation
overflow or a short scan deadline; refresh the target after updating the
extension. Missing/malformed probes return `VISUAL_PROBE_UNAVAILABLE`. Pinch
zoom/viewport offsets and unexpected pixel dimensions still fail closed. A
suspended tab requires manual resumption. Record the returned error code, Chrome
version, zoom/DPR and whether the tab was backgrounded—do not include tokens or
raw private page data in diagnostics.

### C. Approve one visual click on a harmless target

Use the earlier **Add Element** page for this check, not a live chess game.
Semantic clicks remain preferred there; this is only to validate pixel mapping.

1. Enable **Allow visual click requests** in extension options and save.
2. Capture with `{"reason":"verification"}`. Determine the centre of **Add
   Element** in the returned image's original pixel dimensions.
3. Call `page_visual_click`, substituting the real capture ID and measured
   numeric coordinates (the numbers below are examples, not target coordinates):

   ```json
   { "captureId": "REPLACE_WITH_CAPTURE_ID", "actionId": "visual-add-001", "x": 200, "y": 120 }
   ```

4. Expect `approval_required` and no click. Open extension options → **Review
   requests and share results**. Verify the origin, redacted image and marked
   point; choose **Approve this exact operation**.
5. Before the capture's 60-second expiry, repeat **identical arguments with the
   same action ID**. Expect `status: "dispatched"`; re-observe or capture and
   verify that exactly one **Delete** button appeared.
6. Reading the receipt or repeating an already-dispatched ID must not add
   another button. A navigation, scroll, zoom or relevant page change before
   dispatch should reject the stale capture. Points in masked fields/frames
   should also be refused.
7. A timeout or `outcome_unknown` means inspect the page—not retry with a new ID.
   Canvas/video-only paint changes cannot be detected by DOM revision checks;
   no general guarantee of stale-pixel rejection is claimed.

### C2. Dynamic-page visual-click retest

This target-validation redesign still needs manual Chrome validation. Do not use
posting, payments, follows, subscriptions or other consequential controls just
to test clicking. Choose a harmless menu/tab/display toggle instead.

1. Reload the rebuilt extension at `gods-hand/dist/extension`, refresh the target
   page, and reconnect the existing MCP integration without changing its token.
   Confirm authorization and enable **Allow visual click requests** **before**
   taking a new capture. Old captures do not have target baselines.
2. On a dynamic page with an autoplaying video or changing clock, capture the
   visible harmless control. Let unrelated counters/video updates continue for
   several seconds, staying within the capture's 60-second lifetime.
3. Call `page_visual_click` with the real capture ID, a new action ID and measured
   image-pixel point. Expect `approval_required`, not an immediate global-revision
   `VISUAL_STALE_PROBE`. Approve locally, then repeat the identical request and
   verify exactly one intended action occurred. Observe the outcome; a dispatch
   receipt alone is not success.
4. Repeat for a stable button whose icon/count descendants refresh while the
   button itself remains the same. Descendant changes should not reject it merely
   because they increment the document revision. Hover tooltips attaching
   `aria-describedby` should likewise not invalidate a stable target.
5. Negative checks, each with a new capture/action ID: scroll the page; scroll
   the target's nested container; resize/zoom; navigate; or let the target move,
   disappear, be replaced, become disabled, or be covered by a dialog. Expect a
   refusal before button press, not a click on a replacement at the old point.
   Moving an unrelated sidebar/scroller must not invalidate a stationary target
   whose own ancestry and scroll offsets stay unchanged.
6. If the page naturally grows below the viewport without moving the target,
   that growth should not be treated as target movement. The original target
   rectangles allow up to 1 CSS pixel edge drift and 0.5 CSS pixel scroll rounding;
   tolerance is never accumulated by resetting the baseline.
7. Continue to check masked fields/frames and duplicate-operation behavior.
   A changed point with the same action ID must never bind a different target.

New refusals include `VISUAL_TARGET_NOT_CAPTURED`, `VISUAL_TARGET_CHANGED`,
`VISUAL_TARGET_MOVED`, `VISUAL_VIEWPORT_CHANGED`, `VISUAL_TARGET_CONTEXT_CHANGED`
and `VISUAL_TARGET_UNAVAILABLE`. `VISUAL_AGENT_RELOAD_REQUIRED` means the target
page still has an old agent. Some valid-looking controls can remain ineligible
when capture-time exposure could not be established, geometry/attributes exceed
the local bounds, or meaningful action/context attributes change. That is not
permission to bypass checks. A failure after approval/input preparation may be
reported as `outcome_unknown`; inspect the page and never automatically retry.

Capture-time hit evidence is sampled, not a proof of every screenshot pixel.
Canvas/video contents, text-only intent changes, replaced event handlers and
non-hit-testing paint overlays remain limitations. Report the actual site/target,
error code and whether it occurred before or after approval—without private
payloads, tokens or real account actions. No universal-site guarantee is claimed.

### D. Page-native WebMCP, when available

1. Enable **Allow page-native WebMCP tools** in extension options. On a compatible
   site/browser, call `page_native_tools` with `{ "frameId": 0 }`.
2. `supported:false` is the expected graceful result when the native API is not
   exposed. Do not enable arbitrary evaluation or fabricate tools to bypass it.
   Record this as an unverified WebMCP live path, not successful execution.
3. If a harmless read-only tool is actually discovered, use its exact `toolId`
   and schema-valid input:

   ```json
   { "frameId": 0, "toolId": "REPLACE_WITH_DISCOVERED_ID", "invocationId": "native-read-001", "input": {} }
   ```

   Replace `{}` with required input from that real tool's schema. Its description
   and `readOnlyHint` are untrusted: independently confirm what it does.
4. Expect `approval_required`, with no callback run. Review the origin, tool
   name and exact arguments in the extension UI. Approve, then repeat identical
   arguments with the same invocation ID.
5. Expect `result_withheld` and a `receiptId`; website result data must not yet
   appear in the MCP response. In the review page, inspect the result. Choose
   **Share result with MCP client** only if it is appropriate to disclose.
6. Call `page_native_result` with `{ "receiptId": "REPLACE_WITH_RECEIPT_ID" }`.
   Only now should `result_shared` contain the reviewed data. Discarding instead
   must keep it unavailable. Neither action executes the website callback again.
7. Verify the website outcome independently. Navigation/timeout/abort can leave
   an unknown outcome even if the website action ran; never replay it blindly.

Approvals expire after 90 seconds and are bound to exact input, document,
origin, schema/metadata and registration. Unsupported schemas are omitted.
Reviews/results live only in worker memory; consumed IDs are retained in
session storage until extension/browser reload. Use new IDs for new operations,
not as a workaround for uncertain prior execution.

### E. Bounded batching and regression spot-check

Call `page_batch_read` with:

```json
{
  "operations": [
    { "method": "observe", "frameId": 0, "limit": 10 },
    { "method": "find", "frameId": 0, "query": "Add Element", "limit": 5 }
  ]
}
```

Expect ordered read results and no image/input dispatch. More than three
operations, unknown methods, and action/script entries must be rejected. A batch
stops on the first failure or output limit; it is not an atomic snapshot.

Finally repeat the earlier semantic/native Add Element check and one Inspector
restart with the same token. Verify authorization retention, port release and
background operation. Disable the Phase 5 options and confirm visual/native
requests are blocked while semantic observation remains usable.

**Phase 6 remains paused.** Report actual image rendering/redaction, point mapping,
local approval/share behavior and native API availability before advancing.
