# Extension Onload Flow

How a client extension (using WebRig as an example) registers with Conduit on first load.

## Sequence Diagram

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│  Chrome Browser  │     │ Conduit Extension│     │   conduit.py    │     │ WebRig Extension │
│                  │     │  (service worker)│     │  (WS + native)  │     │  (service worker)│
└────────┬────────┘     └────────┬────────┘     └────────┬────────┘     └────────┬────────┘
         │                       │                       │                       │
         │  ══════════════════════════════════════════════════════════════════════
         │  ║ PHASE 1: Conduit boots (happens once, before any client)         ║
         │  ══════════════════════════════════════════════════════════════════════
         │                       │                       │                       │
         │  onInstalled/Startup  │                       │                       │
         ├──────────────────────>│                       │                       │
         │                       │                       │                       │
         │                       │  connectNative()      │                       │
         │                       │  ─────────────────────>  (Chrome launches     │
         │                       │  [1]                  │   conduit.py via      │
         │                       │                       │   native messaging)   │
         │                       │                       │                       │
         │                       │  {conduit_connected}  │                       │
         │                       │  ─────────────────────>                       │
         │                       │  [2]                  │                       │
         │                       │                       │── install_all_skills()│
         │                       │                       │   [3]                 │
         │                       │                       │   Reads conduit.json  │
         │                       │                       │   from each extension │
         │                       │                       │   Copies skills to    │
         │                       │                       │   ~/.claude/commands/ │
         │                       │                       │                       │
         │                       │                       │── Starts WS server    │
         │                       │                       │   on :8084            │
         │                       │                       │                       │
         │                       │  {ready, ws_port}     │                       │
         │                       │  <─────────────────────                       │
         │                       │  [4]                  │                       │
         │                       │                       │                       │
         │  ══════════════════════════════════════════════════════════════════════
         │  ║ PHASE 2: WebRig loads and registers                              ║
         │  ══════════════════════════════════════════════════════════════════════
         │                       │                       │                       │
         │  onInstalled/Startup  │                       │                       │
         ├───────────────────────────────────────────────────────────────────────>
         │                       │                       │                       │
         │                       │                       │   new ConduitExtension│
         │                       │                       │   Client({name:       │
         │                       │                       │    'webrig'})         │
         │                       │                       │  <────────────────────│
         │                       │                       │                  [5]  │
         │                       │                       │                       │
         │                       │                       │   client.connect()    │
         │                       │                       │  <────────────────────│
         │                       │                       │                  [6]  │
         │                       │                       │                       │
         │                       │                       │   WebSocket opened    │
         │                       │                       │   to ws://localhost   │
         │                       │                       │   :8084               │
         │                       │                       │  <═══════════════════>│
         │                       │                       │                  [7]  │
         │                       │                       │                       │
         │                       │                       │  {extension_connected │
         │                       │                       │   name: "webrig"}     │
         │                       │                       │  <────────────────────│
         │                       │                       │                  [8]  │
         │                       │                       │                       │
         │                       │                       │── Route envelope:     │
         │                       │                       │   Register "webrig"   │
         │                       │                       │   in extensions map   │
         │                       │                       │   [9]                 │
         │                       │                       │                       │
         │  ══════════════════════════════════════════════════════════════════════
         │  ║ PHASE 3: Conduit popup shows WebRig connected                    ║
         │  ══════════════════════════════════════════════════════════════════════
         │                       │                       │                       │
         │                       │  {get_status}         │                       │
         │  Popup polls ────────>│  ─────────────────────>                       │
         │                       │               [10]    │                       │
         │                       │                       │── Reads self.clients  │
         │                       │                       │   and self.extensions │
         │                       │                       │                       │
         │                       │  {status, connections:│                       │
         │                       │   [{name:"webrig",   │                       │
         │                       │     is_extension:true}│                       │
         │                       │  ]}                   │                       │
         │                       │  <─────────────────────                       │
         │                       │               [11]    │                       │
         │  <────────────────────│                       │                       │
         │  Popup renders        │                       │                       │
         │  "webrig (extension)" │                       │                       │
         │                       │                       │                       │
```

## Code References

### Phase 1: Conduit Boot (conduit's install routine)

| Step | File | Line | What happens |
|------|------|------|-------------|
| [1] | `conduit/src/service-worker/native-conduit.ts` | 103 | `chrome.runtime.connectNative('com.claude.conduit')` — Chrome launches conduit.py |
| [2] | `conduit/src/service-worker/native-conduit.ts` | 144-146 | Sends `{type: 'conduit_connected'}` over native messaging |
| [3] | `native-host/conduit.py` | 66-117 | `install_all_skills()` — reads `conduit.json` from each extension, copies skills/commands to `~/.claude/commands/` |
| [4] | `native-host/conduit.py` | 145 | `native_write({"type": "ready", "ws_port": DEFAULT_PORT})` — tells conduit extension the WS port |

### Phase 2: WebRig Registration (client extension using lib/)

| Step | File | Line | What happens |
|------|------|------|-------------|
| [5] | `extensions/webrig/src/service-worker/webSocketBridge.ts` | 16-18 | `new ConduitExtensionClient({name: 'webrig'})` — creates the client |
| [6] | `extensions/webrig/src/service-worker/webSocketBridge.ts` | 110-111 | `client.connect()` called from `initWebSocketBridge()` |
| [7] | `lib/extension/js/ws-client.ts` | 154-157 | `openSocket()` — `new WebSocket('ws://localhost:8084')` |
| [8] | `lib/extension/js/ws-client.ts` | 162-169 | On WS open, sends `{extension: 'webrig', method: 'extension_connected', params: {name: 'webrig'}}` |
| [9] | `native-host/conduit.py` | 366-373 | `route_envelope()` handles `extension_connected` — stores `self.extensions["webrig"] = client_id` |

### Phase 3: Status Display

| Step | File | Line | What happens |
|------|------|------|-------------|
| [10] | `conduit/src/service-worker/index.ts` | 27-38 | Popup sends `get_status`, service worker forwards to conduit.py via native messaging |
| [11] | `native-host/conduit.py` | 131-141 | `_get_connections_snapshot()` returns list of connected clients from `self.clients` |
