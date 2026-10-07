# God's Hand Benchmark — Initial Results

Date: 2026-10-06
Status: Exploratory baseline; no implementation changes made.

## Scope

The first benchmark pass used harmless pages from `the-internet.herokuapp.com`.
Actions were executed against explicitly authorised browser tabs. No real account
was used and no login was submitted.

## Completed tasks

### 1. Semantic add/remove workflow

- Observed `Add Element`.
- Clicked it with native input.
- Verified that `Delete` appeared.
- Clicked `Delete` and verified that it disappeared.

### 2. Stale-reference recovery

- Reusing an old semantic reference produced `REF_NOT_FOUND`.
- The failure reported `inputMayHaveBeenDispatched: false`.
- A fresh observation followed by a new action succeeded.

This is a positive recovery/safety result, although the workflow required an
additional observe/action round trip.

### 3. Hover interaction

- Native mouse movement revealed the first profile's hidden hover content.
- Visual verification showed `name: user1` and `View profile`.
- Semantic observation did not expose the dynamically revealed link.
- A capture-bound visual click returned `VISUAL_TARGET_NOT_CAPTURED` before input.

Finding: hover activation worked, but dynamic post-hover discovery/clicking is
not reliable through the current targeting paths.

### 4. Native keyboard input

- Focused the key-press input.
- Native `A` produced `You entered: A`.
- Native `Enter` reached the site and reset its displayed state.

Finding: the focus action reported `POSTCONDITION_FAILED` with
`inputMayHaveBeenDispatched: true`, but a later observation confirmed that the
input was focused. Dispatch and verification can disagree.

### 5. Iframe/editor compatibility

- Detected the TinyMCE application and an iframe.
- The website reported that TinyMCE was read-only because its monthly editor
  load quota was exhausted.
- No editor input was sent.

This was blocked by the website and is not a fair text-editing result.

### 6. Text filling and copy/paste exploration

- Logical fill correctly set the dummy username to `benchmark-source`.
- Repeated native fill appended text rather than replacing the existing value.
- Keyboard shortcut attempts did not produce the expected select/copy/paste
  behaviour on macOS.
- A timed 8-event chord sequence completed in about 127 ms, with maximum
  observed dispatch lateness of about 8 ms, but the website result was not the
  expected paste.
- The dummy username was restored and the password field was cleared.
- The Login button was never submitted.

Finding: local timed event dispatch is fast, while native editing semantics and
shortcut correctness are currently unreliable.

## Initial latency observations

The end-user experience was slow. Individual observe/action/verification
round trips commonly took several seconds and sometimes roughly 10–15 seconds,
while the local timed sequence itself dispatched eight events in approximately
127 ms.

This strongly suggests that the dominant early bottleneck is not raw CDP event
dispatch. Likely contributors are:

- repeated MCP/tool round trips;
- semantic observation and verification;
- postcondition waits;
- debugger/session checks;
- stale-reference recovery;
- visual capture and verification when semantic discovery is insufficient.

These are observations, not yet a complete stage-level latency breakdown.

## Current browser state

- Current page: `the-internet.herokuapp.com/login`.
- Dummy username: `benchmark-source`.
- Password: empty.
- Login was not submitted.
- Chrome displays the God's Hand debugger banner. Do not press **Cancel** during
  testing unless intentionally testing debugger detachment; it may revoke the
  active browser-control session.

### 7. Drag and drop

- The page was observed and the A/B drop targets were located visually.
- A single bounded 5-event drag sequence was submitted.
- The first mouse-move acknowledgement timed out.
- The job ended as `outcome_unknown`; no automatic retry was performed.
- Cleanup also timed out, and session status reported `nativeInput.uncertain: true`.
- A verification capture showed the page visually unchanged.
- After the tab was explicitly re-enabled and the agent became ready, a fresh
  independent drag attempt reproduced the same failure on the first
  `mouseMove`, with the same cleanup timeout and `nativeInput.uncertain: true`.

Finding: drag input currently has a serious reliability/uncertainty path. The
system correctly avoids replaying an uncertain drag, but cleanup and recovery
need investigation before drag-and-drop can be considered reliable.

### 8. Scrolling and dynamic loading

- Opened the infinite-scroll page in a clean, separately authorised tab.
- Three bounded semantic scrolls advanced the page from `scrollY=0` to about
  `scrollY=1030` while new content appeared.
- Visual captures showed newly loaded text and the page's loading indicator.
- A native mouse-wheel event also succeeded and advanced the page to about
  `scrollY=1446`.

Finding: both semantic scrolling and native wheel input worked in this clean
tab. The wheel path did not reproduce the drag tab's initial mouse-move failure.

### 9. Timed piano input

- Used Musicca's documented top-row keyboard mapping (`QWERTY...`) and submitted
  one bounded five-note sequence.
- The sequence contained 10 key events over 1.1 seconds.
- All 10 events were dispatched and cleanup completed.
- Maximum observed dispatch lateness was about 6 ms.
- A visual capture did not independently prove note delivery or audible output.

