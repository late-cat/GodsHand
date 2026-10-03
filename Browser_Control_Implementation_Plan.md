# God's Hand: Browser Control Reliability and Performance Plan

Date: 2026-10-03
Status: Phases 2-4 implemented and locally checked; live Chrome acceptance pending.

### Implementation scope override (2026-10-04)

The user authorised Phases 2, 3, and 4 and explicitly excluded Phase 1 and findings F8/F9. The tokenless Origin-checked handshake, disabled visual masks, and unconditional auto-approval remain unchanged. The historical Phase 1 proposals below are not requirements for this implementation slice.

Verification follows the existing manual-first policy: real typecheck/build and focused inline smoke checks, without adding automated test/fixture files or running `npm test`. No live browser input or live MCP reconfiguration was performed during implementation.

## 1. Goal and scope

Turn individual browser actions into reliable, consent-scoped browser control: predictable target selection, responsive observation, timed input sequences, cancellation, and trustworthy outcomes.

Success means:
- Notepad and piano can both be authorised, identified, and selected without confusing the browser-active tab with the agent's control target.
- A 14-note melody can be submitted once and executed locally with note durations and measured cadence, rather than one model/tool round trip per note.
- Keys, chords, mouse holds, drags, hover paths, and wheel sequences have explicit state and reliable cleanup.
- Slow frames and late responses do not break an otherwise healthy bridge.
- Unrelated mutations do not invalidate an unchanged target; replaced, obscured, or changed targets are still rejected.
- Navigation, revoked consent, cancellation, and worker restart never silently resume or replay uncertain input.
- Screenshots, permissions, approvals, and documentation accurately reflect the runtime's protections.

Keep the current TypeScript, MCP stdio, loopback WebSocket, Chrome MV3, and CDP stack. Do not change the user's model, account, global settings, or MCP configuration as a performance shortcut.

Non-goals: arbitrary page evaluation, automatic access to all tabs, anti-bot evasion, physical OS input, hard-real-time audio guarantees, Cloud/browser-profile migration, and a Native Messaging rewrite. The observed 2 ms ping does not justify replacing WebSocket before measuring the slower stages.

## 2. Evidence and uncertainty

Observed during the user session:
- Broker/extension connectivity and page authorisation were separate states: a ping succeeded while no tab was authorised.
- Notepad actions failed twice with `STALE_SNAPSHOT`; a later insertion was observed in the textarea.
- Piano observation and screenshot capture eventually succeeded.
- Two C-note clicks returned dispatch receipts; the next G-note click returned `BRIDGE_TIMEOUT`. Audible output and the third click's outcome were not verified.
- The health endpoint was no longer listening during the read-only investigation. The precise stalled stage remains unknown.

Source-confirmed findings:

| ID | Finding | Main source locations |
| --- | --- | --- |
| F1 | No timed write/input batching; one action per tool round trip | `src/phase5/schemas.ts`, `src/mcp.ts` |
| F2 | Immediate down/up primitives; incomplete keyboard mapping and no held-state API | `src/extension/debugger-controller.ts` |
| F3 | One global authorised tab, global badge, toggle-based access, unspecialised detach handling | `src/extension/service-worker.ts` |
| F4 | Inner budgets can exceed outer deadlines; late replies can close the bridge | `src/timeouts.ts`, `src/bridge.ts` |
| F5 | Repeated all-frame injection, all-settled collection, and full semantic traversal | `src/extension/service-worker.ts`, `src/observation/semantic.ts` |
| F6 | Global mutation dirtiness rejects otherwise unchanged semantic targets | `src/observation/semantic.ts` |
| F7 | Broad catches lose failure-stage detail; dispatch and outcome need clearer separation | `src/extension/phase5.ts`, `src/extension/page-agent.ts` |
| F8 | Runtime, MCP descriptions, options UI, and docs disagree about approvals, masking, and capture reuse | `src/phase5/mcp.ts`, `src/extension/reviews.ts`, `src/visual/page.ts`, project docs |
| F9 | Pairing-token authentication described in docs is absent from the current handshake path | `src/main.ts`, `src/protocol.ts`, `src/bridge.ts`, `src/security.ts` |

