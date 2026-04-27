#!/usr/bin/env python3
"""
Claude Conduit - Native Messaging Host + WebSocket Server.

When launched by Chrome via native messaging, this script:
  1. Starts a WebSocket server on localhost
  2. Reads native messaging stdin to stay alive
  3. Manages a pool of Claude Code agent sessions
  4. Routes messages between browser extensions and agents

Can also be run standalone:
    python conduit.py                    # start on default port
    python conduit.py --port 8084        # custom port
"""

import asyncio
import json
import logging
import argparse
import os
import platform
import signal
import struct
import sys
import threading
from dataclasses import dataclass, field

import websockets

HOST = "127.0.0.1"
DEFAULT_PORT = 8084

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_DIR = os.path.dirname(SCRIPT_DIR)

logger = logging.getLogger("claude-conduit")


# -- Native Messaging I/O (length-prefixed JSON over stdin/stdout) --

def native_read():
    """Read one native messaging message from stdin. Returns None on EOF."""
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    raw_msg = sys.stdin.buffer.read(msg_len)
    if not raw_msg:
        return None
    return json.loads(raw_msg.decode("utf-8"))


def native_write(msg: dict):
    """Write one native messaging message to stdout."""
    data = json.dumps(msg).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def install_claude_skills():
    """Install browser skill files into ~/.claude/commands/ if not already present."""
    import shutil

    commands_dir = os.path.expanduser("~/.claude/commands")
    skill_source = os.path.join(PROJECT_DIR, "extensions", "webrig", "commands")

    if not os.path.isdir(skill_source):
        logger.warning(f"Skill source not found: {skill_source}")
        return False

    os.makedirs(commands_dir, exist_ok=True)

    installed = []
    for filename in ("browser-ws-client.py", "browser.md"):
        src = os.path.join(skill_source, filename)
        dst = os.path.join(commands_dir, filename)
        if not os.path.isfile(src):
            continue
        # Always overwrite to keep in sync with repo
        shutil.copy2(src, dst)
        installed.append(filename)

    if installed:
        logger.info(f"Installed skills to {commands_dir}: {installed}")
    return True


def native_messaging_loop(shutdown_event: threading.Event):
    """Read from Chrome's native messaging stdin in a background thread."""
    try:
        while not shutdown_event.is_set():
            msg = native_read()
            if msg is None:
                logger.info("Native messaging stdin closed, shutting down")
                break

            msg_type = msg.get("type", "")
            if msg_type == "ping":
                native_write({"type": "pong", "status": "running"})
            elif msg_type == "get_status":
                native_write({
                    "type": "status",
                    "ws_port": DEFAULT_PORT,
                    "status": "running",
                })
            elif msg_type == "conduit_connected":
                logger.info(f"Conduit extension connected: {msg.get('name', 'unknown')}")
                install_claude_skills()
                native_write({"type": "ready", "ws_port": DEFAULT_PORT})
            elif msg_type == "install_skills":
                success = install_claude_skills()
                native_write({"type": "skills_installed", "success": success})
            else:
                logger.debug(f"Native message: {msg_type}")
    except Exception as e:
        logger.error(f"Native messaging loop error: {e}")
    finally:
        shutdown_event.set()


def is_native_messaging() -> bool:
    """Detect if launched by Chrome (stdin is a pipe, not a terminal)."""
    return not sys.stdin.isatty()


# -- Agent Pool --

@dataclass
class AgentSession:
    """Represents a Claude Code PTY session."""
    id: str
    process: asyncio.subprocess.Process | None = None
    busy: bool = False
    assigned_to: str | None = None  # WebSocket client id
    created_at: float = 0.0


