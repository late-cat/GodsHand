?# Chrome Web Store listing

What to enter at https://chrome.google.com/webstore/devconsole. Upload `gods-hand-extension.zip`, which `npm run package` builds.

## Store listing tab

**Name** (from the package): Gods Hand. It is short because Chrome shows it in the "started debugging this browser" bar.

**Summary** (from the package): Lets your AI code editor open, use and debug websites in your own Chrome.

**Description:**

Your AI editor writes the code, but it can't see what happens in the browser. Gods Hand connects the two.

Turn it on once, then just ask in your editor: "The Save button does nothing on my open tab. Find out why and fix it." Or: "Open YouTube and play some lofi."

WHAT IT CAN DO
• Debug: console errors, crashes with stack traces, failed requests with the server's answer, and the error text on screen. It can find what blocks a button and which component draws it.
• Browse: open websites, switch between tabs and work across several of them.
• Use the page: click, type, fill in forms, scroll, drag, use shortcuts and check the result.
• Write: formatted text in Google Docs and other web editors.
• Play: tunes on on-screen pianos.

SET UP ONCE
1. Add this extension and turn it on.
2. Run this in a terminal (Node.js 20 or newer): npx -y godshand setup
3. Quit your editor and open it again.

Setup connects VS Code, Cursor, Antigravity, Claude Code, Claude Desktop, Windsurf and Gemini CLI. Other editors that support MCP can be added by hand. The guide in the extension has the steps for each one.

YOU STAY IN CONTROL
• It does nothing until you turn it on. One click turns it off and stops the agent at once.
• While it is on, the agent can use any website in this browser, including sites where you are signed in. Block the ones it should never open, such as your bank.
• Prefer to decide tab by tab? Choose "Only tabs I choose" in Settings.
• A ring around the icon shows the state: green means on and connected, amber means no editor is connected, red means off.
• You can let the agent look but not touch, turn off screenshots, and see a list of recent activity.

PRIVACY
There is no account and no analytics. The extension talks only to a program on your own computer, which passes results to your editor. Your editor may send them to its AI provider.

While a tab is in use, Chrome shows a bar saying that Gods Hand started debugging this browser. This is Chrome's standard notice for extensions that can debug pages.

**Category:** Developer Tools
**Language:** English
**Store icon:** `extension/icon128.png`
**Screenshots, in order:** `screenshot-1.png` to `screenshot-5.png`
**Small promo tile:** `promo-small.png`
**Homepage URL:** the public address of `docs/index.html` (not hosted yet)
**Support:** turn on the Support tab in the developer dashboard. The guide and privacy policy send people there.

## Privacy tab

**Single purpose:** Let the user's own AI code editor view, debug and operate websites in the user's browser while the user has the extension turned on.

**Permission reasons:**

- **debugger:** Reads console errors and failed requests, takes screenshots, and sends clicks and keys to the pages the agent works on. These are the main functions, and no other API provides them.
- **scripting:** Reads the text and controls of the pages the agent works on. When asked, it also reads other addresses of the same site, such as a log file, and on request checks the page's own scripts, headers and cookie settings for security mistakes. On localhost and on sites the user lists as their own it also keeps the last two minutes of clicks, requests and errors in the page, for finding out what just went wrong.
- **tabGroups:** Keeps the tabs that the agent opens together in a named group, so that the user can tell them from their own.
- **storage:** Keeps settings and, until Chrome closes, the recent activity list.
- **alarms:** Reconnects to the editor after Chrome puts the extension to sleep.
- **Host permission (http and https sites):** The user asks their agent to work on websites of their choice, which cannot be known in advance. Nothing is read while the extension is off, and sites that the user blocks are never read.

**Remote code:** No, I am not using remote code.

**Data use:** Tick *Website content*, *User activity* and *Web history* (the address and title of open tabs are checked to show the right status). The pages an agent works on can hold other kinds of personal information, so also tick *Personally identifiable information*. Tick all three statements at the end.

**Privacy policy URL:** the public address of `docs/privacy.html`. Required. It is not hosted yet, because this repository is private.

## Test instructions tab

1. Install Node.js 20 or newer and an editor that supports MCP, for example VS Code.
2. Run `npx -y godshand setup` in a terminal, then restart the editor.
3. Turn on the switch on the page that opened after installing, or under the Gods Hand icon. The ring turns green.
4. In the editor's agent chat, ask: "Use Gods Hand to open Hacker News and tell me the top three stories".

No account or password is needed.