F9 is an additional release-safety finding, not a demonstrated cause of piano latency. Current tests are historical Phase 1 tests and do not cover these control flows; some expectations also reference the older authentication contract. An increased `agentCount` can represent frames, not duplicate AI agents.

## 3. Target architecture and contracts

The LLM plans; a local executor handles timing and input state. Observation and verification occur at meaningful boundaries, not after every micro-event.

Control path: observe -> bind current targets -> review a finite input plan -> submit once -> run locally -> read progress/completion -> verify the website outcome.

Proposed public tools, subject to schema review:
- `page_tabs_list`: list only explicitly authorised contexts, with privacy-bounded metadata and readiness.
- `page_target_select`: select an already-authorised tab; selection does not grant permission or silently activate Chrome.
- Extend `page_session_status` with optional tab selection, readiness stages, epochs, build identity, and last failure/revocation reason.
- `page_input_sequence_start`, `page_input_sequence_status`, `page_input_sequence_cancel`: bounded jobs, separate execution progress from website success.
- A direct keyboard tool and compatible extensions to existing mouse/wheel tools for normalised keys and timed gestures.

Preserve existing tool names where possible. New contracts carry an explicit tab, document/frame identity, authorisation epoch, unique operation ID, and immutable input binding. Defaults are resolved and pinned before execution; they must not drift when the user switches tabs.

Initial sequence limits: at most 128 input events, 30 seconds per job, one running job per tab, and a small bounded pending queue. Reject excess work explicitly. These are initial design limits, not performance claims.

All events are typed and allowlisted. No JavaScript strings, executable callbacks, or arbitrary CDP methods are accepted. A host approval remains mandatory where required; a bounded sequence must not become a way to bypass consequential-action confirmation.

## 4. Implementation phases

### Phase 0 — Freeze contracts and instrument the real pipeline

Priority: P0. Dependencies: none. Covers F4, F7, F8.

Work:
1. Record current tool schemas and capabilities; define additive/versioned changes for the new contracts.
2. Add a broker connection epoch and an extension/page-agent build ID. Detect incompatible or legacy agents instead of relying only on a permanent V1 global marker.
3. Propagate request/job correlation through broker, worker, agent, and CDP calls.
4. Measure transport, permission/session checks, agent readiness, discovery/scan, target preparation, CDP dispatch, settle, and verification independently.
5. Preserve structured error codes and stages instead of flattening catches into generic failure. Report whether any input may already have been sent.
6. Expose readiness as separate facts: transport connected, grant valid, document current, agent ready, debugger usable, tab suspended, job busy.
7. Capture a controlled baseline for Notepad and Musicca when the bridge is available. Include cold/warm runs, foreground/background state, frame count, Chrome version, zoom, and DPR.

Diagnostics contain IDs, timings, counts, state transitions, and safe error codes only. No tokens, raw page text, screenshots, field contents, or private payloads. Keep any optional diagnostic storage outside committed project files; default to bounded in-memory metadata.

Likely files: `src/protocol.ts`, `src/bridge.ts`, `src/timeouts.ts`, `src/extension/agent-protocol.ts`, `src/extension/service-worker.ts`, `src/extension/page-agent.ts`, `scripts/copy-extension.mjs`.

Exit gate: one controlled request can be traced end to end; an injected stage delay reports its actual stage; runtime/build incompatibility is visible. Baseline data is collected, not assumed.

### Phase 1 — Restore runtime safety and honest capability descriptions

Priority: P0 release blocker. Dependencies: Phase 0 contracts. Covers F8, F9.

