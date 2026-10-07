# God's Hand — Fast Execution, Recipe Learning, and Agent Routing Plan

Status: Planning only. No runtime or source-code behaviour is changed by this document.
Date: 2026-10-07

## 1. Executive decision

The primary bottleneck is not browser input dispatch. The benchmark measured
roughly 0.1 seconds for warm piano input while the user-visible task took 9–50+
seconds, and in some runs more than two minutes. The dominant costs are:

1. New-session tool/provider routing uncertainty.
2. Model deliberation before the first useful tool call.
3. Choosing visual discovery for tasks with a known keyboard or semantic path.
4. Repeated observation, capture, verification, and recovery turns.
5. Missing reusable execution knowledge between sessions and users.

The solution is a two-layer system:

```text
Agent fast-path policy + God's Hand recipe registry
                 ↓
      bounded route selection and execution
                 ↓
       existing God's Hand primitives
```

The registry stores proven, parameterised execution recipes. It does not store
raw chain-of-thought, screenshots, credentials, or private page content.

## 2. Evidence from the benchmark

The implementation must address these observed facts:

- Natural cold sessions sometimes selected the editor's built-in browser instead
  of God's Hand.
- Explicitly naming God's Hand corrected provider routing but did not prevent
  unnecessary exploration.
- A piano note took about 0.1 seconds in the God's Hand executor, but the user
  sometimes waited 14–50 seconds before hearing it.
- A compact instruction identifying Musicca's QWERTY mapping reduced the piano
  task to roughly 9 seconds.
- Lower-model execution was also roughly 9 seconds when given the correct route.
- A visual piano path added captures, coordinate planning, verification, and a
  visual click that took about 5.1 seconds.
- Semantic action verification can wait 11–14 seconds and can fail after input
  was already dispatched.
- Dragging can time out on the first mouse move and leave native input uncertain.
- Timed keyboard and wheel execution are comparatively fast.
- Stale references and unreset benchmark pages confound task comparisons.

## 3. Goals

### Primary goals

- Make God's Hand the obvious browser-control provider for new agent sessions.
- Select a low-latency route for known deterministic tasks.
- Reuse proven recipes across sessions, users, and compatible websites.
- Generalise recipes without copying fragile page references or coordinates.
- Record successful execution paths and measurable performance.
- Keep exploration available for genuinely new tasks.
- Separate dispatch, website success, and user/audio confirmation.
- Reduce unnecessary observation and verification turns.
- Preserve bounded recovery for uncertain or failed actions.

### Non-goals for this phase

- Fine-tuning a foundation model.
- Writing a separate hard-coded workflow for every website.
- Making visual coordinates universal.
- Treating a tool receipt as proof of website success.
- Automatically replaying uncertain input.
- Building an OS-wide desktop automation layer.
- Replacing the current God's Hand browser primitives.

Performance is the priority for this experiment. Existing repository safety
boundaries remain where they are required for correctness; this plan does not
expand security work as a performance shortcut.

## 4. Target architecture

```text
User request
    ↓
Agent/host routing policy
    ↓
Recipe context from God's Hand API/cache
    ↓
Task classifier and recipe matcher
    ↓
Fast recipe execution OR bounded exploration
    ↓
Focused verification at a meaningful boundary
    ↓
Structured execution receipt
    ↓
Recipe compiler and metrics updater
    ↓
Supabase PostgreSQL recipe registry
```

### Components

1. **God's Hand operating policy**
   - A compact skill/instruction pack loaded for agent sessions.
   - States that God's Hand is the browser-control provider.
   - Defines the preferred route order and stop conditions.

2. **Recipe registry API**
   - Server-side access to Supabase.
   - Reads approved recipes and writes execution runs/candidates.
   - Used by local and deployed God's Hand instances.

3. **Local hot cache**
   - Keeps common recipes and site adapters available with no network wait.
   - Cache is disposable; Supabase is canonical.

4. **Recipe matcher**
   - Matches task family, origin, page signature, capabilities, and parameters.
   - Returns a small ranked set, not a large document dump.

5. **Recipe executor/compiler**
   - Executes typed recipe steps through existing God's Hand methods.
   - Converts successful structured traces into parameterised candidates.

6. **Metrics and promotion service**
   - Tracks success, p50/p95 latency, retries, and uncertain outcomes.
   - Promotes only reliable recipes and keeps rollback history.

## 5. Fast-path operating policy

The agent should select a mode before planning individual micro-actions.

### Route order

```text
1. Proven direct recipe
2. Known semantic route
3. Known keyboard/input sequence
4. One bounded observation/find, then act
5. One visual capture fallback
6. Recovery or user clarification
```

### Rules

- If the application and input mapping are known, act directly.
- Do not screenshot a known keyboard-driven piano.
- Do not use visual coordinates when a semantic target exists.
- Do not rediscover an already-selected tab unless readiness is unknown.
- Do not verify audio through screenshots.
- Verify at task boundaries, not after every micro-event.
- After one failed route, reassess; do not repeat speculative exploration.
- A timeout with possible input is an outcome-unknown state, not a success or
  invitation to replay.

### Examples

```text
Musicca + play C
→ music.keyboard_sequence
→ Q key event
→ optional user/audio confirmation
```

```text
The Internet + Add Element
→ semantic.button_click
→ find Add Element
→ click once
→ focused Delete-state check
```

```text
Unknown canvas control
→ visual_surface recipe
→ capture once
→ capture-bound click
→ focused visual verification
```

## 6. Recipe model

Recipes are compositional and parameterised.

### Recipe layers

1. **Primitive** — key press, semantic click, fill, scroll, drag, wait.
2. **Interaction family** — keyboard piano, labelled form, menu, infinite feed,
   drag-and-drop, editor, canvas.
3. **Site adapter** — Musicca mapping, a particular form's field behaviour, or
   a site's custom canvas geometry.
