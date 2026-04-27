#!/usr/bin/env python3
"""
CLI client for the Claude browser extension WebSocket Conduit.

Usage:
    python browser-ws-client.py list-browsers
    python browser-ws-client.py list-tools [--browser EMAIL]
    python browser-ws-client.py call <tool-name> [--args '{"key": "value"}'] [--browser EMAIL] [--tab-id N]
    python browser-ws-client.py call navigate --args '{"url": "https://example.com"}'
    python browser-ws-client.py call screenshot
    python browser-ws-client.py call click --args '{"x": 100, "y": 200}'
    python browser-ws-client.py start-session <name> [--browser EMAIL] [--tab-id N]
    python browser-ws-client.py end-session
"""

import argparse
import asyncio
import json
import os
import platform
import sys
import uuid
from datetime import datetime, timezone


# Must match lib/types.ts CONDUIT_PORT_LIST
CONDUIT_PORT_LIST = [19840, 19851, 19862, 19873, 19884, 19895, 19906, 19917, 19928, 19939]
DEFAULT_PORT = CONDUIT_PORT_LIST[0]


def get_ws_host():
    """Return the WebSocket host. Always localhost — use --host to override."""
    return '127.0.0.1'


def get_ws_port():
    """Read the actual server port from the .conduit/port file, fall back to default."""
    port_file = os.path.join(get_app_dir(), 'port')
    try:
        with open(port_file) as f:
            return int(f.read().strip())
    except (FileNotFoundError, ValueError):
        return DEFAULT_PORT


# ── App data directory ────────────────────────────────────────────

def get_app_dir():
    """Get the .conduit app data directory (matches conduit.py logic)."""
    system = platform.system()
    if system == 'Windows':
        base = os.environ.get('LOCALAPPDATA', os.path.expanduser('~'))
        return os.path.join(base, '.conduit')
    elif system == 'Darwin':
        return os.path.expanduser('~/Library/Application Support/.conduit')
    else:
        return os.path.expanduser('~/.local/share/.conduit')


# ── Session state helpers ────────────────────────────────────────

def get_webrig_dir():
    """Get the webrig-specific data directory for sessions/workflows."""
    return os.path.join(get_app_dir(), 'webrig')


def cwd_to_session_path(cwd):
    """Convert a CWD path to a session subfolder name using ~~ separator.

    C:\\Users\\jpeng\\project -> C-~~Users~~jpeng~~project
    /home/user/project -> home~~user~~project
    """
    # Normalize to forward slashes
    cwd = cwd.replace('\\', '/')
    # Replace : with - (for Windows drive letters)
    cwd = cwd.replace(':', '-')
    # Strip leading/trailing slashes
    cwd = cwd.strip('/')
    # Replace / with ~~
    return cwd.replace('/', '~~')


def get_active_session_path():
    """Path to the active session state file."""
    return os.path.join(get_webrig_dir(), 'active_session.json')


def get_session_log_path(session_state):
    """Path to the running session log file (JSONL)."""
    webrig_dir = get_webrig_dir()
    return os.path.join(webrig_dir, session_state['log_file'])


def load_active_session():
    """Load the active session state, or None if no session is active."""
    path = get_active_session_path()
    if not os.path.exists(path):
        return None
    try:
        with open(path) as f:
            return json.load(f)
    except (json.JSONDecodeError, IOError):
        return None


def save_active_session(state):
    """Save active session state."""
    path = get_active_session_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        json.dump(state, f, indent=2)


def clear_active_session():
    """Remove the active session state file."""
    path = get_active_session_path()
    if os.path.exists(path):
        os.remove(path)


def append_to_session_log(session_state, entry):
    """Append a JSON entry to the session log file."""
    log_path = get_session_log_path(session_state)
    os.makedirs(os.path.dirname(log_path), exist_ok=True)
    with open(log_path, 'a') as f:
        f.write(json.dumps(entry) + '\n')


def read_session_log(session_state):
    """Read all entries from the session log file."""
    log_path = get_session_log_path(session_state)
    if not os.path.exists(log_path):
        return []
    entries = []
    with open(log_path) as f:
        for line in f:
            line = line.strip()
            if line:
                entries.append(json.loads(line))
    return entries


# ── Tool call helper ─────────────────────────────────────────────