Work:
1. Restore authenticated pairing across broker configuration, hello schema, extension options, and handshake validation. Require the configured extension Origin plus a high-entropy private credential; retain loopback binding and size limits.
2. Keep credentials out of repository files, example values, logs, and status results. Existing private credential material must not be copied into this plan or a report.
3. Restore screenshot masks, stable viewport/scale/scroll and mask-geometry comparisons, and fresh target checks before mouse-down, including after hover.
4. Replace unconditional auto-approval with runtime-enforced policy. Review a finite, bound sequence once where policy permits; do not ask for approval between every harmless piano note. Preserve stricter per-action confirmation where required.
5. Keep page-native output behind the local review/share barrier. Unsupported WebMCP remains a normal capability result, not a request for arbitrary evaluation.
6. Replace instructions such as "assume actions succeed" with contract-accurate guidance: reuse valid context, execute bounded sequences, and verify at appropriate boundaries.
7. Choose one consistent capture-lease policy: bounded reuse for the same document and validated targets, with invalidation on relevant changes. Align code, options UI, receipts, and documentation.
8. Apply equivalent consent, document, and policy checks to semantic, visual, direct pointer/wheel, and sequence paths. Do not leave a weaker alternate tool route around the protections.

Likely files: `src/security.ts`, `src/main.ts`, `src/protocol.ts`, `src/bridge.ts`, `src/visual/page.ts`, `src/visual/targets.ts`, `src/extension/phase5.ts`, `src/extension/reviews.ts`, `src/extension/options.ts`, `extension/options.html`, `src/phase5/mcp.ts`.

Exit gate: unauthorised pairing and unapproved consequential input are refused; harmless synthetic fields/frames are masked; moved/obscured targets are refused; advertised protections match the runtime. Do not trade these protections for speed.

### Phase 2 — Repair deadlines, late responses, and operation receipts

Priority: P0 reliability. Dependencies: Phase 0. Covers F4, F7.

Work:
1. Assign one end-to-end request budget. Pass remaining budgets to injection, agent readiness, preparation, CDP calls, and verification rather than starting unrelated full-duration timers at each stage.
2. Bound CDP attach/send operations and propagate cancellation where supported. A timeout cannot reverse browser input that already occurred.
3. Retain bounded tombstones for known expired request IDs, scoped to the connection epoch. Handle matching late replies without disconnecting the bridge; still reject truly unsolicited, malformed, or mismatched responses.
4. Bind outbound responses to the originating socket/connection epoch. A result from an old connection must not be sent over a newly connected socket.
5. Introduce explicit lifecycle states: queued, preparing, running, completed, cancelled, failed-before-input, and outcome-unknown. Store progress separately from website verification.
6. Claim operation IDs before dispatch. Bind IDs to immutable inputs and context; repeated IDs with different inputs are errors. Status reads never execute input.
7. Persist a bounded metadata-only consumed-operation ledger across worker restarts. If a crash occurs after input but before receipt persistence, report unknown; do not promise exactly-once execution or automatically resume.
8. Manage record/ledger capacity explicitly so sustained usage does not unexpectedly hit the existing review limit. Retire records only under an epoch/retention policy that cannot permit an old operation to run again.
9. Return a job receipt promptly for sequences; progress/status and cancellation are separate calls, not one long blocking MCP request.

Likely files: `src/timeouts.ts`, `src/bridge.ts`, `src/protocol.ts`, `src/extension/service-worker.ts`, `src/extension/debugger-controller.ts`, `src/extension/reviews.ts`, plus a small shared deadline/receipt module if needed.

Exit gate: a late read response does not disconnect the bridge; a stalled stage is identified; cancelled or uncertain input is not replayed; restarted workers retain consumed-operation identity.

### Phase 3 — Make authorisation and selection explicit per tab

Priority: P0 correctness. Dependencies: Phases 0 and 2 contracts. Covers F3.

