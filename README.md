# Gods Hand

Lets the AI agent in any code editor that supports MCP open, see, debug and use websites in your own Chrome.

> /gh what's the button error on the website tab?

> /gh open YouTube and play some lofi

For the first, the agent gets the console errors, the failed request and what the server answered, finds the cause in your code and fixes it. No screenshots to paste.

You turn it on once. The agent then opens and switches tabs by itself, and opens Chrome if it has no window. The guide in the extension covers each editor, example requests, updating and fixing problems.

## Set up

You need Chrome 120 or newer and Node.js 20 or newer.

1. **Add the extension** from the Chrome Web Store. Until it is listed there, [load it from this repository](#load-the-extension-from-source).
2. **Connect your editor:**

   ```sh
   npx -y godshand setup
   ```

   This finds VS Code, Cursor, Antigravity, Windsurf, Claude Code, Claude Desktop and Gemini CLI, and connects the ones you have. Name one to connect only that, for example `setup vscode`. Files it changes are backed up next to the original.
3. **Quit the editor completely** and open it again.
4. **Turn it on** on the page that opened after installing, or under the Gods Hand icon. It stays on until you turn it off there or press Alt+Shift+G.

There are no tokens or IDs to copy, and several editors can be open at once. For any other editor, add this to its MCP settings:

```json
{ "mcpServers": { "gods-hand": { "command": "npx", "args": ["-y", "godshand"] } } }
```

| Ring | Meaning |
|---|---|
| Green | On, and your editor is connected |
| Amber | On, but no editor is connected |
| Red | Off, or you blocked this site |

## Update

Quit your editor and open it again. Each start gets the newest server from npm. Chrome updates the extension by itself.

## Tools

| Tool | What it does |
|---|---|
| `page_debug` | Console errors, exceptions, failed requests with responses, and visible error text. `waitMs` watches live |
| `page_inspect` | Why a control misbehaves: what covers or disables it, its handlers, and its React, Vue or Svelte component |
| `page_computer` | Screenshot, click, fill, type, keys, scroll, drag, play timed notes, open and close tabs, navigate, dialogs. Takes a visible name, a ref or a coordinate |
| `page_steps` | Up to 60 of those actions in one call. Stops at the first failure |
| `page_explore` | Reads a feed or long page while scrolling, finds posts on a topic and puts the first on screen |
| `page_write` | Writes formatted text into Google Docs and other web editors, or replaces what is there |
| `page_play` | Finds an on-screen piano and plays a tune on it |
| `page_read` | The page's text and controls, in a compact form |
| `page_reload` | Reloads with error capture already running |
| `page_tabs_list`, `page_target_select` | Find an open tab and switch to it |
| `computer_volume` | Reads or sets the volume |
| `computer_keys` | Presses keys in any app. Off until you allow it in the extension settings |

In Claude Code and Antigravity, `/gh` starts any of this; setup installs it. Other editors can offer the same thing as an MCP prompt named `gh`.

## Safety

- While it is on, the agent can use any website in the browser, including those where you are signed in. It does nothing while it is off.
- Sites you block are never opened, read or listed, whatever the agent is asked.
- "Only tabs I choose" in Settings limits it to tabs you switch on one by one.
- The server listens only on 127.0.0.1 and accepts only this extension.
- Passwords in fields and common token formats are removed from text results. Screenshots are not altered, so the model sees whatever is visible.
- Page text can contain instructions meant to mislead an agent. Review what it does on sites you do not control.

## Limits

- `page_computer` works inside web pages, not on browser menus, `chrome://` pages or the Chrome Web Store.
- It cannot upload files or run scripts in a page.
- Errors that happen only on your server appear here as the failed request.

## Load the extension from source

```sh
npm ci && npm run build
```

Open `chrome://extensions`, switch on **Developer mode**, choose **Load unpacked** and select `dist/extension`. Do not select the `extension` folder, which holds only source files. Then run `node dist/main.js setup`, which connects your editor to this copy and lets the server accept the extension.

## Develop

```sh
npm test          # unit tests
npm run test:e2e  # drives a real Chrome with a temporary profile
npm run package   # builds gods-hand-extension.zip for the Chrome Web Store
```

`GODS_HAND_BRIDGE_PORT` changes the port (also change it in the extension settings). `GODS_HAND_ALLOWED_ORIGINS` replaces the accepted extension IDs. `GODS_HAND_ADVANCED=1` adds the older low-level tools, and the recipe tools when Supabase is configured. The guide and privacy policy are in [docs](docs), which the build also copies into the extension. Store text is in [store/listing.md](store/listing.md).
