#!/usr/bin/env python3
"""
CLI client for the WebRig browser extension via Conduit.

Usage:
    python browser-ws-client.py list-tools
    python browser-ws-client.py list-tools --verbose
    python browser-ws-client.py call <tool-name> --args '{"key": "value"}'
    python browser-ws-client.py call screenshot
    python browser-ws-client.py call click --args '{"x": 100, "y": 200}'
    python browser-ws-client.py list-tab-groups
    python browser-ws-client.py start-session <name>
    python browser-ws-client.py end-session
"""

import argparse
import asyncio
import json
import os
import platform
import sys
import time
import uuid
from datetime import datetime, timezone

# Must match lib/types.ts CONDUIT_PORT_LIST
CONDUIT_PORT_LIST = [19840, 19851, 19862, 19873, 19884, 19895, 19906, 19917, 19928, 19939]
DEFAULT_PORT = CONDUIT_PORT_LIST[0]

EXTENSION_NAME = 'webrig'


def get_ws_host():
    return '127.0.0.1'


def get_ws_port():
    """Read the actual server port from the .conduit/port file, fall back to default."""
    port_file = os.path.join(get_app_dir(), 'port')
    try:
        with open(port_file) as f:
            return int(f.read().strip())
    except (FileNotFoundError, ValueError):
        return DEFAULT_PORT


# -- Envelope helpers --

def envelope(method, params=None, extension=EXTENSION_NAME):
    """Build a ConduitEnvelope."""
    env = {
        'extension': extension,
        'id': str(uuid.uuid4()),
        'ts': int(time.time() * 1000),
        'method': method,
    }
    if params is not None:
        env['params'] = params
    return env


async def ws_connect(host, port):
    """Connect to conduit, trying port list if specified port fails."""
    import websockets

    # Try specified port first
    ports_to_try = [port] if port else []
    # Then try the port from file
    file_port = get_ws_port()
    if file_port not in ports_to_try:
        ports_to_try.append(file_port)
    # Then try the full list
    for p in CONDUIT_PORT_LIST:
        if p not in ports_to_try:
            ports_to_try.append(p)

    last_error = None
    for p in ports_to_try:
        url = f'ws://{host}:{p}'
        try:
            ws = await websockets.connect(url, open_timeout=2)
            # Identify as agent
            await ws.send(json.dumps(envelope('agent_connected', {'name': 'browser-cli'}, '_agent')))
            return ws
        except (ConnectionRefusedError, OSError, asyncio.TimeoutError) as e:
            last_error = e
            continue

    print(f'ERROR: Cannot connect to conduit on any port. Last error: {last_error}', file=sys.stderr)
    sys.exit(1)


async def request(ws, method, params=None, timeout=30, extension=EXTENSION_NAME):
    """Send an envelope and wait for response matched by id."""
    env = envelope(method, params, extension=extension)
    msg_id = env['id']
    await ws.send(json.dumps(env))

    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            raw = await asyncio.wait_for(ws.recv(), timeout=max(0.1, deadline - time.time()))
            resp = json.loads(raw)
            # Match by id
            if resp.get('id') == msg_id:
                if 'error' in resp:
                    raise RuntimeError(resp['error'].get('message', 'Unknown error'))
                return resp
            # Also accept tool_result matched by tool_use_id in params
            result = resp.get('result', {})
            if isinstance(result, dict) and result.get('tool_use_id') == params.get('tool_use_id') if params else False:
                return resp
        except asyncio.TimeoutError:
            break

    raise TimeoutError(f'Timed out waiting for response to {method}')


# -- App data directory --

def get_app_dir():
    system = platform.system()
    if system == 'Windows':
        base = os.environ.get('LOCALAPPDATA', os.path.expanduser('~'))
        return os.path.join(base, '.conduit')
    elif system == 'Darwin':
        return os.path.expanduser('~/Library/Application Support/.conduit')
    else:
        return os.path.expanduser('~/.local/share/.conduit')


def get_webrig_dir():
    return os.path.join(get_app_dir(), 'webrig')


# -- Session state helpers --

def cwd_to_session_path(cwd):
    cwd = cwd.replace('\\', '/').replace(':', '-').strip('/')
    return cwd.replace('/', '~~')


def get_active_session_path():
    return os.path.join(get_webrig_dir(), 'active_session.json')


def get_session_log_path(session_state):
    return os.path.join(get_webrig_dir(), session_state['log_file'])


def load_active_session():
    path = get_active_session_path()
    if not os.path.exists(path):
        return None
    try:
        with open(path) as f:
            return json.load(f)
    except (json.JSONDecodeError, IOError):
        return None


def save_active_session(state):
    path = get_active_session_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        json.dump(state, f, indent=2)