async def call_tool(ws, tool_name, tool_args=None, tab_id=None, browser=None, timeout=30):
    """Send a tool_call and wait for the result."""
    tool_use_id = str(uuid.uuid4())
    msg = {
        'type': 'tool_call',
        'tool': tool_name,
        'args': tool_args or {},
        'tool_use_id': tool_use_id,
    }
    if tab_id:
        msg['tab_id'] = tab_id
    if browser:
        msg['browser'] = browser

    await ws.send(json.dumps(msg))
    resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=timeout))
    return resp


# ── Main run ─────────────────────────────────────────────────────

def get_workflows_dir():
    """Get the .webrig/workflows directory."""
    return os.path.join(get_webrig_dir(), 'workflows')


def list_workflows():
    """List all workflow .md files with their titles."""
    wf_dir = get_workflows_dir()
    if not os.path.isdir(wf_dir):
        print('No workflows directory found.')
        return

    files = sorted(f for f in os.listdir(wf_dir) if f.endswith('.md'))
    if not files:
        print('No workflows found.')
        return

    print(f'{len(files)} workflow(s):')
    for fname in files:
        name = fname[:-3]  # strip .md
        # Extract title from first markdown heading
        title = name
        try:
            with open(os.path.join(wf_dir, fname), 'r', encoding='utf-8') as f:
                for line in f:
                    line = line.strip()
                    if line.startswith('# '):
                        title = line[2:].strip()
                        break
        except OSError:
            pass
        print(f'  - {name}  ({title})')


def show_workflow(name):
    """Print the full contents of a workflow file."""
    wf_dir = get_workflows_dir()

    # Try exact match first, then case-insensitive
    target = os.path.join(wf_dir, f'{name}.md')
    if not os.path.isfile(target):
        # Case-insensitive search
        if os.path.isdir(wf_dir):
            for fname in os.listdir(wf_dir):
                if fname.lower() == f'{name.lower()}.md':
                    target = os.path.join(wf_dir, fname)
                    break

    if not os.path.isfile(target):
        print(f'ERROR: Workflow "{name}" not found.', file=sys.stderr)
        print(f'Run list-workflows to see available workflows.', file=sys.stderr)
        sys.exit(1)

    with open(target, 'r', encoding='utf-8') as f:
        print(f.read())


