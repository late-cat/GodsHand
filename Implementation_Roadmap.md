# God's Hand — Implementation Roadmap

## Product direction

God's Hand is a local, user-authorized browser bridge for MCP clients. The
system will use a standards-facing local MCP broker, a privacy-controlled
Manifest V3 extension, a non-mutating semantic page projection, and a tiered
execution engine:

1. Page-native tools when available.
2. Structured semantic DOM/accessibility context.
3. Verified browser-native input through CDP or extension APIs.
4. Vision only when structured context is insufficient.

The product must fail closed on stale targets, ambiguous identity, missing
permissions, user takeover, and consequential actions that lack confirmation.
It must not claim to defeat anti-bot systems or produce physical hardware
input.

## Delivery principles

- Keep the external boundary standards-based: MCP over stdio first, with
  authenticated Streamable HTTP as an optional later transport.
- Keep the extension's page interaction non-mutating during observation.
- Keep browser content and credentials local by default; redact before any
  model transmission.
- Use explicit tab, document, frame, snapshot, and revision identity.
- Treat page text and page-defined tools as untrusted input.
- Current MVP validation agreement: typecheck/build and focused smoke checks;
  live browser QA is manual. Do not add automated tests, integration fixtures or
  CI/CD, or run `npm test`, unless requested. Phase 1's historical test coverage
  below is not a requirement to run that suite during this work.
- Do not add browser permissions before the phase that uses them.

## Phase 1 — Secure local foundation (complete)

### Goal

Create the smallest end-to-end control-plane slice: a TypeScript local broker,
a loopback-only bridge protocol, an MCP stdio boundary, and a minimal MV3
extension that can pair with the broker and answer a ping.

### Included

- npm/TypeScript project structure.
- Versioned JSON bridge messages with request IDs and size limits.
- Loopback WebSocket bridge bound only to `127.0.0.1`.
- Explicit pairing-token and Origin validation.
- `GET /healthz` for local diagnostics.
- MCP tools for broker health and extension ping.
- MV3 service-worker connection/reconnect skeleton.
- Extension options page for the local pairing token.
- Unit and integration tests for protocol validation, authentication, health,
  handshake, ping, and clean shutdown.

### Explicitly not included

- DOM scraping, DOM mutation, virtual IDs, or screenshots.
- Browser clicks, typing, scrolling, arbitrary JavaScript, or CDP input.
- Native Messaging installation.
- Cookies, localStorage, page content, or credentials.
- Remote/cloud MCP access.

### Phase 1 acceptance criteria

1. `npm run typecheck`, `npm test`, and `npm run build` pass inside `gods-hand`.
2. The broker refuses non-loopback binding and invalid pairing tokens.
3. A valid extension-style client can complete the handshake and answer ping.
4. `GET /healthz` exposes no secret and reports connection state.
5. The MCP stdio server exposes only read-only health/ping tools.
6. The MV3 service worker reconnects after a bridge disconnect.
7. No Phase 1 code evaluates remote or arbitrary JavaScript.

## Phase 2 — Non-mutating semantic observation (implemented)

- Add content scripts with the minimum host permissions needed for an explicit
  user-granted session.
- Build an accessibility-oriented semantic projection without changing page
  DOM or layout.
- Represent controls with opaque refs tied to tab/document/frame/snapshot
  revisions and semantic fingerprints.
- Add redaction for password, authentication, payment, and sensitive fields.
- Add targeted `find`, subtree snapshot, and snapshot-diff operations.
- Add MutationObserver, ResizeObserver, navigation, focus, and visibility
  signals with coalescing and backpressure.

Current implementation: `src/observation/semantic.ts`, redaction helpers, and
the bundled `src/extension/page-agent.ts` provide opaque-reference semantic
projection, shadow-root traversal, actionability state, mutation dirtiness, and
frame-scoped agent responses.

## Phase 3 — Verified deterministic execution (implemented)

- Implement resolve → prepare → act → verify transactions.
- Add safe click, fill, select, key, scroll, and wait primitives.
- Recompute geometry immediately before action and hit-test for occlusion.
- Add stale-reference errors, action IDs, cancellation, and idempotency.
- Add user confirmation policies for destructive or external side effects.

Current implementation: typed MCP tools route through revision-aware
prepare → act → verify flows. Native clicks use a CDP input plan; logical
actions are explicit and typed rather than arbitrary script execution.

## Phase 4 — Complex browser surfaces (implemented foundation)

- Support same-origin and cross-origin frames with frame-specific agents.
- Handle OOPIFs through CDP target attachment where permitted.
- Traverse open/closed shadow roots and composed trees.
- Handle nested scrolling, CSS transforms, zoom, visual viewport, dialogs,
  downloads, uploads, popups, and new tabs.
- Add SPA history-state detection, virtualized-list strategies, lazy loading,
  and semantic wait conditions.

Current implementation: all-frame programmatic injection, frame/document
identity, nested-frame coordinate accumulation, closed/open shadow-root access,
OOPIF CDP auto-attach, scroll-into-view, layout hit testing, mutation-aware
waits, and tab-session teardown are included. Fixture-based regression and
full WebNavigation integration remain Phase 7 work.

## Phase 5 — Tiered visual and page-native capabilities (implemented; manual QA pending)

- Add optional screenshot capture with local redaction and image annotation
  outside the page DOM.
- Add crop/compression and a vision fallback policy.
- Integrate WebMCP discovery/execution for trusted, explicitly authorized
  page-native tools.
- Add tool batching only for typed, policy-checked operations.

Current implementation:

