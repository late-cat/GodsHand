# God's Hand

God's Hand is a local MCP browser bridge. This repository currently contains
**Phase 1 only**: a secure control-plane foundation that pairs a Manifest V3
extension with a loopback TypeScript broker.

Phase 1 deliberately does **not** inspect or modify web pages. It has no host
permissions, content scripts, screenshots, CDP input, arbitrary JavaScript,
cookies, or Native Messaging installer.

## Requirements

- Node.js 20 or newer.
- Chrome 116 or newer for the MV3 WebSocket lifecycle behavior used by the
  service-worker skeleton.

## Install and verify

```sh
npm ci
npm run typecheck
npm test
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

Phase 1 exposes two read-only tools:

- `bridge_health` — reads broker and connection state.
- `bridge_ping` — checks whether the paired extension answers a ping.

## Security boundaries in Phase 1

- The broker binds only to `127.0.0.1`.
- WebSocket upgrades require a configured Chrome-extension Origin and pairing
  token.
- The extension accepts only loopback `ws://` bridge URLs.
- Bridge messages are bounded, typed, versioned, and JSON-only.
- No page content or credentials are collected.
- No arbitrary code is evaluated.

See [`Implementation_Roadmap.md`](./Implementation_Roadmap.md) for the next
phase gates. Do not implement Phase 2 until the Phase 1 handshake has been
tested on the target machine.
