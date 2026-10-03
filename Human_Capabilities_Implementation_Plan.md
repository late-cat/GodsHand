# God's Hand: Human Capabilities Upgrade Plan (Phase 7)

This plan outlines the roadmap for transforming God's Hand from a basic click/type automation tool into a **Superhuman Hardware Simulator**, giving the agent true human-like capabilities over the browser via the Chrome DevTools Protocol (CDP) `Input` domain.

## Overview of Capabilities

The agent is currently limited to instant point-and-click actions and basic string injection. To interact with complex modern web apps (like dynamic menus, games, rich text editors, and lazy-loaded feeds), it needs the ability to:
1. Move the mouse smoothly to trigger hover states.
2. Press hardware keys and chords (e.g., `Shift+Arrow`, `Tab`, `Escape`).
3. Scroll physical mouse wheels to bypass lazy-loading blocks.
4. Chain mouse presses for dragging and dropping elements.

---

## Part 1: True Hardware Typing (`page_key_press`)
**Goal:** Allow the agent to use the keyboard exactly like a human, instead of just pasting strings.

1. **`debugger-controller.ts`:**
   - Add a `pressKey(tabId, key, modifiers)` method that uses `Input.dispatchKeyEvent`.
   - Map string representations (e.g., `"Meta+ArrowDown"`) to raw hardware keycodes and modifier bitmasks.
2. **`schemas.ts`:**
   - Add a `page_key_press` tool schema that accepts `key` combinations.
3. **`mcp.ts`:**
   - Expose the tool to the agent.
   - Instruct the agent to use `Tab` and `Enter` for rapid form navigation.

## Part 2: Smooth Cursor Movement (`page_mouse_move`)
**Goal:** Allow the agent to hover over elements to reveal hidden menus and tooltips before clicking.

1. **`debugger-controller.ts`:**
   - Add a `moveMouse(tabId, x, y, duration)` method that uses `Input.dispatchMouseEvent({ type: "mouseMoved" })`.
   - *Optional:* Implement a Bezier curve path generator to make the mouse movement look human-like to anti-bot systems.
2. **`schemas.ts`:**
   - Add a `page_mouse_move` tool schema that accepts `x` and `y` coordinates.
3. **`mcp.ts`:**
   - Expose the tool and update `TIERED_POLICY` to instruct the agent to move the mouse to uncover hidden UI states.

## Part 3: Physical Scrolling (`page_mouse_wheel`)
**Goal:** Replace the instant DOM `scrollIntoView` with physical mouse wheel spins to properly trigger lazy-loading feeds (like Twitter and Infinite Scrollers).

1. **`debugger-controller.ts`:**
   - Add a `scrollWheel(tabId, x, y, deltaX, deltaY)` method that uses `Input.dispatchMouseEvent({ type: "mouseWheel" })`.
2. **`page-agent.ts`:**
   - Modify the existing `scroll` request to fallback to `scrollWheel` if `scrollIntoView` fails to load new content.
3. **`schemas.ts`:**
   - Add a direct `page_mouse_wheel` tool for explicit agent control over the feed momentum.

## Part 4: Drag and Drop Capabilities
**Goal:** Allow the agent to click, hold, drag, and release.

1. **`debugger-controller.ts`:**
   - Add `mouseDown(tabId, x, y)` and `mouseUp(tabId, x, y)` methods.
2. **`mcp.ts`:**
   - Add a `page_drag_and_drop` compound tool that orchestrates `mouseDown` -> `moveMouse` -> `mouseUp`.

---

## Execution Strategy

We will build these out systematically. I recommend starting with **Part 2 (Smooth Cursor Movement)** and **Part 1 (True Hardware Typing)**, as these will yield the most immediate results for complex web interaction.

When you are ready, I can begin writing the code for Part 1 & 2!