class AgentPool:
    """Manages a pool of Claude Code agent processes."""

    def __init__(self, pool_size: int = 3, storage_root: str | None = None):
        self.pool_size = pool_size
        self.storage_root = storage_root or self._default_storage_root()
        self.agents: dict[str, AgentSession] = {}
        self.warmed = False
        self._lock = asyncio.Lock()

    def _default_storage_root(self) -> str:
        return os.path.join(get_app_dir(), "chats")

    async def warm(self):
        """Pre-warm the agent pool by spawning idle Claude Code sessions."""
        if self.warmed:
            return
        async with self._lock:
            if self.warmed:
                return
            logger.info(f"Warming agent pool (size={self.pool_size})")
            for i in range(self.pool_size):
                agent_id = f"agent-{i}"
                self.agents[agent_id] = AgentSession(
                    id=agent_id,
                    created_at=asyncio.get_event_loop().time(),
                )
            self.warmed = True
            logger.info(f"Agent pool warmed: {list(self.agents.keys())}")

    async def acquire(self, client_id: str) -> AgentSession | None:
        """Acquire an available agent from the pool."""
        async with self._lock:
            for agent in self.agents.values():
                if not agent.busy:
                    agent.busy = True
                    agent.assigned_to = client_id
                    logger.info(f"Agent {agent.id} acquired by {client_id}")
                    return agent
        logger.warning(f"No available agents for {client_id}")
        return None

    async def release(self, agent_id: str):
        """Release an agent back to the pool."""
        async with self._lock:
            agent = self.agents.get(agent_id)
            if agent:
                agent.busy = False
                agent.assigned_to = None
                logger.info(f"Agent {agent.id} released")

    async def execute_query(
        self, agent: AgentSession, query: str, context: str,
        chat_id: str, on_output: callable = None,
    ) -> str:
        """Execute a query on an agent with the given context."""
        # Ensure storage directory exists
        chat_dir = os.path.join(self.storage_root, chat_id)
        os.makedirs(chat_dir, exist_ok=True)

        # Build the prompt with context
        prompt = f"""You are analyzing a conversation from Claude.ai. Here is the chat context:

<chat_context>
{context}
</chat_context>

User's question about this conversation:
{query}"""

        try:
            # Run claude CLI with the prompt
            process = await asyncio.create_subprocess_exec(
                "claude", "--print", "--dangerously-skip-permissions",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            agent.process = process

            stdout, stderr = await process.communicate(input=prompt.encode("utf-8"))
            response = stdout.decode("utf-8").strip()

            if process.returncode != 0 and not response:
                error_msg = stderr.decode("utf-8").strip()
                response = f"Error: {error_msg}" if error_msg else "Agent returned an error"

            # Save the exchange
            self._save_exchange(chat_dir, query, context, response)

            return response
        except FileNotFoundError:
            return "Error: 'claude' CLI not found. Please install Claude Code."
        except Exception as e:
            logger.error(f"Agent execution error: {e}")
            return f"Error: {e}"
        finally:
            agent.process = None

    def _save_exchange(self, chat_dir: str, query: str, context: str, response: str):
        """Append an exchange to the chat history file."""
        history_file = os.path.join(chat_dir, "history.jsonl")
        import time
        entry = {
            "timestamp": time.time(),
            "query": query,
            "context_length": len(context),
            "response": response,
        }
        try:
            with open(history_file, "a") as f:
                f.write(json.dumps(entry) + "\n")
        except Exception as e:
            logger.error(f"Failed to save exchange: {e}")

    def get_status(self) -> dict:
        return {
            "pool_size": self.pool_size,
            "warmed": self.warmed,
            "storage_root": self.storage_root,
            "agents": [
                {
                    "id": a.id,
                    "busy": a.busy,
                    "assigned_to": a.assigned_to,
                }
                for a in self.agents.values()
            ],
        }


# -- WebSocket Server --

@dataclass
class ClientConnection:
    ws: object
    client_id: str
    extension_id: str = ""
    agent_id: str | None = None


class ConduitServer:
    def __init__(self, host: str, port: int, agent_pool: AgentPool):
        self.host = host
        self.port = port
        self.agent_pool = agent_pool
        self.clients: dict[str, ClientConnection] = {}

    async def handler(self, websocket):
        # Verify the connection originates from localhost
        remote = websocket.remote_address
        if remote and remote[0] not in ("127.0.0.1", "::1", "localhost"):
            logger.warning(f"Rejected non-localhost connection from {remote[0]}")
            await websocket.close(4003, "Only localhost connections allowed")
            return

        client_id = str(id(websocket))
        self.clients[client_id] = ClientConnection(ws=websocket, client_id=client_id)
        logger.info(f"Client connected: {client_id} from {remote}")

        try:
            async for raw_message in websocket:
                try:
                    msg = json.loads(raw_message)
                except json.JSONDecodeError:
                    continue
                await self.handle_message(client_id, msg)
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            await self.cleanup(client_id)

    async def handle_message(self, client_id: str, msg: dict):
        msg_type = msg.get("type")
        request_id = msg.get("request_id")

        if msg_type == "warm_pool":
            await self.agent_pool.warm()
            await self._respond(client_id, request_id, {
                "type": "pool_warmed",
                "status": self.agent_pool.get_status(),
            })

        elif msg_type == "query":
            query = msg.get("query", "")
            context = msg.get("context", "")
            chat_id = msg.get("chat_id", "unknown")

            agent = await self.agent_pool.acquire(client_id)
            if not agent:
                await self._respond(client_id, request_id, {
                    "type": "error",
                    "message": "No agents available, try again later",
                })
                return

            client = self.clients.get(client_id)
            if client:
                client.agent_id = agent.id

            try:
                response = await self.agent_pool.execute_query(
                    agent, query, context, chat_id,
                )
                await self._respond(client_id, request_id, {
                    "type": "query_response",
                    "response": response,
                    "agent_id": agent.id,
                    "chat_id": chat_id,
                })
            finally:
                await self.agent_pool.release(agent.id)
                if client:
                    client.agent_id = None

        elif msg_type == "get_status":
            await self._respond(client_id, request_id, {
                "type": "status",
                "pool": self.agent_pool.get_status(),
                "clients": len(self.clients),
            })

        elif msg_type == "set_storage_root":
            path = msg.get("path", "")
            if path and os.path.isabs(path):
                self.agent_pool.storage_root = path
                os.makedirs(path, exist_ok=True)
                await self._respond(client_id, request_id, {
                    "type": "storage_root_set",
                    "path": path,
                })
            else:
                await self._respond(client_id, request_id, {
                    "type": "error",
                    "message": "Invalid path: must be absolute",
                })

        elif msg_type == "get_chat_history":
            chat_id = msg.get("chat_id", "")
            history = self._load_chat_history(chat_id)
            await self._respond(client_id, request_id, {
                "type": "chat_history",
                "chat_id": chat_id,
                "entries": history,
            })

        else:
            logger.warning(f"Unknown message type: {msg_type}")

    def _load_chat_history(self, chat_id: str) -> list[dict]:
        history_file = os.path.join(self.agent_pool.storage_root, chat_id, "history.jsonl")
        entries = []
        try:
            with open(history_file, "r") as f:
                for line in f:
                    line = line.strip()
                    if line:
                        entries.append(json.loads(line))
        except FileNotFoundError:
            pass
        except Exception as e:
            logger.error(f"Failed to load history: {e}")
        return entries

    async def _respond(self, client_id: str, request_id: str | None, msg: dict):
        client = self.clients.get(client_id)
        if not client:
            return
        if request_id:
            msg["request_id"] = request_id
        try:
            await client.ws.send(json.dumps(msg))
        except Exception:
            pass

    async def cleanup(self, client_id: str):
        client = self.clients.pop(client_id, None)
        if client and client.agent_id:
            await self.agent_pool.release(client.agent_id)
        logger.info(f"Client disconnected: {client_id}")

    async def run(self, shutdown_event: threading.Event | None = None,
                  port_callback: callable = None):
        actual_port = self.port
        server = None
        for attempt_port in [self.port, 0]:
            try:
                server = await websockets.serve(self.handler, self.host, attempt_port)
                actual_port = server.sockets[0].getsockname()[1]
                break
            except OSError as e:
                if attempt_port != 0:
                    logger.warning(f"Port {attempt_port} unavailable ({e}), trying OS-assigned")
                    continue
                raise

        self.port = actual_port
        logger.info(f"Listening on ws://{self.host}:{actual_port}")

        if port_callback:
            port_callback(actual_port)

        try:
            if shutdown_event:
                while not shutdown_event.is_set():
                    await asyncio.sleep(1)
            else:
                await asyncio.Future()
        finally:
            if server:
                server.close()
                await server.wait_closed()


# -- App data directory --

def get_app_dir() -> str:
    system = platform.system()
    if system == "Windows":
        base = os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))
        return os.path.join(base, ".conduit")
    elif system == "Darwin":
        return os.path.expanduser("~/Library/Application Support/.conduit")
    else:
        return os.path.expanduser("~/.local/share/.conduit")