def clear_active_session():
    path = get_active_session_path()
    if os.path.exists(path):
        os.remove(path)


def append_to_session_log(session_state, entry):
    log_path = get_session_log_path(session_state)
    os.makedirs(os.path.dirname(log_path), exist_ok=True)
    with open(log_path, 'a') as f:
        f.write(json.dumps(entry) + '\n')


def read_session_log(session_state):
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


# -- Workflow helpers --

def get_workflows_dir():
    return os.path.join(get_webrig_dir(), 'workflows')


def list_workflows():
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
        name = fname[:-3]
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
    wf_dir = get_workflows_dir()
    target = os.path.join(wf_dir, f'{name}.md')
    if not os.path.isfile(target):
        if os.path.isdir(wf_dir):
            for fname in os.listdir(wf_dir):
                if fname.lower() == f'{name.lower()}.md':
                    target = os.path.join(wf_dir, fname)
                    break
    if not os.path.isfile(target):
        print(f'ERROR: Workflow "{name}" not found.', file=sys.stderr)
        sys.exit(1)
    with open(target, 'r', encoding='utf-8') as f:
        print(f.read())


# -- Main --

async def run(args):
    if args.command == 'list-workflows':
        list_workflows()
        return
    elif args.command == 'show-workflow':
        show_workflow(args.workflow_name)
        return

    host = args.host or get_ws_host()
    port = args.port

    ws = await ws_connect(host, port)

    try:
        if args.command == 'list-browsers':
            # Query conduit itself (not an extension)
            resp = await request(ws, 'get_status', timeout=5, extension='_conduit')
            result = resp.get('result', {})
            clients = result.get('clients', 0)
            pool = result.get('pool', {})
            extensions = [c for c in (result.get('connected', []) or []) if c.get('is_extension')]
            agents = [c for c in (result.get('connected', []) or []) if not c.get('is_extension')]
            print(f'{len(extensions)} extension(s) connected:')
            for e in extensions:
                print(f'  - {e.get("name", "unnamed")}')
            if agents:
                print(f'{len(agents)} agent(s) connected:')
                for a in agents:
                    print(f'  - {a.get("name", "unnamed")}')

        elif args.command == 'list-tab-groups':
            resp = await request(ws, 'list_tab_groups', timeout=5)
            result = resp.get('result', {})
            groups = result.get('groups', [])
            if not groups:
                print('No tab groups found.')
            else:
                print(f'{len(groups)} tab group(s):')
                for g in groups:
                    title = g.get('title', 'Untitled')
                    tabs = g.get('tabs', [])
                    print(f'  [{title}] ({len(tabs)} tab{"s" if len(tabs) != 1 else ""})')
                    for t in tabs:
                        print(f'    - {t.get("title", "")}  {t.get("url", "")}')

        elif args.command == 'list-tools':
            resp = await request(ws, 'list_tools', timeout=5)
            result = resp.get('result', {})
            tools = result.get('tools', [])
            print(f'{len(tools)} tools available:')
            for t in tools:
                print(f'  - {t}')
            if args.verbose:
                schemas = result.get('tool_schemas', [])
                for s in schemas:
                    print(f'\n{s.get("name", "?")}:')
                    print(json.dumps(s, indent=2))

        elif args.command == 'call':
            tool_args = json.loads(args.args) if args.args else {}
            tool_use_id = str(uuid.uuid4())

            params = {
                'tool': args.tool_name,
                'args': tool_args,
                'tool_use_id': tool_use_id,
            }
            if args.tab_id:
                params['tab_id'] = args.tab_id

            # Log to session
            session = load_active_session()
            if session:
                append_to_session_log(session, {
                    'type': 'tool_call',
                    'tool': args.tool_name,
                    'args': tool_args,
                    'tool_use_id': tool_use_id,
                    'timestamp': datetime.now(timezone.utc).isoformat(),
                })

            resp = await request(ws, 'tool_call', params, timeout=args.timeout)
            result = resp.get('result', {})

            # Log result
            if session:
                log_content = result.get('content', '')
                if isinstance(log_content, str) and len(log_content) > 10000:
                    log_content = log_content[:10000] + '... (truncated)'
                append_to_session_log(session, {
                    'type': 'tool_result',
                    'tool': args.tool_name,
                    'tool_use_id': tool_use_id,
                    'content': log_content,
                    'is_error': result.get('is_error', False),
                    'timestamp': datetime.now(timezone.utc).isoformat(),
                })

            if result.get('is_error'):
                print(f'ERROR: {result.get("content", "Unknown error")}', file=sys.stderr)
                sys.exit(1)
            else:
                print(result.get('content', ''))

        elif args.command == 'start-session':
            existing = load_active_session()
            if existing:
                print(f'ERROR: Session "{existing["name"]}" is already active. '
                      f'Run end-session first.', file=sys.stderr)
                sys.exit(1)

            resp = await request(ws, 'tool_call', {
                'tool': 'start_session_capture',
                'args': {},
                'tool_use_id': str(uuid.uuid4()),
            }, timeout=30)
            result = resp.get('result', {})

            if result.get('is_error'):
                print(f'ERROR: {result.get("content", "Unknown error")}', file=sys.stderr)
                sys.exit(1)

            now = datetime.now(timezone.utc)
            cwd = os.getcwd()
            log_file = os.path.join(
                'sessions', cwd_to_session_path(cwd),
                f'{args.session_name}-{now.strftime("%Y-%m-%dT%H-%M-%S")}.jsonl',
            )
            session_state = {
                'name': args.session_name,
                'started_at': now.isoformat(),
                'cwd': cwd,
                'tab_id': args.tab_id,
                'log_file': log_file,
            }
            save_active_session(session_state)
            print(f'Session "{args.session_name}" started.')
            print(f'Network capture active. All tool calls will be logged.')

        elif args.command == 'end-session':
            session = load_active_session()
            if not session:
                print('ERROR: No active session.', file=sys.stderr)
                sys.exit(1)

            resp = await request(ws, 'tool_call', {
                'tool': 'stop_session_capture',
                'args': {},
                'tool_use_id': str(uuid.uuid4()),
            }, timeout=60)
            result = resp.get('result', {})

            if result.get('is_error'):
                print(f'ERROR stopping capture: {result.get("content", "")}', file=sys.stderr)

            tool_calls = read_session_log(session)
            network_data = None
            content = result.get('content', '')
            if isinstance(content, str):
                try:
                    network_data = json.loads(content)
                except (json.JSONDecodeError, TypeError):
                    pass

            final_session = {
                'name': session['name'],
                'started_at': session['started_at'],
                'ended_at': datetime.now(timezone.utc).isoformat(),
                'cwd': session['cwd'],
                'tool_calls': tool_calls,
                'network_capture': network_data,
            }

            final_path = os.path.join(
                get_webrig_dir(),
                session['log_file'].replace('.jsonl', '.json'),
            )
            os.makedirs(os.path.dirname(final_path), exist_ok=True)
            with open(final_path, 'w') as f:
                json.dump(final_session, f, indent=2)

            log_path = get_session_log_path(session)
            if os.path.exists(log_path):
                os.remove(log_path)
            clear_active_session()

            print(f'Session "{session["name"]}" ended.')
            print(f'Session file: {final_path}')

        elif args.command == 'force-end-session':
            resp = await request(ws, 'tool_call', {
                'tool': 'stop_session_capture',
                'args': {'force': True},
                'tool_use_id': str(uuid.uuid4()),
            }, timeout=60)
            result = resp.get('result', {})

            if result.get('is_error'):
                print(f'Extension: {result.get("content", "")}', file=sys.stderr)
            else:
                print('Extension-side capture stopped.')

            session = load_active_session()
            if session:
                log_path = get_session_log_path(session)
                if os.path.exists(log_path):
                    os.remove(log_path)
                clear_active_session()
                print(f'Cleaned up local session state for "{session["name"]}".')

    except TimeoutError as e:
        print(f'ERROR: {e}', file=sys.stderr)
        sys.exit(1)
    finally:
        await ws.close()


