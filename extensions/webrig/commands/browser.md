# Browser Control via WebSocket Conduit

You have access to a Chrome browser via the Claude browser extension's WebSocket Conduit. Use the helper script `~/.claude/commands/browser-ws-client.py` to interact with it.

## IMPORTANT: First Call in Session

**On the first browser command in any session**, you MUST call `list-browsers` first:

```bash
python ~/.claude/commands/browser-ws-client.py list-browsers
```

- If **one browser** is connected: proceed normally, no `--browser` flag needed.
- If **multiple browsers** are connected: ask the user which one to use, then pass `--browser EMAIL` on all subsequent calls.
- If **zero browsers** are connected: tell the user to check that Chrome + the extension are running.

Once resolved, remember the browser for the rest of the session. Do NOT call `list-browsers` again or ask the user again — just use `--browser EMAIL` on every call if there were multiple.

## Usage

```bash
# List connected browsers (do this FIRST)
python ~/.claude/commands/browser-ws-client.py list-browsers

# Discover available tools and their schemas
python ~/.claude/commands/browser-ws-client.py list-tools
python ~/.claude/commands/browser-ws-client.py list-tools --verbose  # includes full input schemas

# Call a tool
python ~/.claude/commands/browser-ws-client.py call <tool-name> --args '{"key": "value"}'

# Call a tool with no arguments
python ~/.claude/commands/browser-ws-client.py call <tool-name>

# Target a specific browser (when multiple connected)
python ~/.claude/commands/browser-ws-client.py call <tool-name> --browser user@gmail.com --args '...'

# Target a specific tab
python ~/.claude/commands/browser-ws-client.py call <tool-name> --args '...' --tab-id 123

# Increase timeout for slow operations
python ~/.claude/commands/browser-ws-client.py call <tool-name> --args '...' --timeout 60
```

## IMPORTANT: Always Use `tabs_create`, Not `navigate`

When you need to open a URL, **always use `tabs_create`** (opens a new tab) instead of `navigate` (replaces the current tab). `navigate` steals focus from whatever tab the user is currently working in, which is disruptive. Only use `navigate` if the user explicitly asks you to reuse the current tab.

**Always pass a `name`** when calling `tabs_create`. The `name` becomes the Chrome tab group label — keep it to 2 words max, describing the task (e.g. `"API Docs"`, `"Bug Report"`, `"PR Review"`).

## Session Capture

Sessions record all tool calls and network requests (XHR/Fetch with full headers and response bodies) for later analysis or workflow creation.

```bash
# Start a session — begins network capture, reloads the active tab
python ~/.claude/commands/browser-ws-client.py start-session <session-name>

# All subsequent tool calls are automatically logged to the session
python ~/.claude/commands/browser-ws-client.py call screenshot
python ~/.claude/commands/browser-ws-client.py call click --args '{"x": 100, "y": 200}'

# End the session — stops capture, writes session file, prints its path
python ~/.claude/commands/browser-ws-client.py end-session
```

Session files are saved to `.webrig/sessions/<cwd-path>/` where `<cwd-path>` encodes the working directory with `~~` separators.

### After Ending a Session

After a session ends, use the AskUserQuestion tool to ask the user:

**"Would you like to create a workflow from this session?"**

Options:
1. **Analyze session to create a workflow** — Analyze the session file, extract the network request sequence, identify required cookies, and generate a reusable workflow skill.
2. **Skip** — Do not create a workflow.
3. **Custom instructions** — Let the user provide specific instructions for how the workflow should be created (e.g. which requests to include, what output format to use).

### Creating a Workflow

When creating a workflow from a session:

1. **Read the session file** at the path printed by `end-session`.
2. **Analyze the network requests** — identify the API calls (XHR/Fetch), their sequence, required headers, request bodies, and response patterns.
3. **Identify required cookies** — determine which session cookies are needed for authentication by examining request headers (Cookie, Authorization, etc.).
4. **Draft a workflow description** — print a human-readable summary of the workflow:
   - What the workflow does (purpose)
   - The sequence of API requests it will make
   - What cookies/auth tokens are required
   - What JSON output it will return
5. **Ask the user to verify** — use AskUserQuestion to confirm the workflow description is correct, or let them add comments/corrections.
6. **Generate the workflow** — create a `.md` skill file in the `.webrig/workflows/` directory. The workflow should:
   - Be a Claude skill (markdown file) that instructs Claude to replay the network requests via `javascript` tool calls (using fetch)
   - Accept required cookies/auth tokens as input
   - Return a structured JSON output
   - Include error handling for failed requests
7. **Auto-verify** — execute the generated workflow to confirm it returns valid JSON. Report results.

## Workflow

1. Run `list-browsers` to see connected browsers and disambiguate if needed
2. Run `list-tools --verbose` to discover available tools and their expected arguments
3. Use the tool schemas to construct correct `--args` JSON for each call
4. The `--args` parameter takes a JSON string
5. WebSocket port is auto-detected from `.webrig/port` file (default 8083)