4. **Task parameters** — note, melody, field values, target name, destination.

### Example abstract recipe

```json
{
  "family": "music.keyboard_sequence",
  "match": {
    "origin": "www.musicca.com",
    "pathPattern": "/piano",
    "capabilities": ["keyboard-input"]
  },
  "parameters": {
    "events": "keySequence"
  },
  "steps": [
    {
      "tool": "page_input_sequence_start",
      "arguments": { "events": "{{events}}" }
    }
  ],
  "verification": {
    "dispatch": "required",
    "website": "optional",
    "audio": "user-confirmed"
  },
  "fallbacks": ["music.visual_key_click"],
  "status": "candidate"
}
```

The recipe must not contain stale `tabId`, `documentId`, semantic refs, or
capture IDs. Those are resolved at execution time.

## 7. Supabase storage design

Use managed Supabase PostgreSQL as the canonical live registry. Local and
deployed instances use the same API/database, selected through environment
configuration. The Chrome extension never connects directly to Supabase.

### Recommended tables

#### `recipe_families`

Reusable interaction patterns such as `music.keyboard_sequence`,
`semantic.button_click`, and `form.labelled_fill`.

#### `recipes`

The logical recipe identity and scope:

```text
id
family_id
scope                 -- global, workspace, user, local
status                -- candidate, approved, deprecated, rejected
name
description
created_by
created_at
updated_at
```

#### `recipe_versions`

Immutable recipe definitions:

```text
id
recipe_id
version
definition_jsonb
preconditions_jsonb
verification_jsonb
fallbacks_jsonb
source_run_id
created_at
```

#### `recipe_bindings`

Site/application adapters:

```text
id
recipe_id
origin
path_pattern
page_signature
capabilities_jsonb
parameter_mapping_jsonb
confidence
```

#### `recipe_runs`

One execution attempt, containing metadata only:

```text
id
recipe_version_id
workspace_id
user_id
origin
task_family
started_at
finished_at
total_ms
tool_call_count
success
website_outcome
input_disposition
error_code
error_stage
retry_count
```

#### `recipe_metrics`

Aggregated ranking data:

```text
recipe_version_id
sample_count
success_count
failure_count
p50_ms
p95_ms
unknown_count
last_success_at
```

### Scope and sharing

```text
global      safe abstract patterns and proven public adapters
workspace   recipes approved for one organisation/project
user        private recipes and experiments
local       temporary hot-cache entries
```

Private execution traces must not automatically become global recipes.

## 8. Recipe retrieval and execution

### Retrieval input

The matcher should use structured context where available:

```text
task family
origin
path pattern
page/app signature
available capabilities
selected tab readiness
workspace scope
```

First implementation should use indexed fields and exact/pattern matching.
Semantic vector search can be added later with Supabase `pgvector`, but it must
not become a slow mandatory call for every simple task.

### Retrieval result

Return at most a few compact candidates:

```json
{
  "recipeId": "music.keyboard_sequence",
  "match": "strong",
  "route": "keyboard",
  "confidence": 0.99,
  "estimatedP95Ms": 140,
  "requiredCapabilities": ["keyboard-input"],
  "parameters": ["events"]
}
```

The agent should receive a short route hint, not the entire database record.

### Avoiding extra model turns

Recipe lookup must not require a slow, separate deliberation loop. Options,
in preferred order:

1. Preload top recipe hints with the selected-tab/session context.
2. Keep common recipes in an in-memory local cache.
3. Include compact route hints in `page_tabs_list` or session readiness output.
4. Add a single typed recipe-execution tool for proven parameterised recipes.

The existing low-level God's Hand tools remain available as the fallback and
compatibility layer.

## 9. Learning and recipe compilation

The model should not write arbitrary prose into the registry. A typed compiler
should consume structured receipts and produce a candidate definition.

### Candidate pipeline

```text
successful run
→ collect tool names, safe arguments, context, timings, outcome
→ remove tab/document/ref/capture IDs
→ identify parameters and constants
→ infer interaction family
→ attach preconditions and verification
→ validate allowed tools and schemas
→ save candidate version
```

### Promotion policy

Use explicit statuses:

```text
candidate → private → workspace-approved → shared
```

Promotion should require repeated successful executions. A single fast run must
not replace a slower, reliable recipe.

Preferred score order:

1. Valid preconditions.
2. No uncertain input outcomes.
3. High success rate.
4. Low p95 latency.
5. Low tool-call count.

Keep the previous preferred version so a new recipe can be rolled back.

### Generalisation

When a site-specific recipe succeeds repeatedly, the compiler may separate:

```text
generic parent pattern
site-specific adapter
task parameters
```

Generalisation must be treated as a candidate until it succeeds on another
compatible context. Musicca's keyboard piano mapping should not automatically
be applied to every piano website.

## 10. Required God's Hand changes

These are implementation work items, not yet executed.

### Phase A — Contracts and observability

- Add end-to-end correlation IDs.
- Record timestamps at MCP, bridge, extension, page-agent, CDP, dispatch, and
  verification boundaries.
- Distinguish model/host time from God's Hand time where the host can provide it.
- Add structured route, recipe ID, and recipe version metadata to receipts.
- Preserve safe error stages and input disposition.

### Phase B — Fast-path policy and capability manifest

- Rewrite `TIERED_POLICY` into a concise, explicit operating policy.
- State that God's Hand is the browser-control provider.
- Add route examples for keyboard, semantic, sequence, wheel, visual, and
  recovery tasks.
- Add “act immediately when capability is known” rules.
- Add a compact capability manifest for new sessions.
- Avoid forcing models to inspect every tool description before acting.

This phase may also require a host-side skill/prompt because MCP tool
descriptions alone cannot guarantee that a new model chooses God's Hand instead
of an editor-native browser.

### Phase C — Recipe registry integration