def main():
    parser = argparse.ArgumentParser(description='WebRig browser extension CLI via Conduit')
    parser.add_argument('--host', default=None)
    parser.add_argument('--port', type=int, default=None)

    sub = parser.add_subparsers(dest='command', required=True)

    sub.add_parser('list-browsers', help='List connected clients')
    sub.add_parser('list-tab-groups', help='List tab groups')
    sub.add_parser('list-workflows', help='List saved browser workflows')
    show_wf = sub.add_parser('show-workflow', help='Print a workflow file')
    show_wf.add_argument('workflow_name')

    list_parser = sub.add_parser('list-tools', help='List available browser tools')
    list_parser.add_argument('--verbose', '-v', action='store_true')

    call_parser = sub.add_parser('call', help='Call a browser tool')
    call_parser.add_argument('tool_name')
    call_parser.add_argument('--args', default=None)
    call_parser.add_argument('--tab-id', type=int, default=None)
    call_parser.add_argument('--timeout', type=int, default=30)

    session_start = sub.add_parser('start-session', help='Start a capture session')
    session_start.add_argument('session_name')
    session_start.add_argument('--tab-id', type=int, default=None)

    sub.add_parser('end-session', help='End the active capture session')
    sub.add_parser('force-end-session', help='Force-stop and clean up')

    args = parser.parse_args()
    asyncio.run(run(args))


if __name__ == '__main__':
    main()
