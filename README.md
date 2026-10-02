# God's Hand

God's Hand is a local MCP browser bridge. The repository includes the Phase 1
control-plane foundation plus the Phase 2–4 semantic observation,
deterministic execution, and complex-browser-surface engine.

The extension requires an explicit user action on a tab before it injects the
page agent. Observation is non-mutating. Native clicks require the optional
Chrome debugger permission. Screenshots, WebMCP, Native Messaging packaging,
and remote/cloud MCP access remain later roadmap work.

## Requirements

- Node.js 20 or newer.
- Chrome 120 or newer for MV3 alarms and the current service-worker behavior
  used by the
  service-worker skeleton.

## Install and verify

```sh
npm ci
npm run typecheck
npm run build
```

The unpacked extension is written to `dist/extension`.

## Run the local broker

Use a high-entropy token and keep it out of source control:

```sh
export GODS_HAND_PAIRING_TOKEN="$(openssl rand -hex 24)"
export GODS_HAND_ALLOWED_ORIGINS="chrome-extension://YOUR_EXTENSION_ID"
export GODS_HAND_BRIDGE_PORT="8765"
node dist/main.js
```

The broker writes diagnostics to stderr so its stdout remains available for
MCP stdio JSON-RPC traffic. Check local health from another terminal:

```sh
curl -fsS http://127.0.0.1:8765/healthz
```

## Load and pair the extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select `dist/extension`.
4. Copy the extension ID into `GODS_HAND_ALLOWED_ORIGINS`, then restart the
   broker if it was already running.
5. Open the extension's **Details → Extension options**.
6. Enter the same pairing token and save.
7. On a tab you want the agent to control, click the God's Hand toolbar icon.
   This creates the tab-scoped user-authorized session and injects the semantic
   page agent into available frames.

The service worker will connect to `ws://127.0.0.1:8765/bridge` and complete a
versioned hello handshake. The broker health endpoint should then report
`"connected":true`.

## MCP client configuration

Configure an MCP client to launch the built broker directly, not through
`npm`, so npm's human-readable startup output cannot enter the stdio channel:

```json
{
  "mcpServers": {
    "gods-hand": {
      "command": "node",
      "args": ["/absolute/path/to/gods-hand/dist/main.js"],
      "env": {
        "GODS_HAND_PAIRING_TOKEN": "replace-with-local-token",
        "GODS_HAND_ALLOWED_ORIGINS": "chrome-extension://YOUR_EXTENSION_ID",
        "GODS_HAND_BRIDGE_PORT": "8765"
      }
    }
  }
}
```

The broker exposes these initial tools:

- `bridge_health` — reads broker and connection state.
- `bridge_ping` — checks whether the paired extension answers a ping.
- `page_session_status` — reports the user-authorized tab session.
- `page_observe` — returns non-mutating semantic snapshots.
- `page_find` — searches semantic controls.
- `page_scroll` — scrolls or brings a semantic reference into view.
- `page_act` — performs typed, revision-checked actions.
- `page_wait` — waits for semantic state instead of arbitrary sleeps.

## Security boundaries

- The broker binds only to `127.0.0.1`.
- WebSocket upgrades require a configured Chrome-extension Origin and pairing
  token.
- The extension accepts only loopback `ws://` bridge URLs.
- Bridge messages are bounded, typed, versioned, and JSON-only.
- Page values are omitted unless explicitly requested and sensitive input values
  are redacted.
- No arbitrary code is evaluated and no DOM pruning or ID injection occurs.
- Page text is returned as untrusted data; it is not treated as instructions.

See [`Implementation_Roadmap.md`](./Implementation_Roadmap.md) for phase gates
and the remaining screenshot, WebMCP, packaging, and evaluation work.