- Add a server-side Supabase client in the local MCP/backend process.
- Read URL/key from private environment configuration only.
- Add typed repository modules for families, recipes, bindings, runs, versions,
  and metrics.
- Add bounded timeouts and local fallback when Supabase is unavailable.
- Add an in-memory hot cache for approved common recipes.
- Return compact recipe hints with session/tab context where appropriate.

### Phase D — Fast recipe execution

- Add a typed recipe definition schema.
- Add a recipe matcher.
- Add parameter substitution with strict validation.
- Resolve current tab/document/semantic targets at execution time.
- Execute recipes through existing input, semantic, wheel, and visual paths.
- Keep a recipe-level receipt linked to underlying action receipts.
- Support one-call bounded sequences for melodies, chords, keyboard workflows,
  and deterministic form actions.

### Phase E — Learning and promotion

- Capture structured successful runs.
- Compile candidates from action receipts, not hidden reasoning.
- Redact private values and remove volatile browser identifiers.
- Store candidate versions and execution metrics.
- Add repeated-success promotion and rollback.
- Add cross-site adapter candidates only after compatibility checks.

### Phase F — Verification and reliability improvements

- Separate dispatch success from website verification in user-facing guidance.
- Add focused verification modes: none, lightweight, strict.
- Avoid long default waits for deterministic actions.
- Make verification wait budgets explicit and recipe-specific.
- Reset benchmark fixtures before each comparison.
- Repair or isolate native drag/mouseMove timeout and cleanup uncertainty.
- Repair native text replacement and platform shortcut mapping.
- Keep visual fallback as a last resort for custom/canvas interfaces.

### Phase G — Benchmark and rollout

- Re-run piano and Add Element with no guidance, route guidance, and approved
  recipes.
- Compare cold and warm sessions.
- Compare direct tools and recipe execution.
- Measure time to first tool call, first browser effect, total latency, p95,
  tool calls, retries, and success.
- Test multiple users/workspaces against the same shared recipe registry.
- Keep recipe execution opt-in until promotion metrics are trustworthy.

## 11. Proposed implementation files

Likely new modules:

```text
src/recipes/types.ts
src/recipes/schemas.ts
src/recipes/matcher.ts
src/recipes/executor.ts
src/recipes/compiler.ts
src/recipes/metrics.ts
src/recipes/cache.ts
src/recipes/supabase-repository.ts
src/recipes/context.ts
src/recipes/redaction.ts
src/recipes/promotion.ts
```

Likely integration points:

```text
src/phase5/mcp.ts
src/bridge.ts
src/protocol.ts
src/extension/service-worker.ts
src/extension/input-runner.ts
src/extension/page-agent.ts
src/timeouts.ts
```

A host-side God's Hand skill/policy should live outside the extension runtime
and be loaded for agent sessions. It should be compact enough to avoid adding
large prompt latency.

## 12. Environment and deployment

Expected private configuration:

```text
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
RECIPE_CACHE_TTL_MS=...
RECIPE_SYNC_TIMEOUT_MS=...
```

The service-role credential must remain server-side. The extension receives
recipes only through the God's Hand backend/MCP process.

Local and deployed environments should point to the same recipe API/database,
with separate workspace/environment scopes where needed. The database is the
canonical source; local caches can be deleted and rebuilt.

## 13. Acceptance criteria

### Fast execution

- A warm, approved Musicca note recipe reaches God's Hand without observation
  or capture.
- A warm direct note has no unnecessary tab-listing or status round trip.
- A melody is submitted as one bounded sequence, not one model turn per note.
- Recipe lookup/cache overhead is measured in milliseconds, not seconds.

### Routing

- A new session is told unambiguously that God's Hand is the browser provider.
- Known keyboard tasks choose keyboard input instead of visual discovery.
- Known semantic tasks choose find/action instead of screenshots.
- Unknown custom surfaces still fall back to visual exploration.

### Learning

- A verified successful run creates a candidate recipe.
- Candidate recipes contain parameterised, volatile-ID-free definitions.
- Repeated successful runs update metrics and can promote a version.
- A faster but unreliable candidate cannot automatically replace a reliable one.
- A recipe proven on one site can produce a candidate adapter for another site,
  but is not blindly applied.

### Reliability

- Dispatch, verification failure, and outcome unknown remain distinct.
- No uncertain input is automatically replayed.
- Long verification waits are visible and configurable.
- Recipe execution can fall back to the existing low-level tools.

### Persistence

- Local and deployed instances can read the same approved recipes.
- Recipe versions and metrics survive broker restarts.
- Private traces are not promoted or exposed as shared recipes.

## 14. Required setup from the user

No new browser tab is needed for the implementation plan.

When implementation begins, provide the Supabase project through private
environment configuration. Do not paste the URL/key into chat or commit them.

Before coding, confirm:

1. Supabase is the chosen provider.
2. One shared project should serve local and deployed environments, or separate
   projects should be used.
3. Whether recipe sharing is global, workspace-scoped, or both.
4. Whether candidate promotion is automatic after a threshold or requires a
   manual approval step.

Recommended defaults:

- Supabase PostgreSQL.
- One project with environment/workspace scopes.
- Global abstract recipes plus workspace/site adapters.
- Automatic candidate creation, controlled promotion after repeated success.
- Local hot cache with Supabase as canonical storage.

## 15. Delivery order

1. Freeze this plan and the benchmark evidence.
2. Implement correlation and timing instrumentation.
3. Add the concise God's Hand operating policy/manifest.
4. Create Supabase schema and repository layer.
5. Add recipe matching and local cache.
6. Add one recipe executor for keyboard sequences and semantic clicks.
7. Add structured run recording and candidate compilation.
8. Add promotion, ranking, and rollback.
9. Repair verification defaults, text replacement, and drag uncertainty.
10. Re-run the benchmark and compare against the recorded baseline.

The first implementation milestone should support only two recipe families:

```text
music.keyboard_sequence
semantic.button_click
```

