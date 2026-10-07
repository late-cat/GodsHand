# God's Hand

God's Hand is a local MCP browser bridge. The repository includes the Phase 1
control-plane foundation, Phase 2–4 semantic observation and execution, and the
Phase 5 opt-in visual/page-native implementation (awaiting live Chrome QA).

The extension requires an explicit user action on a tab before it injects the
page agent. Observation is non-mutating. Native input and screenshots use the
extension's required Chrome debugger permission. Screenshots, visual clicks,
and WebMCP are separately disabled by default in extension options. Native
Messaging packaging and remote/cloud MCP access remain later roadmap work.

## Requirements

- Node.js 20 or newer.
- Chrome 120 or newer for the MV3 foundation. Page-native tools additionally
  require the evolving native `document.modelContext.getTools/executeTool` API
  to be exposed to isolated content scripts; older/unsupported browsers report
  `supported:false`. No experimental browser flags are changed automatically.

## Install and verify

```sh
npm ci
npm run typecheck
npm run build
```

The unpacked extension is written to `dist/extension`.

## Run the local broker

Create a high-entropy token once and keep reusing it when restarting the
broker. Changing the token makes the extension correctly reject the new broker
until you update the extension options.

```sh
export GODS_HAND_PAIRING_TOKEN="$(openssl rand -hex 24)"
export GODS_HAND_ALLOWED_ORIGINS="chrome-extension://YOUR_EXTENSION_ID"
export GODS_HAND_BRIDGE_PORT="8765"
node dist/main.js
```

Keep that shell open for broker restarts, or save the token outside the
repository (for example in `~/.config/gods-hand/pairing-token`) and export the
same value before every start. Never commit the token.

The broker writes diagnostics to stderr so its stdout remains available for
MCP stdio JSON-RPC traffic. Check local health from another terminal:

```sh
curl -fsS http://127.0.0.1:8765/healthz
```

## Load and pair the extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select `dist/extension`.
4. Copy the extension ID into `GODS_HAND_ALLOWED_ORIGINS`, then restart the
   broker if it was already running.
5. Open the extension's **Details → Extension options**.
6. Enter the same pairing token and save.
7. On a tab you want the agent to control, click the God's Hand toolbar icon.
   This creates the tab-scoped user-authorized session and injects the semantic
   page agent into available frames.

The service worker will connect to `ws://127.0.0.1:8765/bridge` and complete a
versioned hello handshake. The broker health endpoint should then report
`"connected":true`.

## MCP client configuration

Configure an MCP client to launch the built broker directly, not through
`npm`, so npm's human-readable startup output cannot enter the stdio channel:

```json
{
  "mcpServers": {
    "gods-hand": {
      "command": "node",
      "args": ["/absolute/path/to/gods-hand/dist/main.js"],
      "env": {
        "GODS_HAND_PAIRING_TOKEN": "replace-with-local-token",
        "GODS_HAND_ALLOWED_ORIGINS": "chrome-extension://YOUR_EXTENSION_ID",
        "GODS_HAND_BRIDGE_PORT": "8765"
      }
    }
  }
}
```

The broker exposes these tools:

- `bridge_health` — reads broker and connection state.
- `bridge_ping` — checks whether the paired extension answers a ping.
- `page_session_status` — reports the user-authorized tab session.
- `page_observe` — returns non-mutating semantic snapshots.
- `page_find` — searches semantic controls.
- `page_scroll` — scrolls or brings a semantic reference into view.
- `page_act` — performs typed, revision-checked actions.
- `page_wait` — waits for semantic state instead of arbitrary sleeps.
- `page_media_state` — reads audio/video mute, volume, paused, and playback-time state.
- `page_media_control` — sets media volume or ensures media is unmuted/playing.
- `page_visual_regions` — locates non-semantic surfaces without a screenshot.
- `page_capture` — returns a locally redacted/cropped JPEG as an MCP image block.
- `page_visual_click` — locally approved, capture-bound CDP point click.
- `page_native_tools` — feature-detects and discovers page-native WebMCP tools.
- `page_native_call` — requests approval and invokes an exact discovered tool once.
- `page_native_result` — reads a receipt; website output requires local sharing.
- `page_batch_read` — batches 1–3 typed observation/discovery operations.

### Agent browser routing