# -- Entry point --

def main():
    parser = argparse.ArgumentParser(description="Claude Conduit Host")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--host", default=HOST)
    parser.add_argument("--pool-size", type=int, default=3)
    parser.add_argument("--storage-root", default=None)
    parser.add_argument("--log-dir", default=None)
    args, _unknown = parser.parse_known_args()

    log_dir = args.log_dir or get_app_dir()
    os.makedirs(log_dir, exist_ok=True)

    log_file = os.path.join(log_dir, "server.log")
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        handlers=[
            logging.StreamHandler(sys.stderr),
            logging.FileHandler(log_file),
        ],
    )

    native_mode = is_native_messaging()
    if native_mode:
        logger.info("Launched via Chrome native messaging")
    else:
        logger.info("Running in standalone mode")

    agent_pool = AgentPool(
        pool_size=args.pool_size,
        storage_root=args.storage_root,
    )

    server = ConduitServer(args.host, args.port, agent_pool)
    shutdown_event = threading.Event()

    if native_mode:
        nm_thread = threading.Thread(
            target=native_messaging_loop,
            args=(shutdown_event,),
            daemon=True,
        )
        nm_thread.start()

    port_file = os.path.join(log_dir, "port")

    def on_port_ready(actual_port: int):
        if native_mode:
            native_write({"type": "ready", "ws_port": actual_port})
        try:
            with open(port_file, "w") as f:
                f.write(str(actual_port))
        except Exception as e:
            logger.warning(f"Failed to write port file: {e}")
        logger.info(f"Server listening on {args.host}:{actual_port}")

    loop = asyncio.new_event_loop()

    def shutdown():
        logger.info("Shutting down...")
        shutdown_event.set()
        for task in asyncio.all_tasks(loop):
            task.cancel()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, shutdown)
        except NotImplementedError:
            pass

    try:
        loop.run_until_complete(
            server.run(shutdown_event if native_mode else None, port_callback=on_port_ready)
        )
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    except Exception as e:
        logger.error(f"Server crashed: {type(e).__name__}: {e}")
    finally:
        loop.close()
        logger.info("Server stopped")


if __name__ == "__main__":
    main()