async def run(args):
    # Handle local-only commands (no WebSocket needed)
    if args.command == 'list-workflows':
        list_workflows()
        return
    elif args.command == 'show-workflow':
        show_workflow(args.workflow_name)
        return

    import websockets

    host = args.host or get_ws_host()
    port = args.port or get_ws_port()
    url = f'ws://{host}:{port}'

    try:
        async with websockets.connect(url, open_timeout=5) as ws:
            if args.command == 'list-browsers':
                await ws.send(json.dumps({'type': 'list_browsers'}))
                resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
                browsers = resp.get('browsers', [])
                if not browsers:
                    print('No browsers connected.')
                else:
                    print(f'{len(browsers)} browser(s) connected:')
                    for b in browsers:
                        print(f'  - {b["email"]} ({b["tools_count"]} tools)')

            elif args.command == 'list-tab-groups':
                await ws.send(json.dumps({'type': 'list_tab_groups'}))
                resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
                groups = resp.get('groups', [])
                if not groups:
                    print('No tab groups found.')
                else:
                    # Group by browser profile
                    by_browser = {}
                    for g in groups:
                        browser = g.get('browser', 'unknown')
                        by_browser.setdefault(browser, []).append(g)

                    print(f'{len(groups)} tab group(s) across {len(by_browser)} profile(s):')
                    for browser, browser_groups in by_browser.items():
                        print(f'\n  {browser}:')
                        for g in browser_groups:
                            title = g.get('title', 'Untitled')
                            tabs = g.get('tabs', [])
                            print(f'    [{title}] ({len(tabs)} tab{"s" if len(tabs) != 1 else ""})')
                            for t in tabs:
                                print(f'      - {t.get("title", "")}  {t.get("url", "")}')

            elif args.command == 'list-tools':
                msg = {'type': 'list_tools'}
                if hasattr(args, 'browser') and args.browser:
                    msg['browser'] = args.browser
                await ws.send(json.dumps(msg))
                resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
                tools = resp.get('tools', [])
                browser = resp.get('browser', '')
                note = resp.get('note', '')
                header = f'{len(tools)} tools available'
                if browser:
                    header += f' ({browser})'
                print(f'{header}:')
                for t in tools:
                    print(f'  - {t}')
                if note:
                    print(f'\nNote: {note}')
                # Print schemas if verbose
                if args.verbose:
                    schemas = resp.get('tool_schemas', [])
                    for s in schemas:
                        print(f'\n{s.get("name", "?")}:')
                        print(json.dumps(s, indent=2))

            elif args.command == 'call':
                tool_args = json.loads(args.args) if args.args else {}
                tool_use_id = str(uuid.uuid4())

                msg = {
                    'type': 'tool_call',
                    'tool': args.tool_name,
                    'args': tool_args,
                    'tool_use_id': tool_use_id,
                }
                if args.tab_id:
                    msg['tab_id'] = args.tab_id
                if args.browser:
                    msg['browser'] = args.browser

                # Log to session if one is active
                session = load_active_session()
                if session:
                    append_to_session_log(session, {
                        'type': 'tool_call',
                        'tool': args.tool_name,
                        'args': tool_args,
                        'tool_use_id': tool_use_id,
                        'timestamp': datetime.now(timezone.utc).isoformat(),
                    })

                await ws.send(json.dumps(msg))
                resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=args.timeout))

                # Log result to session
                if session:
                    # Don't log huge content (like screenshots) in full
                    log_content = resp.get('content', '')
                    if isinstance(log_content, str) and len(log_content) > 10000:
                        log_content = log_content[:10000] + '... (truncated)'
                    append_to_session_log(session, {
                        'type': 'tool_result',
                        'tool': args.tool_name,
                        'tool_use_id': tool_use_id,
                        'content': log_content,
                        'is_error': resp.get('is_error', False),
                        'timestamp': datetime.now(timezone.utc).isoformat(),
                    })

                if resp.get('is_error'):
                    print(f'ERROR: {resp.get("content", "Unknown error")}', file=sys.stderr)
                    sys.exit(1)
                else:
                    print(resp.get('content', ''))

            elif args.command == 'start-session':
                # Check for existing active session
                existing = load_active_session()
                if existing:
                    print(f'ERROR: Session "{existing["name"]}" is already active. '
                          f'Run end-session first.', file=sys.stderr)
                    sys.exit(1)

                # Call start_session_capture tool on the extension
                resp = await call_tool(
                    ws, 'start_session_capture', {},
                    tab_id=args.tab_id, browser=args.browser, timeout=30,
                )

                if resp.get('is_error'):
                    print(f'ERROR: {resp.get("content", "Unknown error")}', file=sys.stderr)
                    sys.exit(1)

                # Build session state
                now = datetime.now(timezone.utc)
                timestamp_str = now.strftime('%Y-%m-%dT%H-%M-%S')
                cwd = os.getcwd()
                cwd_path = cwd_to_session_path(cwd)
                log_file = os.path.join(
                    'sessions', cwd_path, f'{args.session_name}-{timestamp_str}.jsonl',
                )

                session_state = {
                    'name': args.session_name,
                    'started_at': now.isoformat(),
                    'cwd': cwd,
                    'browser': args.browser,
                    'tab_id': args.tab_id,
                    'log_file': log_file,
                }
                save_active_session(session_state)

                print(f'Session "{args.session_name}" started.')
                print(f'Network capture active. All tool calls will be logged.')
                print(f'Run end-session when done.')

            elif args.command == 'end-session':
                session = load_active_session()
                if not session:
                    print('ERROR: No active session.', file=sys.stderr)
                    sys.exit(1)

                # Call stop_session_capture tool on the extension
                resp = await call_tool(
                    ws, 'stop_session_capture', {},
                    tab_id=session.get('tab_id'),
                    browser=session.get('browser'),
                    timeout=60,
                )

                if resp.get('is_error'):
                    print(f'ERROR stopping capture: {resp.get("content", "")}',
                          file=sys.stderr)
                    # Continue anyway to save what we have

                # Read the tool call log
                tool_calls = read_session_log(session)

                # Parse network capture from the stop response
                network_data = None
                content = resp.get('content', '')
                if isinstance(content, str):
                    try:
                        network_data = json.loads(content)
                    except (json.JSONDecodeError, TypeError):
                        pass

                # Build final session file
                now = datetime.now(timezone.utc)
                final_session = {
                    'name': session['name'],
                    'started_at': session['started_at'],
                    'ended_at': now.isoformat(),
                    'cwd': session['cwd'],
                    'tool_calls': tool_calls,
                    'network_capture': network_data,
                }

                # Write final session file (replace .jsonl with .json)
                webrig_dir = get_webrig_dir()
                final_path = os.path.join(
                    webrig_dir,
                    session['log_file'].replace('.jsonl', '.json'),
                )
                os.makedirs(os.path.dirname(final_path), exist_ok=True)
                with open(final_path, 'w') as f:
                    json.dump(final_session, f, indent=2)

                # Clean up log file and active session
                log_path = get_session_log_path(session)
                if os.path.exists(log_path):
                    os.remove(log_path)
                clear_active_session()

                print(f'Session "{session["name"]}" ended.')
                print(f'Session file: {final_path}')

            elif args.command == 'force-end-session':
                # Force-stop extension-side capture even without local state
                resp = await call_tool(
                    ws, 'stop_session_capture', {'force': True},
                    browser=getattr(args, 'browser', None),
                    timeout=60,
                )

                if resp.get('is_error'):
                    print(f'Extension: {resp.get("content", "")}', file=sys.stderr)
                else:
                    print('Extension-side capture stopped.')

                # Also clean up local state if it exists
                session = load_active_session()
                if session:
                    log_path = get_session_log_path(session)
                    if os.path.exists(log_path):
                        os.remove(log_path)
                    clear_active_session()
                    print(f'Cleaned up local session state for "{session["name"]}".')
                else:
                    print('No local session state to clean up.')

    except ConnectionRefusedError:
        print(f'ERROR: Cannot connect to {url}. Is the browser extension running?', file=sys.stderr)
        sys.exit(1)
    except asyncio.TimeoutError:
        print('ERROR: Timed out waiting for response.', file=sys.stderr)
        sys.exit(1)


