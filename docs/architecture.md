# Architecture

## System Overview

Conduit is a WebSocket relay that connects Chrome browser extensions to host-side agents (Claude Code, CLI scripts, etc). It consists of three layers:

```
┌──────────────────────────────────────────────────────────┐
│                     Chrome Browser                        │
│                                                          │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐   │
│  │   Conduit     │  │   WebRig     │  │  Annotation  │   │
│  │  Extension    │  │  Extension   │  │  Extension   │   │
│  │              │  │              │  │              │   │
│  │  Launches    │  │  40 browser  │  │  Claude.ai   │   │
│  │  conduit.py  │  │  tools       │  │  annotator   │   │
│  │  via native  │  │              │  │              │   │
│  │  messaging   │  │  Connects    │  │  Connects    │   │
│  └──────┬───────┘  │  via WS      │  │  via WS      │   │
│         │          └──────┬───────┘  └──────┬───────┘   │
│         │                 │                 │            │
└─────────┼─────────────────┼─────────────────┼────────────┘
          │ stdio           │ WS              │ WS
          │                 │                 │
┌─────────▼─────────────────▼─────────────────▼────────────┐
│                    conduit.py                             │
│                                                          │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐     │
│  │  Native Msg  │  │  WS Server  │  │   Message   │     │
│  │  Loop        │  │  :19840     │  │   Logger    │     │
│  │  (stdio)     │  │             │  │  (JSONL)    │     │
│  └─────────────┘  └──────┬──────┘  └─────────────┘     │
│                          │                               │
│  ┌───────────────────────▼───────────────────────┐      │
│  │            Envelope Router                     │      │
│  │                                                │      │
│  │  agent → extension:  route by extension name   │      │
│  │  extension → pool:   handle internally         │      │
│  │  response → agent:   match by envelope id      │      │
│  └────────────────────────────────────────────────┘      │
│                          │                               │
│  ┌───────────────────────▼───────────────────────┐      │
│  │            Agent Pool (Claude Code)            │      │
│  │            3 pre-warmed sessions               │      │
│  └────────────────────────────────────────────────┘      │
│                                                          │
└──────────────────────────────────────────────────────────┘
          ▲
          │ WS
          │
┌─────────┴────────────────────────────────────────────────┐
│                    Host Agents                            │
│                                                          │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐   │
│  │  Claude Code  │  │  Python CLI  │  │  Custom      │   │
│  │  (via skill)  │  │  script      │  │  agent       │   │
│  └──────────────┘  └──────────────┘  └──────────────┘   │
└──────────────────────────────────────────────────────────┘
```

## Components

### Conduit Extension (`conduit/`)

The only extension with `nativeMessaging` permission. Its sole job is launching and monitoring `conduit.py`. It provides:

- Native messaging connection to keep conduit.py alive
- Status popup showing host health and connected clients
- Reconnect button to restart conduit.py

It does NOT relay messages or know about tool calls.

**Key files:**
- `conduit/src/service-worker/native-conduit.ts` — native messaging lifecycle
- `conduit/src/popup/status.ts` — polls conduit.py for connection status

### conduit.py (`native-host/conduit.py`)

The central relay process. Runs as a native messaging host launched by Chrome.

- **WS server** on port 19840 (scans `CONDUIT_PORT_LIST` if taken)
- **Envelope routing** — routes `ConduitEnvelope` messages by `extension` field
- **Message logging** — writes every envelope to `~/.conduit/messages.jsonl`
- **Skill installation** — reads `conduit.json` from each extension, copies skills to `~/.claude/commands/`
- **Agent pool** — manages Claude Code CLI sessions for the annotation extension

### WebRig Extension (`extensions/webrig/`)

Browser automation tooling. Provides 40 tools (click, screenshot, navigate, etc.) to host agents.

- Connects to conduit.py via `ConduitExtensionClient` from `lib/extension/js/ws-client.ts`
- Handles `tool_call`, `list_tools`, `list_tab_groups` methods
- Keepalive alarm every 25s prevents Chrome from suspending the service worker
- Ships `browser-ws-client.py` CLI for Claude Code integration

### Annotation Extension (`extensions/annotation/`)

Claude.ai chat annotator. Lets users select text on claude.ai and ask questions about it.

- Content script on `claude.ai/chat/*` with shadow DOM isolation
- "Ask Claude" bubble on text selection → AgentChatBox sidebar
- Sends `query`, `warm_pool`, `get_chat_history` methods to conduit.py
- Agent pool on host side executes queries via Claude Code CLI

### Shared Library (`lib/`)

```
lib/
├── types.ts                    # ConduitEnvelope, ConduitManifest, CONDUIT_PORT_LIST
├── client/
│   ├── js/
│   │   ├── types.ts            # Tool-specific helper types for agents
│   │   └── ws-client.ts        # ConduitAgentClient (for CLI/scripts)
│   └── python/
│       └── conduit_client.py   # ConduitClient + ConduitCLICommand (for Python agents)
└── extension/
    └── js/
        └── ws-client.ts        # ConduitExtensionClient (for Chrome extension SWs)
```

## Data Flow

### Agent calls a browser tool

```
Claude Code → browser-ws-client.py
  → ws://localhost:19840
  → conduit.py receives envelope {extension: "webrig", method: "tool_call", ...}
  → routes to webrig WS connection
  → webrig extension executes tool via Chrome APIs
  → responds with {result: {...}, id: same_id}
  → conduit.py matches id, routes back to agent
  → browser-ws-client.py prints result
```

### Annotation extension sends a query

```
User selects text on claude.ai
  → content script → service worker
  → ws://localhost:19840
  → conduit.py receives {extension: "annotation", method: "query", ...}
  → no extension named "_annotation" registered (it IS the sender)
  → handles internally via agent pool
  → spawns Claude Code CLI with context
  → responds with {result: {response: "..."}}
  → annotation service worker → content script → AgentChatBox
```