Work:
1. Replace the single mutable session with a registry keyed by tab, grant/session epoch, origin, and current document. Maintain selected control tab independently of Chrome's active tab.
2. Add authorised-context listing and explicit target selection. An ungranted tab requires the user's extension gesture; selecting a target does not create consent or reveal all browser tabs.
3. Replace ambiguous toolbar toggling with idempotent enable/disable controls and clear status. Use tab-specific badge/title state; remove the global ON indication.
4. Restore state once at worker initialisation and then apply serialized transitions. Do not rehydrate storage over current in-memory changes on every action.
5. Distinguish expected programmatic debugger detaches from user cancellation, target closure, and other failures. Revoke or invalidate only the affected context; keep user takeover fail-closed.
6. Observe tab activation for status only. Ordinary activation changes must not silently reroute an in-flight task or revoke another tab's consent.
7. Update document identity on navigation; invalidate old targets/jobs before new input. Cross-origin navigation or lost permission requires renewed access. Persisted preferences alone must not resurrect a browser grant after restart.
8. Validate agent ports against authorised tab/frame/document contexts. Wait for a completed ready handshake, not merely a connected port. Remove obsolete document agents, including lifecycle/BFCache cases, without treating frame count as an AI-agent count.
9. Expose grant, agent, debugger, suspension, and failure states separately. Inaccessible or frozen tabs return actionable errors without automatically activating or resuming them.
10. Keep the current minimum permissions unless a required lifecycle API genuinely needs another permission; document and obtain approval for that change first.

Likely files: `src/extension/service-worker.ts`, `src/extension/agent-protocol.ts`, `src/extension/page-agent.ts`, `src/mcp.ts`, `src/protocol.ts`, `extension/manifest.json`, extension UI/build files; introduce a focused `src/extension/session-manager.ts` if useful.

Exit gate: switching browser-active tabs never changes the pinned control target; selecting either authorised tab works; double-enabling does not disable it; status/badges match the actual grant; revoking one tab does not revoke others.

### Phase 4 — Add stateful input and the timed local executor

Priority: P1 core capability. Dependencies: Phases 1-3. Covers F1, F2, F7.

Work:
1. Define strict event schemas for key down/up, mouse move/down/up, and wheel input. Normalise `key`, `code`, platform virtual key codes, modifiers, text, repeat, button state, and coordinate space. Do not accept arbitrary CDP commands.
2. Separate semantic fill from character/key input: filling must have consistent replacement semantics; games and instruments need genuine browser key events rather than `Input.insertText`. Preserve logical mode as an explicit compatibility choice, not a claim of native input.
3. Track held keys/buttons per job and tab. Support overlap for chords, controlled hold durations, and mouse paths with buttons held during dragging.
4. Build the bounded start/status/cancel job runner. Use one ordered queue per tab, keep cancellation responsive, and reject overload with structured capacity errors. Parallel independent tool calls are not a timing solution.
5. Bind focus, targets, tab/document, approval, and epoch before execution. Resolve live keyboard mappings or capture-bound targets; never hard-code coordinates or refs from this conversation.
6. Schedule using a local monotonic clock and absolute offsets. Await event dispatch, measure actual dispatch/receipt times, and avoid drift from repeated relative sleeps.
7. Set a maximum lateness policy. If timing is materially missed, stop/report the job; do not emit a burst of overdue keydowns to catch up. Keep cleanup keyups/releases prioritised.
8. Validate only the relevant target/context before input, with a fresh check after hover where needed. Stop at changes requiring new observation rather than silently retargeting.
9. Use bounded deterministic interpolation for hover/drag paths and wheel gestures. This is functional interaction support, not anti-bot impersonation.
10. On cancel, revocation, navigation, or error, stop new input and attempt to release held keys/buttons while the target is valid. Record cleanup failures. On worker/connection loss, mark uncertain jobs stopped/unknown rather than automatically resuming them.
11. Maintain short-lived jobs in the worker with lifecycle monitoring. Do not rely on background-tab animation frames or a timer promise as a hard-real-time guarantee. If measured Chrome throttling makes the target unreliable, report that limitation before expanding the executor architecture.
12. Preserve current single-action APIs as wrappers over the same primitives, so fixes apply to ordinary clicks and typing as well as sequences.

