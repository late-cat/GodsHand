# Chrome Web Store listing

**Name:** GodsHand (kept short because Chrome shows it in the "started debugging this browser" bar)
**Category:** Developer Tools
**Summary (132 characters max):** Lets your AI code editor see, debug and control the browser tabs you switch on. Works with any editor that supports MCP.

## Description

Your AI editor writes the code, but it can't see what happens in the browser. GodsHand shows it.

Click the icon on a tab to switch it on, then ask in your editor: "What's the button error on this page?"

**It debugs.** Your editor gets console errors, crashes with stack traces, failed requests with the server's response, and the error text on screen. It can inspect a button to find what blocks it and which component draws it. It can also watch while you reproduce a problem.

**It acts.** Your editor can click, type, fill in forms, scroll, drag, use shortcuts and play timed notes, with screenshots to check the result.

**You stay in control.**
- Only the tabs you switch on, plus localhost pages if you leave that setting on.
- A ring around the icon shows the state of each tab: green means your editor can use it, amber means no editor is connected, red means off.
- A look-only mode, separate switches for screenshots, volume and keyboard, and a list of recent activity.

**Set up once.** Run `npx -y godshand setup` in a terminal. It connects VS Code, Cursor, Antigravity, Windsurf, Claude Code, Claude Desktop and Gemini CLI. Requires Node.js 20 or newer.

There is no account. GodsHand talks only to a program on your own computer, which passes results to your editor. Your editor may send them to its AI provider.

## Single purpose

Let the user's own AI code editor view, debug and operate browser tabs that the user has switched on.

## Permission reasons

- **debugger:** reads console errors and failed requests, takes screenshots, and sends clicks and keys to tabs that are switched on.
- **scripting:** reads the text and controls of those tabs.
- **Host access to http and https sites:** a tab that the user switched on keeps working when it moves to another site. Tabs that are off are never read.
- **storage:** keeps settings and, until Chrome closes, the recent activity list.
- **alarms:** reconnects to the editor after Chrome puts the extension to sleep.

## Data use

Handles website content and user activity in tabs that are switched on. It goes only to the GodsHand program on the same computer, over 127.0.0.1. The developer receives nothing. A public privacy policy page stating this is required before publishing.

## Images

`screenshot-1.png` to `screenshot-3.png` (1280x800) and `promo-small.png` (440x280).