They cover the strongest benchmark evidence and prove the architecture before
adding forms, scrolling, drag, visual surfaces, and cross-site generalisation.

## 16. Phase A implementation result

Implemented on 2026-10-07:

- Added bounded trace metadata with a correlation ID, total duration, and stage
  spans.
- Propagated correlation from bridge requests into extension request contexts and
  page-agent requests.
- Added bridge round-trip timing to successful and failed MCP results under the
  reserved `__godsHandTrace` field.
- Added bounded request-context stage timing without storing page payloads.
- Added a focused bridge test covering metadata propagation and bounded output.

Checks:

- `npm run typecheck` passed.
- `npm run build` passed.
- Focused `bridge-diagnostics` tests passed: 3 tests.
- Full `npm test` currently has 3 historical Phase 1 failures in
  `test/phase1.test.ts` related to the older pairing-token contract; the 13
  other tests passed. Those failures predate Phase A and were not changed in
  this phase.

Still required before Phase A is fully closed:

- Add host/model timestamps where the surrounding agent runtime can provide
  them; God's Hand alone cannot see hidden model deliberation time.
- Add timing fields to long-lived input-job receipts in a later increment.
- Verify the new metadata in a live MCP request after the rebuilt extension is
  loaded.

## 17. Phase B implementation result

Implemented on 2026-10-07:

- Added a compact capability manifest stating that God's Hand is the browser
  provider and describing direct keyboard, semantic, sequence, and visual
  routes.
- Reworked `TIERED_POLICY` into an explicit bounded route order:
  proven direct action, known keyboard/sequence, semantic find/act, one bounded
  observation, one visual fallback, then recovery or clarification.
- Updated tool descriptions to discourage repeated tab listing, unnecessary
  screenshots, broad observation before known keyboard actions, and blocking
  status calls for short direct actions.
- Clarified that optional semantic postconditions can add wait time and that
  dispatch receipts are not website success.
- Added policy tests covering provider routing, route selection, bounded
  exploration, and no-replay guidance.

Checks:

- `npm run typecheck` passed.
- `npm run build` passed.
- Focused policy and bridge tests passed: 5 tests.
- `git diff --check` passed.

### Tool-name collision correction

The first live prompt exposed a naming collision: the agent invoked a separate
platform `recipe_execute` registry, which could not see the Supabase recipe and
returned `RECIPE_NOT_FOUND`. The Supabase-backed tools are now explicitly named
`supabase_recipe_search` and `supabase_recipe_execute` so they cannot be
confused with the separate registry. Typecheck, build, focused recipe/policy
tests, and diff checks pass after the rename.

The live Supabase row was then confirmed directly through REST with HTTP 200.
The remaining `RECIPE_NOT_FOUND` was traced to broker environment loading: the
MCP process can start with a working directory different from the repository,
so `.env` was not being found. The broker now loads `.env` from either the
current working directory or the path relative to the compiled module.

A direct compiled-repository check with both Supabase variables removed from
the process environment also loaded the approved recipe from the repository
relative `.env`, confirming the fallback path works.

Phase B changes are guidance and tool metadata only. They cannot measure or
control hidden model deliberation by themselves; the next recipe phase will add
structured route hints and reusable execution paths.

## 18. Phase C implementation result

Implemented on 2026-10-07:

- Added a typed Supabase REST repository using `SUPABASE_URL` and
  `SUPABASE_ANON_KEY` from the server environment.
- Added a bounded 30-second in-memory recipe cache so repeated lookups do not
  add a network round trip.
- Added `supabase_recipe_search` as a read-only MCP tool.
- Added compact `recipeHints` to enabled-tab listings when matching recipes are
  available, without returning full recipe steps in the tab list.
- Added safe best-effort behaviour: registry outages or missing configuration
  return no recipe hints and never block browser execution.
- Added Node `.env` loading for the local broker process.
- Replaced `supabase/schema.sql` with an idempotent registry schema covering
  families, recipes, versions, bindings, runs, and metrics.
- Added repository and tab-hint tests.

Checks:

- `npm run typecheck` passed.
- `npm run build` passed.
- Focused recipe/policy/bridge tests passed: 7 tests.
- `git diff --check` passed.

### Live registry verification

The user applied `supabase/schema.sql`. A read-only Supabase REST check now
returns HTTP 200 with an empty recipe list, confirming that the live
`public.recipes` table and API path are available. No recipe data has been
written yet.

## 19. Phase D implementation result

Implemented on 2026-10-07:

- Added a strict recipe-step schema allowing only two execution families in the
  first milestone:
  - parameterised timed input sequences;
  - fresh semantic find followed by a typed action.
- Added whole-value parameter substitution with bounded parameter count; raw
  string interpolation and arbitrary tool names are not accepted.
- Added current-tab context validation against recipe origin and page signature.
- Added fresh sequence/action IDs and fresh semantic refs at execution time;
  stored refs, snapshots, coordinates, and document IDs are never replayed.
- Added `supabase_recipe_execute` as one bounded MCP call that orchestrates existing
  God's Hand primitives and returns a redacted recipe-level receipt.
- Added best-effort run metric recording for success and failure/uncertain
  outcomes.
- Kept low-level tools as the fallback and preserved existing session/action
  journal/input-runner enforcement.

Checks:

- `npm run typecheck` passed.
- `npm run build` passed.
- Focused recipe/executor/policy/bridge tests passed: 9 tests.
- `git diff --check` passed.

Phase D is code-complete for execution, but live recipe execution is not yet
demonstrated because the live registry currently contains zero recipes. Phase E
will add structured candidate creation and promotion; a development seed recipe
or a manually inserted approved recipe is needed for the first live D test.

## 20. Phases E and F implementation result

Implemented on 2026-10-07:

### Phase E

- Added validated `recipe_candidate_create` MCP support.
- Added immutable version-1 creation alongside a candidate recipe row.
- Added `recipe_metrics` with bounded run-count, success-rate, uncertainty, and
  p50/p95 latency calculations.
