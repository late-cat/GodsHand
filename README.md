# Gods Hand

Lets the AI agent in your code editor use your own Chrome: open websites, find out why a page is broken, click and type, and write documents.

![Gods Hand popup: one switch, and a button to block a site](media/overview.png)

Works with VS Code, Cursor, Antigravity, Claude Code, Claude Desktop, Windsurf, Gemini CLI, and other editors that support MCP.

## How it works

![Your request goes from the editor through the Gods Hand server to your Chrome, and what was found travels back](media/how-it-works.svg)

The agent works in your own Chrome, with the tabs and sign-ins you already have, so there is no second browser to set up.

## Install

You need Chrome 120 or newer and [Node.js](https://nodejs.org) 20 or newer. There is no account, token or ID to set up.

### 1. Run the setup

Open a terminal and run:

```sh
npx -y godshand setup
```

This connects the editors on your computer and puts the extension in a folder named `gods-hand-extension` in your home folder. Files it changes are backed up next to the original.

### 2. Add the extension to Chrome

Open `chrome://extensions`, then:

![Chrome's extensions page with Developer mode marked 1 and Load unpacked marked 2](media/load.png)

1. Switch on **Developer mode** and leave it on. Chrome stops the extension without it.
2. Click **Load unpacked** and choose the `gods-hand-extension` folder in your home folder. On a Mac, press Cmd+Shift+H in the dialog to go there.

### 3. Turn it on

A page opens. Turn on the switch. It stays on until you turn it off.

![The setup page with the switch turned on](media/turn-on.png)

### 4. Restart your editor and ask

Quit the editor completely, open it again, and try this in its chat:

> Use Gods Hand to open Hacker News and tell me the top three stories

The ring around the extension's icon shows the state:

| Ring | Meaning |
|---|---|
| Green | On, and your editor is connected |
| Amber | On, but no editor is connected |
| Red | Off, or you blocked this site |

<details>
<summary>Connect one editor only, or one that is not listed</summary>

Name it: `npx -y godshand setup cursor`. The names are `vscode`, `cursor`, `antigravity`, `claude-code`, `claude-desktop`, `windsurf` and `gemini`.

For any other editor, add this to its MCP settings:

```json
{ "mcpServers": { "gods-hand": { "command": "npx", "args": ["-y", "godshand"] } } }
```

</details>

## What to ask for

Anything you would do in a browser yourself. Some examples:

| To | Ask |
|---|---|
| Fix a broken page | The Save button does nothing on my open tab. Find out why and fix it. |
| Find out what just broke | Something just went wrong on my localhost page. What happened? |
| Get the line to fix | Why does saving fail? *(Start your server with `npx godshand run npm run dev` and the answer names the line in your code.)* |
| Check your site's safety | Is my site safe? Check for leaked keys, weak settings, and whether one user can read another's data. |
| See it on a phone | What breaks on a phone-sized screen? |
| Find out why it is slow | Why is this page slow? |
| Check who is shut out | Can people use this page with a keyboard or a screen reader? |
| Be told when it breaks | Watch my localhost page and tell me the moment something breaks. |
| Change what you point at | Make this bigger. *(Then click it on the page.)* |
| Test your own page | Try to break my localhost page and list what fails. |
| Repeat a chore | Watch me fill in the weekly report, then do it yourself next time. |
| Be told | Send me a notification when this deploy is done. |
| Catch an error live | Watch the tab while I reproduce the problem. |
| Write a document | Write a one-page summary of this project in a new Google Doc, with headings and a table. |
| Search a feed | Go through my LinkedIn feed and find five posts about AI. |
| Do something on a site | Open YouTube, play Despacito and set the quality to 1080p. |

Mention Gods Hand in the first request, so the agent does not open a browser of its own. In Claude Code and Antigravity you can also start with `/gh`.

## Debugging

![Findings on a broken shop page: a server error with its reason, a crash, a hidden error, an order sent twice and more](media/debug.png)

The agent sees what the browser sees while you use the page:

- **Errors:** crashes with the file and line you wrote (through source maps), failed requests with the server's answer, blocked requests, and messages on screen.
- **The cause on your server:** start your server with `npx godshand run` in front of your usual command, for example `npx godshand run npm run dev`. It runs as always, and when a request fails the agent also gets what the server printed, the line in your own file, and the code around it. Nothing leaves your computer.
- **Answers that only look fine:** a "200 OK" whose content says it failed, which the page then ignores.
- **Errors your code hides:** exceptions that are caught and never shown.
- **Problems without any error:** values such as NaN shown to users, buttons covered by something invisible, orders sent twice, old answers replacing new ones, unreadable or cut-off text, messages outside the screen, freezes and memory leaks.
- **Why a control does not work:** what covers or disables it, its handlers, and the React, Vue or Svelte component behind it.

In our own test page with 20 planted faults, it finds all 20. Real projects are harder: it cannot know what your page is *meant* to do, and faults that stay inside your server show up only as a failed or wrong answer.

## Demos

**Drawing.** About 1,500 mouse actions each, in an online Paint program, in under two minutes. Shown sped up.

| Robot | Birds |
|---|---|
| ![A robot in a space city being drawn step by step](media/draw-robot.gif) | ![Three birds on a branch being drawn step by step](media/draw-birds.gif) |

**Music.** Gemini in Antigravity playing an online piano:

![Piano keys being pressed, several at a time](media/piano.gif)

## Updates

Nothing to do. When your editor starts, it gets the newest version from npm. The extension's folder is updated too, and the extension restarts itself within a minute, when no work is running.

## Stay in control

While Gods Hand is on, the agent can use any website in this browser, **including sites where you are signed in**. What it reads goes to your editor, which may send it to its AI provider.

![Settings: one switch, all websites or only chosen tabs, and a list of blocked sites](media/control.png)

- **Turn it off** under the icon or with Alt+Shift+G. Running work stops at once.
- **Block sites** it should never open or read, such as your bank, email and password manager.
- **Only tabs I choose**, in Settings, limits it to tabs you switch on one by one.
- Password fields and common kinds of keys are removed from text. Screenshots are not altered.
- Web pages can contain text meant to mislead an agent. Watch what it does where money or private information is involved.

The server listens only on your own computer and accepts only this extension. Read the [privacy policy](docs/privacy.html).

## Fixing problems

| Problem | Do this |
|---|---|
| The ring stays amber | Quit the editor completely and open it again |
| The extension is gone from Chrome | Switch on Developer mode at `chrome://extensions` |
| The agent opens another browser | Start the request with "Use Gods Hand" |
| `npx` is not found | Install Node.js, then open a new terminal |

## Tools

| Tool | What it does |
|---|---|
| `page_debug` | Errors with the line you wrote, failed requests with responses, and problems that raise no error. `waitMs` watches live. `include` adds why the page is slow, what shuts out keyboard and screen-reader users, or what breaks at phone size |
| `page_rewind` | What just happened: the last clicks, requests, errors and changes, with what broke, what led to it, and what your server printed |
| `page_safety` | How well your page protects its visitors and you: keys left in the page, weak sign-in cookies, missing protective headers, old libraries, data that answers without a sign-in, and, with two accounts, one user being handed another's data. Each finding comes with its fix |
| `page_break` | Tries to break your own page with odd input, double clicks and a bad network. Finds buttons that do nothing, and saves that fail without telling the user. Gives the steps to repeat each fault |
| `page_inspect` | Why a control misbehaves: what covers or disables it, its handlers, and its React, Vue or Svelte component. With `pick` you click the thing you mean |
| `page_learn` | Watches you do a task once, then repeats it by name |
| `page_watch` | Watches a tab and sends you a notification when something happens, or whenever your page breaks |
| `page_computer` | Screenshot, click, fill, type, keys, scroll, drag, play timed notes, open and close tabs, navigate, dialogs, wait for words or an address. Takes a visible name, a ref or a coordinate |
| `page_steps` | Up to 60 of those actions in one call. Stops at the first failure |
| `page_explore` | Reads a feed or long page while scrolling, finds posts on a topic and puts the first on screen |
| `page_write` | Writes formatted text into Google Docs and other web editors, or replaces what is there |
| `page_play` | Finds an on-screen piano and plays a tune on it |
| `page_read` | The page's text and controls, in a compact form. `find` returns only the lines with certain words, `tail` the end of a log |
| `page_fetch` | Reads an API answer, a log or another page of the same site with your sign-in, without leaving the page |
| `page_reload` | Reloads with error capture already running |
| `page_tabs_list`, `page_target_select` | Find an open tab and switch to it |
| `computer_volume` | Reads or sets the volume |
| `computer_keys` | Presses keys in any app. Off until you allow it in the extension settings |

In Claude Code and Antigravity, `/gh` starts any of this; setup installs it. Other editors can offer the same thing as an MCP prompt named `gh`.

## Limits

- It works on web pages, not on browser menus, `chrome://` pages or the Chrome Web Store.
- It cannot upload files, and it does not get past "are you human" checks.
- Tested on macOS. Windows and Linux are supported but less tested.

## Develop

```sh
npm ci
npm run build
npm test             # unit tests
npm run test:e2e     # drives a real Chrome with a temporary profile (macOS)
npm run test:update  # checks that an installed extension updates itself (macOS)
```

To run it from source, load `dist/extension` in Chrome and run `node dist/main.js setup`. The `extension` folder holds only source files.

Raise the version in `package.json` and push to `main`: GitHub tests it and uploads it to npm, where the owner approves it before anyone gets it.

`GODS_HAND_BRIDGE_PORT` changes the port (also change it in the extension's settings). `GODS_HAND_ALLOWED_ORIGINS` replaces the accepted extension IDs. `GODS_HAND_ADVANCED=1` adds the older low-level tools. The guide and privacy policy are in [docs](docs), and text for the Chrome Web Store is in [store/listing.md](store/listing.md).

## Licence

Copyright (c) 2026 Bapi Mondal (late-cat). All rights reserved.

Gods Hand is free for anyone to use, also at work, and the source is here for you to read. You may not copy, republish, change and share, sell, or present it as your own without written permission. The [licence](LICENSE) has the exact terms.

Bug reports and ideas are welcome as [issues](https://github.com/late-cat/GodsHand/issues). Code contributions are not accepted at the moment.