def main():
    parser = argparse.ArgumentParser(description='Claude browser extension WS client')
    parser.add_argument('--host', default=None, help='WebSocket host (auto-detected for WSL)')
    parser.add_argument('--port', type=int, default=None, help='WebSocket port (auto-detected from .webrig/port)')

    sub = parser.add_subparsers(dest='command', required=True)

    sub.add_parser('list-browsers', help='List connected browsers by Chrome profile email')
    sub.add_parser('list-tab-groups', help='List tab groups across all browser profiles')
    sub.add_parser('list-workflows', help='List saved browser workflows')
    show_wf = sub.add_parser('show-workflow', help='Print a workflow file')
    show_wf.add_argument('workflow_name', help='Workflow name (filename without .md)')

    list_parser = sub.add_parser('list-tools', help='List available browser tools')
    list_parser.add_argument('--verbose', '-v', action='store_true', help='Show full tool schemas')
    list_parser.add_argument('--browser', '-b', default=None, help='Target browser by email')

    call_parser = sub.add_parser('call', help='Call a browser tool')
    call_parser.add_argument('tool_name', help='Tool name (e.g. navigate, click, screenshot)')
    call_parser.add_argument('--args', default=None, help='Tool arguments as JSON string')
    call_parser.add_argument('--tab-id', type=int, default=None, help='Target tab ID')
    call_parser.add_argument('--browser', '-b', default=None, help='Target browser by email')
    call_parser.add_argument('--timeout', type=int, default=30, help='Response timeout in seconds')

    session_start = sub.add_parser('start-session', help='Start a capture session')
    session_start.add_argument('session_name', help='Name for the session')
    session_start.add_argument('--tab-id', type=int, default=None, help='Target tab ID')
    session_start.add_argument('--browser', '-b', default=None, help='Target browser by email')

    sub.add_parser('end-session', help='End the active capture session')

    force_end = sub.add_parser('force-end-session',
                               help='Force-stop extension capture and clean up (recovery)')
    force_end.add_argument('--browser', '-b', default=None, help='Target browser by email')

    args = parser.parse_args()
    asyncio.run(run(args))


if __name__ == '__main__':
    main()