- Added a guarded `recipe_promote` gate requiring at least 5 runs, at least 90%
  success, zero uncertain outcomes, and the latest 3 runs successful.
- Candidate creation accepts only the typed recipe step families and is told to
  exclude private values and volatile browser identifiers.

This is the first promotion layer. The invisible compiler now captures only
structured find/action and key-only sequence traces from the MCP boundary and
writes `trial` recipes asynchronously. It never reads model reasoning or page
payloads. Active-version rollback pointers and cross-site generalisation remain
later work because existing receipts intentionally omit raw input values.

### Phase F

- Added explicit semantic verification modes: `none`, `lightweight`, and
  `strict`.
- Added bounded `verificationTimeoutMs` (50–10,000 ms).
- Dispatch-only actions now skip the expensive post-action verification call.
- Lightweight checks use a short bounded budget; strict checks require an
  explicit expected condition.
- Contradictory combinations such as `none` plus `expected` are rejected.
- Recipe sequence submission is reported as `submitted` while queued/running,
  not falsely as completed.
- Champion/challenger statuses are now supported: new compiled paths become
  `trial`, the next verified successful execution promotes the route to
  `champion`, and the prior champion is retained as `retired` fallback data.
- The fixed five-run promotion gate was replaced by one verified success with
  zero uncertain outcomes; periodic exploration remains the next optimisation
  loop.

The existing uncertain-input and no-replay rules remain unchanged. A future
reliability increment should separate action-journal dispatch disposition from
verification disposition and repair native drag/mouseMove uncertainty.

Checks:

- `npm run typecheck` passed.
- `npm run build` passed.
- Focused E/F/compiler/policy/bridge tests passed: 12 tests.
- `git diff --check` passed.

## 21. Autonomous clean-route learning plan

The intended product behaviour is automatic learning from ordinary successful
user tasks. Users do not issue a training command, review every recipe, or
choose the fastest route. The system must save valid candidates automatically,
measure them on real matching executions, and select the fastest route that
remains reliable.

### 21.1 Correctness gap to close first

The current compiler is a prototype. It can create a semantic candidate after
an individual successful `find`/`act` call, but it does not yet know whether
that action belonged to a complete successful user task. A sequence completion
also represents dispatch completion, not necessarily the user's end-to-end
outcome. The current implementation must therefore not be treated as the final
learning policy.

Before broad automatic learning is enabled, replace per-action compilation with
run-level compilation and make the following states explicit:

```text
ordinary task
  → run started
  → structured actions and outcomes
  → verified task completion
  → clean candidate extraction
  → trial recipe
  → measured replay
  → champion or rejected/degraded recipe
```

### 21.2 Phase G — Run lifecycle and outcome contracts

**Goal:** give the compiler an end-to-end unit of work instead of isolated
successful tool calls.

Work:

1. Add a bounded `runId`/task correlation field to the host-to-MCP request
   context and all God's Hand receipts.
2. Add run lifecycle events: `started`, `action`, `verification`, `completed`,
   `failed`, and `outcome_unknown`.
3. Record only metadata: tool family, safe parameters, timing, result class,
   retry/fallback markers, and input disposition.
4. Add one explicit completion contract from the host/orchestrator. A tool
   dispatch receipt alone must never close a learning run.
5. Define outcome classes separately:
   - `dispatch_success` — input was delivered;
   - `verified_success` — the requested website state was observed;
   - `user_confirmed` — confirmation supplied by the user when the browser
     cannot verify audio or another external effect;
   - `failed` — the requested action did not complete;
   - `outcome_unknown` — input may have occurred but success is not known.

Exit criteria:

- A run can be opened and closed exactly once.
- An incomplete or uncertain run cannot produce a candidate.
- Receipts contain no raw reasoning, screenshots, credentials, or private page
  payloads.

Primary files:

```text
src/observability.ts
src/protocol.ts
src/bridge.ts
src/mcp.ts
src/recipes/types.ts
src/recipes/compiler.ts
```

### 21.3 Phase H — Deterministic clean candidate compiler

**Goal:** automatically save a clean recipe from a verified ordinary task.

Work:

1. Stop saving candidates from individual `recordAct` calls.
2. Aggregate the structured run until verified completion.
3. Classify every event as one of:
   - reusable successful step;
   - harmless discovery noise;
   - retry/fallback;
   - side-effectful failure;
   - uncertain input;
   - private or volatile data.
4. Reject the complete run if it contains an uncertain input or a
   side-effectful failure that could have changed page state.
5. Remove harmless failed searches and abandoned branches only when they are
   proven not to have changed state.
6. Compile only typed recipe steps supported by the current schema:
   - parameterised keyboard sequences;
   - fresh semantic find followed by an action.
7. Replace values with bounded parameters and remove tab IDs, document IDs,
   semantic refs, snapshots, capture IDs, coordinates, and private values.
8. Attach the exact context, preconditions, verification mode, and source run
   ID.
9. Save the candidate automatically as `trial`; do not require user approval.

Exit criteria:

- One successful task produces at most one equivalent candidate definition.
- A failed exploration cannot create a usable recipe.
- Candidate creation is asynchronous and adds no latency to the user's task.
- Candidate creation is idempotent for repeated receipts.

Primary files:

```text
src/recipes/compiler.ts
src/recipes/redaction.ts
src/recipes/service.ts
test/recipe-compiler.test.ts
```

### 21.4 Phase I — Candidate evaluation and route selection

**Goal:** let the system decide which route is cleanest and fastest.

The compiler decides whether a candidate is structurally clean. It does not
claim that the candidate is globally fastest. The evaluator decides that from
measured executions.

For each matching recipe version, record:

```text
verified successes
failures
uncertain outcomes
p50 and p95 execution time
fallback count
step count
last success/failure
```

