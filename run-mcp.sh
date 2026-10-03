#!/usr/bin/env bash
export GODS_HAND_PAIRING_TOKEN="super-secret-token-12345"
export GODS_HAND_ALLOWED_ORIGINS="chrome-extension://khopgbnimbjbmjcnfcpgibenfgkfeida"
export GODS_HAND_BRIDGE_PORT="8765"
exec /usr/local/bin/node /Users/bapi/omnirush.ai/gods-hand/dist/main.js