Finding: local timed keyboard execution is fast and consistent, but website and
audio outcomes remain separate from the dispatch receipt and require independent
verification.

### 10. Isolated one-note execution

- Reused the already-selected, ready Musicca tab.
- Performed no observation, capture, target discovery, or website verification.
- Submitted one `Q` note as a 2-event key-down/key-up sequence.
- Engine submission timestamp to completion timestamp: about 109 ms.
- Executor start to finish: about 106 ms.
- Key-down lateness: about 0.1 ms.
- Key-up lateness: about 5.3 ms.
- Cleanup: about 0.1 ms.

This is the measured browser-executor time, not the complete model/MCP chat
turnaround. The latter needs client-side timestamps around the two MCP calls.

### 11. User-observed end-to-end delay

- The user observed approximately **1 minute 54 seconds** from the initial
  request to the audible note.
- This included a failed attempt where the God's Hand MCP tools/broker were not
  available, a reconnect/retry turn, tab readiness checks, and then the
  successful sequence.
- The actual warm executor path remained approximately 109 ms.

Finding: the dominant user-visible delay in this run was orchestration and tool
availability, not piano input dispatch. These must be reported as separate
metrics; executor speed alone is not a useful user-experience metric.

### 12. Agent/orchestration latency hypothesis

The current evidence supports, but does not yet prove, that simple-task latency
is dominated by the agent-side route from user intent to first tool call:

```text
user request -> intent interpretation -> tool/target selection ->
argument construction -> MCP invocation -> optional verification
```

The benchmark must measure this separately from God's Hand execution. Required
timestamps are: user request received, first tool call issued, tool response
received, next tool call issued, and final response returned. A fast-path run
should reuse a pinned target, skip observation/capture, dispatch one known action,
and avoid blocking verification unless requested.

### 13. Happy Birthday end-to-end observation

- The user measured approximately **2 minutes 4 seconds** from the request to
  the completed playback attempt.
- The user-provided reasoning trace showed multiple planning stages for melody
  mapping, simplification, timing, tab listing, and status confirmation.
- The two God's Hand calls shown in the trace each took approximately `0.1s`.
- The resulting melody was not recognised as Happy Birthday.

Finding: this is strong evidence that the dominant delay for a natural-language
music request was model-side planning/orchestration rather than MCP transport or
browser execution. It also exposes a separate task-planning correctness issue:
the melody should be validated independently instead of assuming that a
generated key mapping is musically correct.

## Remaining initial tasks

- A clean editable fixture for contenteditable/iframe testing.
- Multi-tab/concurrency testing.
- Recovery/lifecycle testing: navigation, popup, timeout, worker restart, and
  debugger detachment.
- Website compatibility matrix across dynamic, iframe, shadow-DOM, canvas, and
  delayed-loading interfaces.
- Human baseline runs for the same workflows.
- Isolated agent-latency comparison: current deliberative path versus a warm
  direct-action path.

### 14. Warm fast-path one-note execution

- Reused the known Musicca tab directly; no tab listing, observation, capture,
  or target discovery was performed.
- Submitted a single `Q` note as a 2-event sequence.
- God's Hand executor timestamps: about 119 ms from submission to completion
  and about 111 ms from executor start to finish.
- The key-up was dispatched about 5.5 ms late.

This is the fast-path baseline to compare against the user's end-to-end timer.

### 15. User-observed warm fast-path delay

- The user heard the note approximately **15–17 seconds** after sending
  `go`, despite the executor completing in about 119 ms.
- This implies roughly **15–17 seconds of pre-execution/orchestration delay**.
- The browser executor accounts for well under 1% of the observed wait.

Finding: the dominant latency for this simple warm action is outside the
God's Hand input path. The next measurement must timestamp the user request and
the first MCP tool invocation to separate model generation, host turn scheduling,
and MCP dispatch overhead.

### 16. Direct one-call key benchmark

- The user measured exactly **14 seconds** from `go` to hearing the note.
- The action used one direct `page_key_press` call only.
- No observation, capture, tab listing, sequence start, status read, or website
  verification was performed.

Finding: the delay persists even when the action is reduced to a single direct
key dispatch. This makes the agent/runtime pre-tool path the primary suspect,
rather than sequence construction or God's Hand execution.

### 17. Cold-start agent concern

The user identified a second dimension: a new model, editor, or session will not
have the accumulated God's Hand context from this conversation. It may spend
additional time discovering available tools, learning target-selection rules,
and constructing an execution route before the first action.

The benchmark must therefore compare:

- warm agent with prior God's Hand context;
- cold agent with only MCP tool descriptions;
- cold agent with a compact capability/fast-path guide;
- different model variants where available.

Required metrics are time to first tool call, pre-tool reasoning/turn count,
tool-call count, retries, total task time, and success rate. Hidden reasoning
should not be treated as an observable metric; externally visible timestamps and
tool traces are sufficient.

### 18. Cold-start one-C-note result

- In a fresh agent/session, the user measured about **34 seconds** until hearing
  the note; the UI reported about **45 seconds** for the complete turn.