Use these states:

```text
trial → champion
trial → rejected
champion → retired
champion → degraded
degraded → retired
```

Promotion policy:

1. A trial must first execute successfully through the real executor.
2. It must have zero uncertain outcomes.
3. It must meet the reliability floor for its family.
4. It may replace the champion only when its measured p95 latency is better,
   or when it provides a materially simpler route without reducing reliability.
5. Keep the previous champion as an immediate fallback.
6. Do not promote based on candidate creation alone.
7. Do not compare latency across different task families or materially
   different page contexts.

For the initial two families, use conservative defaults:

```text
music.keyboard_sequence: dispatch success required; audio is user-confirmed
semantic.button_click: verified website state required when available
```

The existing one-success promotion path must be replaced with this evaluator;
one success may make a candidate executable as a trial, but not the definitive
champion unless the family explicitly has no stronger verification available.

Primary files:

```text
src/recipes/service.ts
src/recipes/supabase-repository.ts
src/recipes/executor.ts
src/recipes/promotion.ts
test/recipe-promotion.test.ts
```

### 21.5 Phase J — Fast execution and bounded fallback

**Goal:** make the learned route faster without making failure recovery slow or
unsafe.

Work:

1. Return compact recipe hints with the selected tab/session context.
2. Use the local hot cache before a Supabase lookup.
3. Execute a matching champion in one bounded MCP call.
4. Resolve fresh tab, document, semantic target, action, and sequence IDs at
   execution time.
5. Skip observation and screenshots when the recipe has a proven direct route.
6. Use the existing low-level route as fallback only for safe pre-dispatch
   failures.
7. Never automatically replay an outcome-unknown action.
8. Mark a recipe degraded after a verified failure and retain the previous
   champion.
9. Keep fallback bounded: one reassessment, then clarification if the state is
   ambiguous.

Performance targets:

```text
warm recipe lookup: < 25 ms from local cache
recipe orchestration overhead: < 100 ms excluding browser dispatch
known keyboard task: no observation/capture before dispatch
known semantic task: at most one fresh find before act
recipe path: fewer model turns than the explored path
```

### 21.6 Phase K — Verification and benchmark proof

**Goal:** prove that the system is faster and more reliable, not merely that it
stores recipes.

Add tests for:

1. Clean three-step task creates one trial recipe.
2. Failed lookup followed by a successful route does not create a dirty recipe.
3. Wrong click, uncertain input, or side-effectful failure invalidates the run.
4. Private values are parameterised or excluded.
5. Candidate replay uses fresh references and IDs.
6. A trial is not promoted after candidate creation alone.
7. A faster unreliable candidate cannot replace a reliable champion.
8. Champion failure falls back once and marks the champion degraded.
9. Duplicate run receipts do not create duplicate recipes.
10. Supabase outage does not block the normal browser path.

Re-run the benchmark with fresh/reset fixtures and compare:

```text
time to first browser effect
total user-visible latency
p50/p95 latency
God's Hand tool-call count
model turns
retry/fallback count
verified success rate
uncertain outcome rate
```

Required scenarios:

```text
Musicca: direct note, melody, cold session, warm session
The Internet: Add Element semantic click
unknown/custom surface: bounded visual fallback
registry unavailable: low-level fallback
```

### 21.7 Rollout order

1. Keep current manual/seeded recipes working.
2. Implement and test run lifecycle contracts.
3. Disable per-action candidate writes.
4. Enable run-level trial creation for `music.keyboard_sequence` only.
5. Observe metrics without automatic champion replacement.
6. Enable promotion after replay and reliability thresholds pass.
7. Add `semantic.button_click` learning.
8. Enable bounded fallback and degradation handling.
9. Benchmark cold/warm paths against the recorded baseline.
10. Add more interaction families only after the first two meet the targets.

### 21.8 Definition of done

This work is complete only when all of the following are true:

- A normal successful user task automatically creates a sanitized trial recipe.
- No training instruction or user recipe approval is required.
- Dirty, uncertain, or incomplete explorations do not become usable recipes.
- The system chooses the fastest measured reliable route, not merely the latest
  route written to the database.
- A failed champion has a bounded safe fallback and rollback path.
- Shared Supabase storage survives broker restart and local-cache loss.
- Warm known tasks demonstrably avoid unnecessary observation and captures.
- The benchmark shows a real latency reduction and no regression in verified
  success or uncertain outcomes.

## 22. Autonomous-learning implementation result

Implemented on 2026-10-07:

- Replaced per-action candidate persistence with run-level compilation for
  explicitly bounded multi-step runs.
- Added implicit run capture for ordinary atomic keyboard actions and semantic
  clicks, so users do not need to issue a training command.
- Added automatic context recovery from semantic snapshot URLs when a tab list
  was not needed for the task.
- Added strict rejection of uncertain and side-effectful traces.
- Added idempotent completion and sanitized, parameterised candidate creation.
- Added `supabase_recipe_execute_matching`, which resolves the best matching
  champion/trial route for the current tab without requiring the model to search
  for a recipe ID first.
- Added champion-first route ranking and measured replay recording for queued
  keyboard dispatches.
- Added repeated-replay promotion, latency comparison, champion retention,
  degradation, and one bounded pre-dispatch fallback.
- Updated the God's Hand policy to state that recipe learning is automatic and
  must not be presented as a user training workflow.

Checks completed:

- `npm run typecheck` passed.
- `npm run build` passed.
- Focused recipe/policy tests passed: 23 tests.
- `git diff --check` passed.

Remaining before calling the end-to-end system complete:

1. Connect the surrounding host/orchestrator to provide explicit task
   completion for multi-step workflows whose final state cannot be inferred
   from an individual browser action.
2. Run the rebuilt broker and extension against a live enabled browser tab.
3. Verify that `supabase_recipe_execute_matching` performs a real warm-path
   execution without screenshots or broad observation.