When this MCP server is connected and the target tab is enabled in God's Hand,
God's Hand is the mandatory browser-control provider. The host agent must use
the `page_*` tools here and must not substitute a generic/editor built-in
Browser tool. Reuse the current enabled selected tab; do not ask for a URL when
an enabled target already exists.

For a Google Form or similar form, use `page_observe` or `page_find` to locate
the controls in the current tab, then use `page_act` with `fill`, `select`, and
`click` actions for the fields and submit control. If no enabled target exists,
have the user enable the target tab in God's Hand before proceeding.

## Phase 5: visual fallback

1. Rebuild and reload `dist/extension`. Restart your MCP client using the same
   pairing token and existing launch configuration/wrapper. Do not run two brokers
   on port 8765. Reload the target page after an extension update so its isolated
   page agent is current, then authorize the tab if needed.
2. In extension options enable **Allow redacted screenshots** and save. Leave
   visual clicks and page-native tools off unless needed.
3. Prefer page-native tools when supported and approved, otherwise use semantic
   `page_observe` / `page_find`. No semantic operation silently captures pixels.
4. For a canvas/custom surface, call `page_visual_regions`. Use its desired
   surface `rect` as `crop` in `page_capture`:

   ```json
   { "reason": "non_semantic_surface", "maxWidth": 1600, "quality": 75, "annotate": true }
   ```

   Omitting `crop` captures the viewport. `crop` and optional extra `masks` are
   `{ "x": 0, "y": 0, "width": 100, "height": 100 }` rectangles in **viewport
   CSS pixels**, not page or device pixels; use actual returned geometry.
5. The MCP response contains a real `image/jpeg` image block, `captureId`, image
   dimensions and crop/scale mapping. It does not put base64 into the text block.
   Annotation labels are visual labels only—not `page_act` references.

Raw CDP PNGs stay in extension memory. Fields, contenteditable areas, marked
private regions and embedded frames are blackened before resizing/JPEG encoding.
Annotations are drawn on a worker canvas, never in the website DOM. Output is
bounded to 650 KiB of base64 within the existing 1 MiB bridge envelope. Capture
does not activate the tab; suspended tabs must be resumed manually.

Privacy scanning measures mask targets and candidate visual regions rather than
the geometry of every DOM/text node. There is no 150 ms scan deadline; annotation
overflow never blocks capture, and excessive masks merge conservatively. Capture
requires stable document/viewport and mask geometry, but unrelated DOM updates
(such as clocks) no longer invalidate a read-only image. Visual clicks use the
target-specific checks below, not global DOM revision equality. Optional shadow inspection is best-effort;
uninspectable registered custom hosts are masked rather than aborting the page.

**Privacy limitations:** this is geometry-based masking, not OCR or a guarantee
that every secret is detected. Unmarked page text, images, canvas contents and
unusual CSS painting may contain private data. Use the smallest useful crop and
extra masks, and avoid sensitive pages. Returned images are available to your
MCP client and its model. Images are not written to files by God's Hand.

### Visual actions and local review

Enable **Allow visual click requests** separately. Supply a fresh `captureId`,
unique `actionId`, and `x`/`y` measured in the returned image's original output
pixel dimensions (not a scaled-down preview). The first call returns
`approval_required` without clicking. Open **Review requests and share results**
from extension options, check the redacted image/marked point, and approve.
Repeat the exact arguments with the same action ID to dispatch once.

A capture lasts 60 seconds and is consumed on dispatch. When visual clicks are
enabled, capture also records a **page-local target baseline**: original Element
identities, rectangles, relevant attributes, ancestor identities/scroll offsets,
and sampled hit-test evidence. None of these DOM records are sent to the model.
Pure read-only capture skips this extra work; enabling clicks requires a new
capture. Ordinary observations and approval requests never reset the baseline.

At the chosen point, descendants of a button/link/role-based control resolve to
that same control. Re-rendering its SVG icon or counter is not automatically a
different target. Non-semantic surfaces retain exact element identity. The first
valid click request binds the action ID to that target and point; approval and
both pre-input guards must match the same binding. No silent retargeting occurs.

Unrelated DOM mutations, clocks and video paint updates do **not** invalidate the
click. Validation rejects navigation, changed viewport/zoom, top or target-ancestor
scrolling, replacement/removal, changed action/context attributes, disabled/inert
controls, material target movement, masked points and hit-test occlusion. Edge
drift up to 1 CSS pixel and scroll rounding up to 0.5 CSS pixel are tolerated,
always against the original capture rather than an accumulating baseline.
Ancestor growth outside the target and tooltip `aria-describedby` updates are
not treated as target movement. Hover is rechecked before mouse-down.