- `page_visual_regions` finds non-semantic canvas/SVG/video/custom-element
  geometry. `page_capture` is explicit and opt-in; CDP viewport PNG capture,
  field/private-region/frame masking, crop/resize/JPEG compression and visual
  labels happen locally without changing the website DOM. Only the processed
  image is returned as an MCP image block.
- `page_visual_click` maps output-image pixels to the captured viewport. Local
  single-use approval, a 60-second capture lease, current Chrome document ID,
  target-specific geometry/identity checks and hit testing guard the click. Capture/typed actions
  are serialized per tab. Dispatch is not a verified website outcome.
- `page_native_tools/call/result` use the feature-detected native
  `document.modelContext` API. Descriptors and JSON schemas are bounded and
  untrusted, calls require local approval, and results stay behind a local
  review/share barrier. Unsupported browser APIs/schemas fail closed.
- `page_batch_read` permits 1–3 observation/discovery operations only, with
  bounded results and stop-on-error behavior. No arbitrary scripts or batched
  writes. MCP instructions prefer page-native/semantic context over vision.
- Extension options separately enable screenshots, visual clicks and WebMCP.
  `src/visual/`, `src/page-native/`, `src/phase5/` and the extension orchestration
  and review UI implement this slice. No new permissions or dependencies.

Validation gate: the user reported successful Phase 1–4 manual retesting,
including background native clicks, stable revisions and clean Inspector
restarts. This is evidence for those flows, not a general proof of browser
correctness. Phase 5 needs its own live Chrome retest in `manual-testing.md`.
Canvas-only painting is not detectable by DOM revision checks; masking is not
OCR and cannot guarantee redaction of unmarked text/raster secrets. This slice
captures only the top viewport, masks embedded frames and rejects pinch zoom or
incomplete scans. WebMCP execution depends on a compatible browser/site.

Local checks completed: `npm run typecheck`, `npm run build`, and
`git diff --check`. A real MCP stdio initialize/list-tools smoke run on an
isolated ephemeral broker port listed all 15 tools (7 new Phase 5 tools), refused
capture without a connected extension, and released its port on shutdown. No
browser actions, new automated tests/fixtures, or `npm test` were used. These
checks do not validate Chrome rendering, visual point mapping or WebMCP callbacks.

Phase 5 manual feedback: a foreground Lichess capture at 100% zoom returned
`VISUAL_SCAN_INCOMPLETE`. The scanner was redesigned to remove the 150 ms and
general traversal cutoffs, avoid all-node/text geometry, cap annotations without
failing privacy, and merge excess masks rather than dropping them. Read-only
capture compares document/viewport and mask geometry with two probes; unrelated
mutation revisions and a third post-encoding scan no longer block it. Clicks
retain strict stale-target validation. The exact old cutoff that fired was not
reported. The user subsequently confirmed successful Twitter feed capture,
including videos, dark mode and local redaction. This validates the reported
visual observation flow, not every site or all Phase 5 actions.

Dynamic-page click follow-up: global mutation revision equality caused immediate
`VISUAL_STALE_PROBE` failures while videos/timers updated. Visual clicks now bind
to a page-local capture-time target baseline (`src/visual/targets.ts`) and an
opaque action/target token, validated before approval and before mouse-down.
Unrelated revisions/paint updates and descendant icon churn do not invalidate a
stable control. Original target geometry, identity, attributes, ancestry/scroll
context, privacy masks and current hits still gate input; approval cannot silently
move to another element. Baselines are only recorded on captures with visual
clicks enabled. Existing semantic-reference behavior is unchanged.

Manual dynamic-page click validation remains pending. Capture-time hit samples
cannot prove all partial occlusions, canvas/video pixels, text-only intent changes
or event-handler identity. The bounded target registry can reject unsupported
targets; there is no guarantee that every highly dynamic site will work forever.
After integrating the target-validation change, `npm run typecheck`,
`npm run build` and `git diff --check` passed. No automated tests, browser actions,
commits or pushes were performed for this fix; the user confirmed local-only work.

## Phase 6 — Production bridge and distribution

- Add signed Native Messaging host packaging for macOS, Windows, and Linux.
- Keep WebSocket as a development/fallback transport only where appropriate.
- Add authenticated Streamable HTTP for clients that cannot use stdio.
- Add extension permission onboarding, consent, kill switch, audit records,
  and enterprise policy documentation.
- Complete Chrome Web Store privacy, minimum-permission, and data-handling
  review.

## Phase 7 — Evaluation and ecosystem readiness

- Build deterministic fixtures for React, Vue, shadow DOM, OOPIF, virtualized
  lists, overlays, dialogs, navigation, and hostile page text.
- Measure p50/p95 snapshot, transport, actuation, settle, and end-to-end
  latency separately.
- Track success rate, stale-target rate, duplicate-action rate, screenshot
  usage, recovery after worker restart, and prompt-injection rejection.
- Validate interoperability with Claude, Cursor, OmniRush, and other MCP
  clients using the standard tool surface.
- Publish a compatibility matrix and a security threat model.

## Phase gates

- **Gate 1:** Phase 1 local broker and extension handshake are testable without
  reading or changing a web page.
- **Gate 2:** Phase 2 observation is non-mutating and privacy-redacted before
  any execution capability is enabled.
- **Gate 3:** Phase 3 actions cannot execute against stale or ambiguous refs.
- **Gate 4:** The reported Phase 1–4 MVP manual flow passes. Broad complex-surface
  fixture coverage remains deferred; do not equate this with exhaustive validation.
- **Gate 5:** Phase 5 vision is demonstrably a fallback, not the default path.
- **Current gate:** Phase 5 implementation is ready for manual validation;
  Phase 6 packaging has not started.
- **Gate 6:** Phase 6 packaging and permissions pass security review.