4. Confirm the live Supabase schema has the promotion columns applied and that
   a candidate, replay runs, and champion transition can be read back.
5. Re-run the benchmark and record actual cold/warm latency and success data.

The full suite currently has three historical Phase 1 failures in
`test/phase1.test.ts` caused by the repository's earlier pairing-token contract
being removed while those tests still expect it. The new recipe and fast-path
tests pass; those unrelated failures should be repaired or the stale tests
updated before a clean full-suite gate is claimed.

## 23. Live smoke-test findings and reliability repair

The first post-restart live check was intentionally bounded:

1. Matching execution was attempted for `music.keyboard_sequence` on the
   enabled Musicca `/piano` tab.
2. The route failed safely with `RECIPE_NOT_FOUND`; no recipe was replayed.
3. Direct keyboard dispatch completed in approximately 107 ms, with two events
   dispatched and no uncertain native-input state.
4. A live registry search returned zero matching recipes.

This proved the browser primitive is fast, but did not prove the warm recipe
path because the live registry is empty and the direct extension primitive does
not itself run the MCP broker's compiler.

Reliability repairs added after that finding:

- Compiler context can be populated from `session_status` without requiring a
  model-visible tab-listing turn.
- Sequence/key paths asynchronously reconcile context and terminal status
  without replaying input.
- Dispatch-only learning is limited to the known Musicca piano adapter.
- Unverified semantic clicks no longer compile automatically.
- Semantic actions must correspond to a ref returned by the matching find.
- Pending/uncertain/mixed traces cannot produce partial recipes.
- Recipe execution monitors pending sequences before recording metrics or
  promoting a route.
- Returned failure states are handled like thrown failures.
- Fallback is blocked after any prior mutation or unknown input disposition.
- A sequence cannot be followed by another mutating recipe step while it is
  still asynchronous.

Focused post-repair checks:

- `npm run typecheck` passed.
- `npm run build` passed.
- Recipe/compiler/executor/promotion/registry/policy tests passed: 33 tests.
- `git diff --check` passed.

The next live check must go through the restarted MCP broker's normal tools so
the compiler can observe the action and write a candidate. A direct extension
primitive smoke test alone cannot populate the broker-owned compiler state.

## 24. Generic parameterization implementation result

Implemented on 2026-10-07:

- Added a reusable privacy-preserving parameterization engine for structured
  semantic traces.
- Generic compilation now supports safe typed actions for:
  - forms: fill, select, submit/click, and verified completion;
  - semantic controls: click, fill, select, press;
  - bounded semantic scrolling;
  - selector-based drag/drop when the structured trace contains stable source
    and target locators.
- Fill/select values are always replaced with runtime placeholders. They are
  never copied into the candidate, even when they look public.
- Parameter names are inferred from safe field labels, with bounded fallback
  names such as `value`, `selection`, and `key`.
- Candidate metadata now persists a parameter schema describing the runtime
  inputs without storing their values:

```json
{
  "email": { "type": "email", "required": true, "sensitive": true },
  "full_name": { "type": "text", "required": true, "sensitive": true }
}
```

- Recipe size was increased from four to sixteen bounded typed steps so normal
  multi-field forms and short workflows can be harvested without accepting
  unbounded traces.
- Added strict selector-only drag/drop recipe steps; screenshots and raw
  coordinates are not generalised into shared recipes.
- Supabase schema/repository support `parameter_schema_jsonb` while remaining
  compatible with the existing four Musicca rows.

Focused checks after this increment:

- `npm run typecheck` passed.
- `npm run build` passed.
- Generic recipe/compiler/executor/registry/semantic tests passed: 46 tests.
- Full suite: 57 passed, 3 historical Phase 1 pairing-token failures remain.
- `git diff --check` passed.

The attached Supabase screenshot shows four Musicca rows in the user's project,
which is consistent with the earlier successful harvesting run. The current
God's Hand live search endpoint in this session returned zero rows for the same
origin/family, so the broker/runtime connection is currently pointed at a
different or stale registry configuration. This is a live-environment mismatch,
not evidence that the compiler deleted the rows; it must be resolved before
claiming warm-path execution against the displayed project.

The generic compiler is intentionally broad over **structured typed actions**,
not opaque browser effects. A task can only become a reusable recipe when its
actions have fresh semantic targets or a safe typed sequence, its values can be
parameterised, and its completion is verified or explicitly user-confirmed.

## 25. Observe-to-act harvesting repair

The Google Form reproduction exposed a concrete integration gap:

```text
page_tabs_list
→ page_observe
→ page_act
```

The compiler only remembered targets returned by `page_find`, so an action using
a ref from `page_observe` was deliberately ignored. This explains why the form
was successfully filled but no candidate appeared; the SQL column was not the
cause.

Implemented repair:

- `page_observe` now feeds a bounded in-memory ref-to-label/role index into the
  compiler.
- `page_act` and `page_scroll` can resolve the selected tab from either the
  request or the bridge result, so omitted tab IDs are supported.
- Observed refs are converted into fresh semantic locators at compilation time;
  observation payloads, values, and stale refs are not persisted.
- Verified semantic completion is debounced for 1.5 seconds, allowing several
  fast form actions to join the same implicit run instead of compiling after the
  first verified field. This supports a form that is filled and left
  unsubmitted as a successful task when its fields were verified.
- Added a regression test for an observe-to-act Google Form trace with no
  explicit tab ID.

Checks after this repair:

- `npm run typecheck` passed.
- `npm run build` passed.
- Focused compiler/parameterization/executor/registry tests passed: 31 tests.
- `git diff --check` passed.

The rebuilt broker must be restarted once more before this repair is present in
the live MCP process. No form data needs to be entered again for the code-side
fix; the next normal verified form task is the live check.

Additional form-boundary repair:

- Safe fill/select traces may now close after a bounded idle period even when
  the user explicitly leaves the form unsubmitted.