Likely files: `src/extension/debugger-controller.ts`, `src/extension/service-worker.ts`, `src/extension/phase5.ts`, `src/phase5/types.ts`, `src/phase5/schemas.ts`, `src/phase5/mcp.ts`, `src/mcp.ts`, `src/protocol.ts`; proposed focused modules `src/input/keymap.ts` and `src/extension/input-runner.ts`.

Piano milestone: first a controlled keyboard fixture, then Musicca. Submit the 14-note opening once with explicit onset offsets and durations. Verify event delivery and the site's note response separately. A dispatch/completion receipt alone is not proof of audible music.

Exit gate: ordered sequences run without model turns between events; chords overlap correctly; dragging preserves held-button state; cancellation stops promptly and releases input; old contexts and duplicate operations cannot dispatch again.

### Phase 5 — Make observation and validation targeted, not fragile

Priority: P1 performance/correctness. Dependencies: Phases 0-3; coordinate with Phase 4's target contract. Covers F5, F6, F8.

Work:
1. Reuse agents keyed by current Chrome document identity and readiness. Inject only missing/stale agents in the requested frame. Preserve explicit recovery after extension updates.
2. Make top-frame observation the efficient normal path in the new contract; expose all-frame collection explicitly and document any legacy-default compatibility change.
3. Collect frame results under one overall deadline and return successes with per-frame error metadata. One unresponsive advertisement frame must not hold up the ready top frame.
4. Build a privacy-preserving incremental semantic index, coalesce mutations, and avoid unnecessary geometry/style reads. Filtering/limits should reduce work where possible, not merely truncate the final response after a full traversal.
5. Bound scan work and report incomplete results explicitly. Privacy masking must remain conservative if a capture scan cannot complete safely; never silently drop masks to meet a time budget.
6. Add document-scoped semantic target leases bound to element identity, relevant meaning, enabled/visible state, current geometry, and hit testing. Reuse the existing visual target concepts where appropriate without a broad rewrite.
7. Distinguish unrelated mutations from relevant target changes. Validate current accessible meaning/context as well as identity; do not reuse a button that changed purpose just because its DOM element survived.
8. Fix snapshot dirtiness semantics so diagnostics distinguish historical changes from a snapshot already invalidated after capture. Keep strict document/epoch rejection; removing all revision guards is not the fix.
9. Preserve original visual target bindings across bounded capture reuse. Recheck viewport mapping, scroll/zoom, target position, occlusion, and consent immediately before input; do not silently update the baseline to a replacement target.
10. Observe at sequence start/end and relevant layout/state boundaries. Do not screenshot every key event, and do not claim that a DOM lease detects canvas-only repainting.

Likely files: `src/observation/semantic.ts`, `src/observation/types.ts`, `src/extension/page-agent.ts`, `src/extension/service-worker.ts`, `src/visual/page.ts`, `src/visual/targets.ts`, `src/extension/phase5.ts`.

Exit gate: stable Notepad targets survive unrelated timers/ad mutations; changed or covered targets are refused; top-frame observation survives a hung child frame; warm-path measurements demonstrate less discovery/scan work without privacy or correctness regressions.

### Phase 6 — Validate, integrate, and document the actual product

Priority: release gate. Dependencies: all previous phases.

Verification policy: this plan proposes regression tests and fixtures but does not add or run them. The repository currently uses manual-first validation and requires approval for automated test/fixture additions. Obtain that approval before implementing that part; do not treat the old Phase 1 suite as evidence for new browser behaviour.