- The agent did not use the known keyboard fast path. It inspected tabs and
  semantic controls, planned visual coordinate extraction, took two captures,
  performed a visual click, and took a verification capture.
- The visual-click tool itself reported about **5.1 seconds**. Other displayed
  capture/observe calls were about `0.1–0.3s` each.
- The note was heard successfully, but the route was substantially longer than
  a direct keyboard event.

Finding: cold-start latency is strongly affected by capability discovery and
route selection. The fresh agent did not know that Musicca maps the keyboard's
top row to white keys, so it chose an expensive visual path. This is not only
raw model generation latency; it is also missing capability memory and an
appropriate deterministic-action policy.

### 18b. Four-case routing comparison

The user ran the planned comparison on a fresh Musicca session:

#### Case 1 — Natural request

- The agent chose the editor's built-in browser instead of God's Hand.
- This confirms that a new session may not route browser tasks to God's Hand
  without explicit capability guidance.

#### Case 2 — Explicit God's Hand, no piano capability hint

- Time until the note was heard: about **50 seconds**; complete turn about
  **1 minute 9 seconds**.
- The agent correctly used God's Hand, but still performed tab selection,
  observation, visual-region inspection, semantic search, coordinate planning,
  screenshot capture, visual click, screenshot verification, and media-state
  checking.
- The visual click itself took about **5.1 seconds**; most other displayed tool
  calls were roughly `0.1–0.4s`.

Finding: naming God's Hand fixes provider routing but does not establish the
correct fast execution route. The agent still treated a known piano task as a
visual discovery problem.

#### Case 3 — God's Hand plus explicit keyboard capability hint

- Time until the note was heard: about **9 seconds**.
- The agent used one direct `page_key_press` call with `Q`.
- The tool call took about **0.1 seconds**.

#### Case 4 — Lower-model comparison with the same fast-path guidance

- Time until the note was heard: about **9 seconds**.
- The agent also used one direct `page_key_press` call with `Q`.
- The tool call took about **0.1 seconds**.

Finding: compact capability/route guidance reduced the observed task time from
about 50 seconds to 9 seconds. In this simple case, the lower model did not
become slower once the correct route was supplied. The largest improvement came
from preventing unnecessary discovery and visual interaction.

### 19. Cold-session tool-routing failure

The user reported that the first cold-session attempt did not initially select
God's Hand at all. The agent tried to use the editor's built-in browser instead
of the connected God's Hand MCP. This indicates a capability-denotation or tool
routing problem: a newly started agent may not know that browser control should
be delegated to God's Hand.

Finding: future onboarding will likely need an explicit, compact trigger/capability
rule for God's Hand. This is recorded as a routing issue, not yet a proposed
implementation.

### 20. Cold-session run with explicit God's Hand instruction

- The user explicitly instructed the agent to use God's Hand and supplied the
  QWERTY piano hint.
- The user still measured approximately **44 seconds** until hearing the note;
  the UI reported about **47 seconds** for the full turn.
- The agent listed tabs, then attempted an unnecessary semantic mapping query.
- That `page_observe` call failed after its **15-second** deadline.
- The agent then used a direct key press, which took about **0.2 seconds**.

Finding: explicit tool naming fixed the initial routing problem, but did not
prevent unnecessary discovery. A failed observation consumed a large portion of
the user-visible delay even though the direct keyboard route was already known.

### 21. Add Element four-case routing comparison

The user repeated the routing comparison with the semantic Add Element task.

#### Case 1 — Natural request

- The new session again failed to understand that browser control should use
  God's Hand and did not execute through the God's Hand MCP.

#### Case 2 — Explicit God's Hand

- Completed in about **14 seconds**.
- Used tab listing, a readiness/observation step, one semantic action, and
  stopped after clicking Add Element.

#### Case 3 — Explicit semantic guidance

- Completed turn took about **34–35 seconds**.
- Tab listing and semantic find were fast, but the action verification waited
  about **11 seconds** and failed.
- The page then contained **two Delete buttons**, so the agent stopped rather
  than claiming the exact-one postcondition.

Finding: strict verification can add substantial latency, and the test page was
not reset before this run. The two existing Delete buttons mean this result is
not directly comparable to Case 2; fixture reset must be part of the benchmark.

#### Case 4 — Lower-model comparison

- Delete appeared after about **25 seconds**; the full turn took about
  **36 seconds**.
- The action verification failed after about **14 seconds** with
  `POSTCONDITION_FAILED` and `inputMayHaveBeenDispatched: true`.
- A subsequent semantic find found Delete and the agent reported success.

Finding: the lower-model run exposed the same expensive postcondition path and
the important distinction between a failed verification and a failed action.
The browser action may already have happened even when verification times out.

## Next analysis step

Before changing God's Hand behaviour, add or collect end-to-end timing data for
each stage: MCP client, broker, extension worker, page agent, observation,
target preparation, CDP dispatch, and verification. Then prioritize fixes based
on measured p95 latency and failure rate.