- An unverified terminal click such as Submit/Delete/Pay still cannot close or
  compile a run.
- A verified terminal action uses `verified_success`; a fill-only idle boundary
  uses `dispatch_success`, so the receipt does not overclaim website success.
- A lone unverified click still does not create a recipe.

This matches the supplied reproduction: filled fields and option controls can
be harvested as a reusable draft recipe, while the form remains unsubmitted.

## 26. Recoverable trace distillation upgrade

Implemented on 2026-10-07:

- Removed idle-time completion from implicit learning runs. Agent reasoning
  pauses no longer close or discard a run.
- Added recoverable exploration handling:
  - stale refs/revisions and proven pre-dispatch target failures are ignored;
  - uncertain fill/select attempts remain provisional until the same stable
    target is successfully retried and a later internal observation confirms
    the final value;
  - uncertain irreversible clicks, drag/drop, and keyboard sequences still
    invalidate the run.
- Added target identity/fingerprint tracking, checked-state tracking, and
  value reconciliation from internal value-inclusive observations.
- Added repeated fill/select distillation so the final successful overwrite is
  retained rather than every failed/intermediate value.
- Added bounded 16-step semantic trace support and explicit overflow/missing
  target/context rejection instead of silent truncation.
- Added serial, revision-checked checkpoint writes using one stable source-run
    identity. A verified checkpoint can be saved while the run stays open for
    later reasoning and retries.
- Added `recipe_learning_status`, which reports bounded run counts, event/change
  counts, pending sequences, checkpoint revision, recipe ID, and write failure
  state without returning page values or credentials.
- Added registry diagnostics so configuration, schema, timeout, and write
  failures are no longer indistinguishable from an empty recipe registry.
- Added an internal non-model-visible observation after successful fill,
  select, and click actions so final values and checked states can be verified
  without requiring another agent reasoning turn.

### Required Supabase migration for idempotent checkpoints

The earlier `parameter_schema_jsonb` migration is not sufficient for the new
checkpoint path. Apply the following additional migration once:

```sql
alter table public.recipes add column if not exists source_run_key text;
create unique index if not exists idx_recipes_source_run_key
  on public.recipes (source_run_key)
  where source_run_key is not null;
```

Without this column, the compiler will intentionally report a safe registry
write/schema diagnostic rather than creating duplicate recipes on retries.

Verification after the upgrade:

- `npm run typecheck` passed.
- `npm run build` passed.
- Focused distillation/parameterization/registry/executor/policy tests passed:
  43 tests.
- `git diff --check` passed.

The live Google Form test should be repeated only after the `source_run_key`
migration is applied and the rebuilt broker is restarted. Then inspect
`recipe_learning_status` if no row appears; it distinguishes an open run,
rejected trace, and registry write failure without exposing the form data.

## 27. Supabase cold-start timeout repair

The first retest confirmed that trace distillation worked:

```text
Runs: 1
Open runs: 1
Event count: 8
Changed events: 8
Pending sequences: 0
Recipe ID: none
Write failed: yes
Registry: configured but unhealthy
Error: RECIPE_REGISTRY_TIMEOUT during read
```

The failure was in registry persistence, not form execution or trace
distillation. The repository's old 800 ms timeout was too short for a cold or
idle Supabase project, and the checkpoint's idempotency read timed out before
the write could start.

Implemented:

- default Supabase read budget increased to 3 seconds;
- background write budget increased to 5 seconds;
- caller-provided `timeoutMs` remains supported for tests/controlled deploys;
- browser execution remains independent of registry latency;
- learning status continues to expose the safe failure stage/code.

Checks after the timeout repair:

- `npm run typecheck` passed;
- focused registry/compiler/parameterization tests passed: 32 tests.

The rebuilt broker must be restarted for this timeout change to take effect.

## 28. Action-ID conflict distillation repair

The next live run showed the registry was healthy, but the compiler reported:

```text
Reason: uncertain_input
```

The trace contained repeated `page_act` attempts with the same action ID. The
God's Hand action journal rejected those attempts before dispatch with
`ACTION_ID_CONFLICT`. That is a recoverable pre-dispatch error, not uncertain
browser input.

Implemented:

- `ACTION_ID_CONFLICT` and `DUPLICATE_OPERATION` are now treated as harmless
  pre-dispatch exploration failures.
- Tool descriptions and the fast-path policy now explicitly require a fresh
  unique action ID for every distinct form field/action.
- Added a regression test proving a conflicted fill followed by a fresh retry
  still produces a sanitized candidate.

Checks:

- `npm run typecheck` passed;
- routing/compiler policy tests passed: 24 tests;
- `npm run build` passed;
- `git diff --check` passed.

The database smoke test using the service-role credential also confirms the
Supabase recipe and version upsert endpoints accept the new schema. Do not use
service-role credentials from the agent/browser workflow; the application
broker should continue using its configured server-side registry credential.

## 29. Reversible form-control uncertainty repair

The next live run showed the remaining failure was an uncertain radio/selection
click, while the registry was healthy:

```text
Registry: configured and healthy
Open runs: 1
Events: 7
Changed events: 6
Reason: uncertain_input
```

Implemented:

- An uncertain click on a tracked radio/checkbox control is now recoverable,
  just like a fill/select retry.
- The compiler waits for a fresh successful retry and final observed checked
  state before removing the uncertainty.
- Destructive buttons, submit/delete/pay actions, drag/drop, and unknown clicks
  remain blocking when their dispatch outcome is uncertain.
- Added a regression test for a failed radio click followed by a successful
  retry and checked-state observation.

Checks:

- `npm run typecheck` passed;
- compiler tests passed: 20 tests;
- `npm run build` passed;
- `git diff --check` passed.

The existing live run is already marked uncertain and cannot be retroactively
reclassified by the rebuilt compiler. Restart the broker, then perform one
fresh form run. The database and source-run schema are already fixed.