Verification work, when authorised:
1. Repair historical test/schema expectations and use the existing Vitest setup rather than introducing another framework by default.
2. Add deterministic tests for connection epochs, deadlines, known late replies, cancellation, ledger replay refusal, queue limits, and session transition races.
3. Add harmless browser fixtures for textarea replacement, keyboard mapping/chords, event timestamps, mouse dragging, noisy mutations, target replacement/occlusion, and a hung child frame.
4. Test real Chrome integration separately: debugger attach/detach, activeTab grants, extension reload, worker restart, foreground/background operation, same/cross-origin navigation, zoom, DPR, and suspended tabs.
5. Run the Notepad and Musicca end-to-end demonstrations after fixtures pass. Verify visible/site effects and, for the music demo, ask the user to confirm audible output unless a supported measurement integration provides evidence.
6. Update `README.md`, `manual-testing.md`, `Implementation_Roadmap.md`, and `Human_Capabilities_Implementation_Plan.md` to match actual behaviour, remaining limitations, and consent requirements. Do not remove their historical evidence or mark pending checks passed.
7. Align tool descriptions, schemas, options/review UI, and receipts. Clearly distinguish browser-native CDP input from OS mouse/keyboard control and verified success from dispatch.
8. Use the real project checks: `npm run typecheck`, approved tests, `npm run build`, and `git diff --check`. Build generated output from sources; do not edit `dist` by hand.
9. Reload the extension, refresh target agents as required by build compatibility, and restart only the intended MCP integration. Verify a single broker listener and unchanged user configuration except for explicitly approved authentication migration.

Exit gate: acceptance evidence is recorded for each finding; no unresolved wrong-tab, replay, consent, masking, or held-input safety failure remains. Publish known timing/site limitations rather than claiming universal browser control.

## 5. Acceptance matrix

All scenarios use harmless synthetic data and non-consequential controls. They are planned checks, not passed results.

| Scenario | Required evidence |
| --- | --- |
| Fourteen-note melody | One sequence submission; all intended events in order; measured note onset/duration; independent site/audible verification |
| Keyboard compatibility | Correct key/code/modifier mapping, chord overlap, text entry, semantic replacement, and key-up cleanup |
| Drag and cancel | Button remains held during movement; cancellation stops further events and reports releases/cleanup failures |
| Two authorised tabs | Repeated browser switching and explicit target selection produce no wrong-tab input or misleading badge |
| Grant lifecycle | Enable is idempotent; revoke affects only the intended context; origin/permission loss cannot resurrect access from persisted preferences |
| Worker/extension restart | Stale agents are detected; consumed operation IDs do not dispatch again; unfinished input is stopped/unknown, not resumed silently |
| Late reply | A known expired reply is handled without disconnecting other healthy requests; malformed/unsolicited replies remain rejected |
| Slow frame | Ready top-frame results are returned with child-frame error metadata within the collection deadline |
| Dynamic page | Unrelated clock/ad mutations do not reject an unchanged target; replacement, changed meaning, occlusion, scroll/zoom changes are safely handled |
| Privacy and approvals | Synthetic sensitive fields/embedded frames are masked; unapproved or out-of-scope input cannot run; page-native outputs require sharing |
| Capacity and replay | Oversized sequences/queues/ledgers fail clearly; repeated IDs never create another execution, including after reconnect |
| Outcome reporting | Pre-input failure, partial dispatch, completion, verification failure, and unknown outcomes remain distinguishable |

Initial measurement goals, to ratify after Phase 0 baseline:
- Warm, foreground, moderate-load sequence: 14 notes at 300 ms onset spacing; aim for p95 onset error <= 25 ms relative to the first delivered event.
- Cancellation: aim for stop/release initiation within 200 ms of the local executor receiving cancellation, not of the user's chat message.
- Report p50/p95 transport, agent readiness, scan, preparation, CDP, verification, total action time, and sequence jitter separately.
- Compare cold versus warm and foreground versus background results; do not apply foreground timing promises to frozen/throttled tabs.
- Correctness gates are mandatory: no observed unauthorised input, wrong-tab input, duplicate execution, or sensitive-data disclosure in the acceptance runs.

These timing numbers are proposed engineering goals, not achieved performance or hard-real-time guarantees. If the baseline or Chrome limitations require a change, record the evidence and revised target before declaring success. CDP acknowledgements alone do not establish browser event timing or audible note timing.

## 6. Delivery order and ownership