This is not a guarantee for every site or pixel: sampled exposure cannot prove
all partial occlusions, canvas/video contents, non-hit-testing paint overlays,
text-only changes or event-handler identity. Changes to captured action/context
attributes can still conservatively reject a geometrically stable control.
The local baseline is bounded to 8,192 eligible targets and 96 ancestor levels;
unmapped or unsupported targets fail clearly without blocking the screenshot.
DOM checks **cannot detect canvas-only repainting**. Avoid time-critical clicks
inside changing raster content. A dispatch receipt is not task success: observe
or capture to verify, and never automatically replay an uncertain action.
Cancelling Chrome's debugger attachment revokes the tab session; explicitly
authorize the tab again if you want to resume.

### Page-native tools and batching

Enable **Allow page-native WebMCP tools**, then call `page_native_tools` for the
desired frame (default 0). Only bounded, unambiguous tools belonging to that
frame's current origin/window are exposed. Browser-provided discovery is used;
there is no main-world evaluation, polyfill or arbitrary-script fallback.

`page_native_call` first creates a local approval request. Approve its exact
origin/name/input, then repeat identical arguments and the same `invocationId`.
After the callback runs, `result_withheld` means **do not call it again**: review
the output in the extension, choose **Share result**, then use
`page_native_result` with `receiptId`. Sharing is not another execution. Sensitive
keys are redacted, but free-text secrets still require local review. Tool hints
and results are untrusted, and callback return does not verify task success.

The schema interpreter accepts a bounded subset of JSON Schema. Unsupported
validation keywords (including `$ref`, `pattern`, and `format`) are rejected,
not ignored. In-memory reviews/results disappear on worker restart; a bounded
session-storage ledger prevents previously dispatched IDs from being replayed
during that browser session. Extension/browser reload clears that ledger: never
reuse operation IDs or retry an outcome you did not verify.

