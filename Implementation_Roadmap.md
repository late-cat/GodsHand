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
- Add a meaningful test and a runnable smoke check for every phase.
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

## Phase 5 — Tiered visual and page-native capabilities

- Add optional screenshot capture with local redaction and image annotation
  outside the page DOM.
- Add crop/compression and a vision fallback policy.
- Integrate WebMCP discovery/execution for trusted, explicitly authorized
  page-native tools.
- Add tool batching only for typed, policy-checked operations.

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
- **Gate 4:** Phase 4 complex surfaces have fixture-based regression coverage.
- **Gate 5:** Phase 5 vision is demonstrably a fallback, not the default path.
- **Gate 6:** Phase 6 packaging and permissions pass security review.