Recommended order:
1. Phase 0: establish contracts and measured baseline.
2. Phases 1 and 2: restore safety and repair transport/recovery, with separate owners where files permit.
3. Phase 3: correct tab/session lifecycle.
4. Phases 4 and 5: build the timed executor and targeted observation against the same frozen target contract.
5. Phase 6: combine, verify, document, and release.

Potential implementation lanes after interfaces are agreed:
- Broker/protocol: deadlines, connection epochs, late-response handling, authentication boundary.
- Session/UI: grant registry, selected target, lifecycle transitions, status and badges.
- Input: normalised primitives, held-state cleanup, bounded job runner and cadence.
- Observation/safety: agent reuse, frame collection, target leases, masking and capture validation.

One integrator owns shared edits to `service-worker.ts`, public schemas, and tool registration. Avoid concurrent overlapping edits; use separate worktrees only when useful. Run review and checks on the combined result, not just individual lanes. Planning does not launch implementation agents.

Use small conventional commits by phase. No commits, pushes, dependency changes, credential rotation, permission changes, or runtime restarts are part of the planning step. At implementation start, agree the verification scope and the authentication migration so an existing working connection is not unexpectedly broken.

## 7. Rollout, risks, and release gates

- Ship new sequence capabilities behind an explicit opt-in until the acceptance matrix passes. Retain repaired single-action tools for compatibility.
- Negotiate protocol/build capabilities; refuse incompatible write operations with actionable upgrade guidance. Do not silently fall back to unguarded input.
- Treat browser input as irreversible once dispatched. At-most-once claiming reduces replay risk but cannot prove exactly-once side effects through crashes.
- If cleanup cannot reach a closed/revoked debugger target, report the limitation and require takeover/recovery rather than claiming all keys were released.
- Do not approve arbitrary website-defined tools based on site descriptions or safety hints; those remain untrusted.
- A valid DOM target lease does not prove a canvas has not repainted. Require fresh context at meaningful raster/layout changes, especially outside the static piano scenario.
- Keep private logs/configuration and credentials out of git. Documentation must contain schemas, redacted summaries, and stable paths only.
- Release requires safety/lifecycle gates, combined typecheck/build, approved regression verification, real Chrome smoke checks, and updated docs. No performance-only result overrides a failing safety gate.

Rollback: disable sequence execution, cancel queued work, stop running jobs with cleanup where possible, and retain the repaired single-action path. Do not roll back authentication, privacy masking, late-reply handling, or consent enforcement to obtain the old apparent speed.

## 8. Implementation result and next step (2026-10-04)

Implemented:
- Shared absolute request deadlines, bounded CDP/agent stages, correct late-response handling, and replies bound to their originating connection.
- Lightweight durable semantic action receipts with `page_action_status`; timed-out posted logical mutations remain unknown and consumed, not falsely classified as definite noops.
- Per-tab grants, explicit selected target, idempotent popup controls, tab-specific badges, and per-tab navigation/revocation handling.
- Normalised native keys/chords, replacement input, held mouse/key state, drag/wheel events, cancellation, and cleanup.
- Local start/status/cancel input jobs with absolute scheduling, durable claims, replay refusal, queue limits, mutation gating, and disconnect cancellation.
- MCP registration for the seven new tools; total tool surface is now 24. Page agents advertise a compatible V2 runtime.

Local evidence:
- Final `npm run typecheck`, `npm run build`, and `git diff --check` passed on the combined implementation.
- Focused tokenless broker smoke: deadline forwarding, late response recovery, healthy ping, and new-method transport passed.
- Synthetic Chrome-runtime smoke: two-tab selection, a pinned 14-note/28-event melody, mutation gating, replay refusal, cancellation/release, independent revocation, and delayed-injection recovery passed. Synthetic p95 dispatch-onset lateness was 2.14 ms, not a live-browser or audible measurement.
- Action journal/request-scope smoke: restart handling, immutable input binding, metadata-only storage, and explicit abort passed.
- An injected logical timeout uncovered an incorrect pre-input classification; the corrected integrated smoke passed unknown-outcome preservation, at-most-once replay protection, healthy late replies, and disconnect-triggered key release.
- Final built MCP stdio discovery and structured disconnected-state smoke passed with all 24 tools, including `page_action_status`. Popup assets were packaged and the browser permission list was unchanged.