`page_batch_read` permits only `observe`, `find`, and `native_tools`, up to three
ordered operations with frame 0 as the default. It stops at the first error or
output limit. Batches are not atomic and cannot include clicks, scripts,
screenshots or tool execution. See [manual-testing.md](./manual-testing.md#phase-5-manual-retest)
for the visual and WebMCP retest walkthrough.

## Security boundaries

- The broker binds only to `127.0.0.1`.
- WebSocket upgrades require a configured Chrome-extension Origin and pairing
  token.
- The extension accepts only loopback `ws://` bridge URLs.
- Bridge messages are bounded, typed, versioned, and JSON-only.
- Page values are omitted unless explicitly requested and sensitive input values
  are redacted.
- No arbitrary code is evaluated and no DOM pruning or ID injection occurs.
- Page text is returned as untrusted data; it is not treated as instructions.

See [`Implementation_Roadmap.md`](./Implementation_Roadmap.md) for phase gates,
Phase 5 validation gaps, and remaining packaging/evaluation work. The page-native
adapter follows Chrome's [WebMCP imperative API documentation](https://developer.chrome.com/docs/ai/webmcp/imperative-api)
(updated 2026-09-21); runtime availability is feature-detected, not assumed.

## Browser-control upgrade: deadlines, tabs, and timed input

The 2026-10-04 implementation adds Phases 2-4 of
[`Browser_Control_Implementation_Plan.md`](./Browser_Control_Implementation_Plan.md).
Authentication, visual masking, and auto-approval were intentionally left in
the deployment's existing mode; this upgrade does not restore pairing tokens,
masks, or per-action approval prompts.

### Load the upgraded runtime

1. Run `npm run typecheck && npm run build` from this repository.
2. Reload the unpacked Chrome extension from `dist/extension` and refresh the
   intended pages so their page agents use the V3 runtime.
3. Open the toolbar popup on each desired tab and choose **Enable**. Enable is
   idempotent; it no longer accidentally toggles an enabled tab off.
4. Choose **Select** for the control target. The popup shows browser-active and
   selected control tabs separately. Switching Chrome tabs does not reroute jobs.
5. Reconnect the existing MCP integration using its current configuration. The
   tool surface now contains 24 tools. Do not start a second broker on its port.

New tools:
- `page_tabs_list`: enabled tabs and actual readiness only.
- `page_target_select`: select an enabled target without activating Chrome.
- `page_action_status`: read a durable `page_act` receipt by its original
  `actionId`, including an unknown outcome after timeout or worker restart.
- `page_key_press`: normalised native key/code/modifiers with optional hold time.
- `page_input_sequence_start/status/cancel`: local, bounded input jobs with
  timing metadata, replay refusal, and cleanup.

`page_session_status` accepts an optional `tabId`. Grant, agent readiness,
debugger attachment, suspension, selected target, and input-busy state are
separate facts. Status receipts do not claim that a website task succeeded.

### Timed gestures and melodies

Observe the current page and focus the intended surface/editor first. Confirm
its keyboard mapping; mappings below are illustrative, not a Musicca guarantee.
Submit ordered key or pointer events once, instead of making a model/tool round
trip per note. For example, this produces two held keyboard presses:

```json
{
  "sequenceId": "choose-a-new-unique-id",
  "events": [
    { "type": "keyDown", "atMs": 0, "key": "q" },
    { "type": "keyUp", "atMs": 120, "key": "q" },
    { "type": "keyDown", "atMs": 300, "key": "q" },
    { "type": "keyUp", "atMs": 420, "key": "q" }
  ]
}
```

Use an explicit `tabId` when working across tabs. `atMs` is an absolute offset
from local execution start; equal offsets support ordered chords. Pointer
coordinates are viewport CSS pixels, not scaled image coordinates. Down/up
events must balance. Limits: 128 events, 30 seconds/job, 10-second holds, one
running job/tab, and two pending jobs/tab. There are eight running-tab slots,
16 total pending slots, 256 sequence claims, and 1,024 semantic-action claims
per browser session; capacity exhaustion is explicit, not silent eviction.

Read `page_input_sequence_status` with the original `sequenceId` for completion,
dispatch-onset timing, and settled cleanup. After an ambiguous submission, read
status rather than starting a replacement ID. Cancel stops future input and
initiates independent release; it cannot undo events already dispatched.
Navigation, access revocation, and bridge disconnection stop jobs. Worker
restart never reconstructs or automatically resumes input. Existing single
mutations are refused while a sequence is queued/running on their tab.

For legacy `page_act`, use a unique `actionId`. Identical retries return the
existing receipt; conflicting arguments/context are refused. After timeout,
read `page_action_status`, including after access was revoked. A posted logical
mutation can have an unknown outcome even when the response never arrived.

Local typecheck/build, MCP schema discovery, and synthetic integration smokes
passed during implementation. The synthetic 14-note/28-event run had 2.14 ms
p95 local dispatch-onset lateness; this is not a Chrome event/audio benchmark.
Live Chrome/Musicca, platform-specific editor shortcuts, background timing, and
cross-site acceptance remain to be verified after reloading the runtime. No
automated fixture files or `npm test` were used for this upgrade.

### Native-input reliability repair (2026-10-04)

The follow-up repair addresses confirmed local defects, not a proven diagnosis
of every X failure:
- Ordinary CDP commands no longer use a rigid 1.5-second acknowledgment cutoff:
  they have a 10-second command cap within the request's absolute budget. Timed
  sequences still obey their shorter caller deadlines.
- Outstanding physical commands remain quarantined after a timeout. Cleanup and
  later input cannot overtake an unresolved key/button/text/wheel dispatch; no
  uncertain action is automatically repeated.
- Controller-owned detaches are distinguished from external takeover events.
  `page_session_status` exposes `lastDebuggerDetach`, `nativeInput`, and runtime
  `agentVersion`. External detach still revokes access; explicitly enable the
  tab before continuing. Authorized move/wheel paths can attach after a completed
  navigation; they refuse input during navigation.
- Semantic reads handle child overrides of ancestor pointer-events/visibility.
  Read-only/noneditable targets no longer advertise fill. Directional semantic
  scrolling uses a reference's nearest suitable scroll container.
- Visual clicks revalidate the original target after hover. Unknown receipts
  retain bounded failure metadata and remain readable after access revocation.
- Tool guidance distinguishes dispatch from website success and explains image
  versus viewport coordinates, native fill, and bounded scrolling.

Reload `dist/extension`, refresh target pages, and reconnect MCP to load both
the V3 page agent and updated tool instructions. Local synthetic checks passed
for these paths, including a 14-note sequence regression. Live X clicking,
rich-editor text entry, and infinite-feed behavior still need verification.
