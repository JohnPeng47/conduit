# ConduitEnvelope Protocol

## Format

Every message flowing through conduit uses this envelope:

```json
{
  "extension": "webrig",
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "ts": 1714200000000,
  "method": "tool_call",
  "params": {"tool": "screenshot", "args": {}},
  "result": null,
  "error": null
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `extension` | string | yes | Target/source extension name for routing |
| `id` | string | yes | UUID for request/response correlation |
| `ts` | number | yes | Unix timestamp in milliseconds |
| `method` | string | yes | RPC method name |
| `params` | object | request only | Method parameters |
| `result` | any | response only | Success response data |
| `error` | object | response only | `{code: number, message: string}` |

## Routing Rules

conduit.py routes envelopes based on the sender type and envelope content:

### 1. Registration (not forwarded)

```
{method: "extension_connected", params: {name: "webrig"}}
{method: "agent_connected", params: {name: "my-agent"}}
```

Handled by conduit.py to register the connection. Not forwarded.

### 2. Request from agent → extension

```
Agent sends:    {extension: "webrig", method: "tool_call", id: "abc", params: {...}}
conduit.py:     stores pending_requests["abc"] = agent_id, forwards to webrig
Extension:      receives envelope, processes, responds with same id
```

The `extension` field determines which registered extension receives the message.

### 3. Response from extension → agent

```
Extension sends: {extension: "webrig", method: "tool_call", id: "abc", result: {...}}
conduit.py:      sees result/error present, looks up pending_requests["abc"], routes to agent
```

Responses are matched by `id`. The agent's `request()` call resolves.

### 4. Internal handling

If `extension` doesn't match any registered extension (e.g. `"_conduit"`), conduit.py handles the method internally:

- `get_status` — returns connected clients and pool status
- `query` — executes via agent pool
- `warm_pool` — pre-warms agent pool
- `set_storage_root` — configures chat storage path
- `get_chat_history` — reads chat history from filesystem

### 5. Ping/pong (relay-level)

```
{method: "ping"}  →  conduit.py responds with {method: "pong"} directly
```

Never forwarded to extensions. Handled at the relay level.

## Extension-Specific Methods

Extensions define their own methods. conduit.py doesn't validate them — it just routes by `extension` name:

### WebRig

| Method | Direction | Description |
|--------|-----------|-------------|
| `tool_call` | agent → ext | Execute a browser tool |
| `list_tools` | agent → ext | List available tools |
| `list_tab_groups` | agent → ext | List Chrome tab groups |

### Annotation

| Method | Direction | Description |
|--------|-----------|-------------|
| `query` | ext → conduit | Send query to agent pool |
| `warm_pool` | ext → conduit | Pre-warm agent sessions |
| `get_chat_history` | ext → conduit | Fetch saved chat history |

## Message Logging

Every envelope is logged to `~/.conduit/messages.jsonl`:

```jsonl
{"ts":1714200000,"dir":"in","ext":"webrig","method":"tool_call","id":"abc","from":"12345"}
{"ts":1714200001,"dir":"fwd","ext":"webrig","method":"tool_call","id":"abc","from":"12345"}
{"ts":1714200050,"dir":"out","ext":"webrig","method":"tool_call","id":"abc","from":"67890"}
```

Directions: `in` (received), `fwd` (forwarded to extension), `out` (response sent back).
