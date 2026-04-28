# Port Discovery

## Port List

Both conduit.py and client extensions use a shared list of well-known ports. This eliminates the need for port configuration — both sides scan the same list.

```
CONDUIT_PORT_LIST = [19840, 19851, 19862, 19873, 19884, 19895, 19906, 19917, 19928, 19939]
```

Ports are spread across the 19840-19939 range to minimize collision with other services.

**Defined in:**
- `lib/types.ts` (TypeScript, source of truth)
- `native-host/conduit.py` (Python, mirrored)
- `lib/client/python/conduit_client.py` (Python client, mirrored)
- `extensions/webrig/commands/browser-ws-client.py` (CLI, mirrored)

## Server Side (conduit.py)

On startup, conduit.py tries each port in order:

```
for port in CONDUIT_PORT_LIST:
    try bind(port)  → success → use this port
    except in use   → try next
```

If all 10 ports are taken, conduit.py fails with an error.

The actual port is written to `~/.conduit/port` for fallback discovery.

```
~/.conduit/port    →    "19840"
```

## Client Side (ConduitExtensionClient)

Browser extensions scan ports on connect:

```
for port in CONDUIT_PORT_LIST:
    try WebSocket(ws://localhost:{port})
        → on open:   connected, register, done
        → on error:  try next port

all ports failed → wait (exponential backoff) → scan again
```

The client scans all 10 ports without delay between attempts. Only after exhausting the full list does it apply backoff before rescanning.

## Client Side (Python CLI)

`browser-ws-client.py` tries:
1. Port from `~/.conduit/port` file (if exists)
2. Full `CONDUIT_PORT_LIST` scan

```python
ports_to_try = [file_port] + CONDUIT_PORT_LIST
for port in ports_to_try:
    try connect(port) → success
```

## Keepalive

Chrome MV3 aggressively suspends service workers (~30 seconds of inactivity). When suspended, the WebSocket closes.

WebRig uses a `chrome.alarms` keepalive that fires every 25 seconds:

```
chrome.alarms.create('conduit-keepalive', {periodInMinutes: 25/60})

on alarm → if not connected → reconnect (port scan)
```

This ensures the extension stays connected to conduit.py even when Chrome tries to suspend the service worker.