Not verified: real Chrome editor semantics, cross-site compatibility, platform-specific editing, background timing, or audible Musicca output. Phase 5's full incremental-index/semantic-lease redesign is not part of this slice. Timing goals remain goals, not hard-real-time guarantees.

Next step: reload the unpacked extension from `dist/extension`, refresh the target pages, enable each desired tab in the new popup, select the piano control target, and reconnect the existing MCP integration. Verify the tool list, read actual tab readiness, then submit one fresh 14-note sequence and inspect its result. Confirm audible output with the user. The live broker was not listening at the last implementation check; it was not restarted automatically.

No dependencies, extra browser permissions, credentials, global settings, commits, or pushes were introduced. Private inputs and raw diagnostic payloads were not copied into repository files.

## 9. Follow-up native/semantic reliability repair (2026-10-04)

Reported facts: piano works; a fresh visual click on X timed out at
`cdp.mouseMove.dispatch`; screenshot verification did not confirm the intended
state change; semantic reads were empty; a later tab diagnostic showed
`DEBUGGER_DETACHED`. Detach was observed afterward, not proven to cause the
earlier timeout. No account action was repeated during this repair.

Confirmed local defects and changes:
- Ordinary input/read CDP commands had a rigid 1.5-second cap. They now have a
  10-second cap within the shared deadline; ordinary default operation budget
  is 15 seconds. Synthetic delayed acknowledgments succeed; this does not prove
  real X commands will settle or that browser throttling is the cause.
- Timeout cleanup previously could clear uncertainty before the original
  physical command settled. Physical-input quarantine now survives bounded
  waits, cancellation, and context loss; newer input cannot overtake it.
- Internal detach ownership was guessed using five-second windows and did not
  cover controller attach-failure cleanup. Exact controller-originated events
  now distinguish owned cleanup from external detach. Session status exposes
  bounded detach reason/ownership/time and native held/uncertain state.
- Integrated failure injection found move/wheel could remain unusable after
  a navigation detach. These paths now explicitly attach only after resolving
  current tab access, refuse input during navigation, and recheck the grant.
- Ancestor pointer-events and visibility checks incorrectly hid interactive
  children with explicit overrides. The collector now separates visible nodes
  from pointer eligibility, retains hidden/inert safeguards, and rejects
  readonly/noneditable fills. Nested directional scrolling selects a suitable
  container rather than merely centering a reference or always scrolling root.
- Click guards now recheck the original captured target before and after hover.
  Unknown receipt metadata is retained and can be read after access revocation.
- Model instructions no longer say to assume clicks succeeded or confuse CDP
  browser input with physical OS cursor movement. Page-agent runtime is V3.

Verification: targeted inline controller, semantic, Phase5 and integrated
worker/bridge smokes passed for delayed acknowledgment, short deadlines,
quarantine/release, native text replacement/wheel payloads, owned vs external
detach, navigation recovery, overridden visibility, read-only fill refusal,
post-hover target replacement, receipt inspection, and healthy transport. A
14-note/28-event runner/controller regression passed with cleanup/replay refusal.
No automated fixture files or `npm test` were introduced/run.

Final combined `npm run typecheck`, `npm run build`, and `git diff --check`
passed. Built MCP discovery returned all 24 tools with corrected guidance;
V3 page-agent packaging and the unchanged browser permissions were checked.

Live acceptance remains pending: the live bridge was connected at a read-only
check, but `page_tabs_list` returned no enabled tabs. Load the rebuilt extension,
refresh target pages, reconnect MCP, and explicitly enable/select a target.
Verify read-only observe/find first, then a harmless native click, nested scroll,
and text replacement in a test editor. Do not use a real account mutation as a
blind retry. Original X causality and cross-site reliability remain unproven.
