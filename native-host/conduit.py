#!/usr/bin/env python3
"""
Conduit — Native Messaging Host + WebSocket Relay.

All messages use the ConduitEnvelope format:
  {extension, id, ts, method, params?, result?, error?}

Responsibilities:
  1. WebSocket relay on localhost:8084 — routes envelopes by extension name
  2. Centralized message logging to ~/.conduit/messages.jsonl
  3. Skill/command installation from conduit.json manifests
  4. Agent pool management for Claude Code sessions
  5. Native messaging to stay alive under Chrome's lifecycle

Can also be run standalone:
    python conduit.py
    python conduit.py --port 8084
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
import time
import threading
from dataclasses import dataclass, field

import websockets

HOST = "127.0.0.1"

# Must match lib/types.ts CONDUIT_PORT_LIST
CONDUIT_PORT_LIST = [19840, 19851, 19862, 19873, 19884, 19895, 19906, 19917, 19928, 19939]
DEFAULT_PORT = CONDUIT_PORT_LIST[0]

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_DIR = os.path.dirname(SCRIPT_DIR)

logger = logging.getLogger("conduit")


# -- Native Messaging I/O (length-prefixed JSON over stdin/stdout) --

def native_read():
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    raw_msg = sys.stdin.buffer.read(msg_len)
    if not raw_msg:
        return None
    return json.loads(raw_msg.decode("utf-8"))


def native_write(msg: dict):
    data = json.dumps(msg).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


# -- Skill Installation (driven by conduit.json manifests) --

def install_all_skills():
    """Scan extensions/ for conduit.json manifests and install skills/commands."""
    import shutil

    extensions_dir = os.path.join(PROJECT_DIR, "extensions")
    if not os.path.isdir(extensions_dir):
        logger.warning(f"Extensions directory not found: {extensions_dir}")
        return

    commands_dir = os.path.expanduser("~/.claude/commands")
    os.makedirs(commands_dir, exist_ok=True)

    installed = []
    for entry in os.listdir(extensions_dir):
        manifest_path = os.path.join(extensions_dir, entry, "conduit.json")
        if not os.path.isfile(manifest_path):
            continue

        try:
            with open(manifest_path, "r") as f:
                manifest = json.load(f)
        except (json.JSONDecodeError, OSError) as e:
            logger.warning(f"Failed to read {manifest_path}: {e}")
            continue

        ext_dir = os.path.join(extensions_dir, entry)
        ext_name = manifest.get("name", entry)

        # Install skills (markdown files)
        for dest_name, src_rel in manifest.get("skills", {}).items():
            src = os.path.join(ext_dir, src_rel)
            if os.path.isfile(src):
                try:
                    shutil.copy2(src, os.path.join(commands_dir, dest_name))
                    installed.append(f"{ext_name}/{dest_name}")
                except OSError as e:
                    logger.warning(f"Failed to install {ext_name}/{dest_name}: {e}")

        # Install commands (scripts)
        for dest_name, src_rel in manifest.get("commands", {}).items():
            src = os.path.join(ext_dir, src_rel)
            if os.path.isfile(src):
                try:
                    dst = os.path.join(commands_dir, dest_name)
                    shutil.copy2(src, dst)
                    os.chmod(dst, 0o755)
                    installed.append(f"{ext_name}/{dest_name}")
                except OSError as e:
                    logger.warning(f"Failed to install {ext_name}/{dest_name}: {e}")

    if installed:
        logger.info(f"Installed {len(installed)} skill(s): {installed}")


_conduit_server: "ConduitServer | None" = None


def native_messaging_loop(shutdown_event: threading.Event):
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
                connections = _get_connections_snapshot()
                native_write({
                    "type": "status",
                    "ws_port": DEFAULT_PORT,
                    "status": "running",
                    "connections": connections,
                })
            elif msg_type == "conduit_connected":
                logger.info(f"Conduit extension connected: {msg.get('name', 'unknown')}")
                install_all_skills()
                native_write({"type": "ready", "ws_port": DEFAULT_PORT})
            elif msg_type == "install_skills":
                install_all_skills()
                native_write({"type": "skills_installed", "success": True})
            else:
                logger.debug(f"Native message: {msg_type}")
    except Exception as e:
        logger.error(f"Native messaging loop error: {e}")
    finally:
        shutdown_event.set()


def _get_connections_snapshot() -> list[dict]:
    """Get a snapshot of connected WS clients for the status popup."""
    if not _conduit_server:
        return []
    result = []
    for cid, client in _conduit_server.clients.items():
        result.append({
            "client_id": cid,
            "name": client.name or "unnamed",
            "is_extension": client.is_extension,
        })
    return result


def is_native_messaging() -> bool:
    return not sys.stdin.isatty()


# -- Message Logger --

class MessageLogger:
    """Writes every envelope to ~/.conduit/messages.jsonl for debugging."""

    def __init__(self, log_dir: str):
        self.log_path = os.path.join(log_dir, "messages.jsonl")
        self._file = None

    def open(self):
        os.makedirs(os.path.dirname(self.log_path), exist_ok=True)
        self._file = open(self.log_path, "a")

    def close(self):
        if self._file:
            self._file.close()
            self._file = None

    def log(self, direction: str, envelope: dict, from_id: str = ""):
        if not self._file:
            return
        entry = {
            "ts": int(time.time() * 1000),
            "dir": direction,
            "ext": envelope.get("extension", "?"),
            "method": envelope.get("method", "?"),
            "id": envelope.get("id", ""),
            "from": from_id,
        }
        # Include error if present
        if "error" in envelope:
            entry["error"] = envelope["error"]
        try:
            self._file.write(json.dumps(entry) + "\n")
            self._file.flush()
        except Exception:
            pass


# -- Agent Pool --

@dataclass
class AgentSession:
    id: str
    process: asyncio.subprocess.Process | None = None
    busy: bool = False
    assigned_to: str | None = None
    created_at: float = 0.0


class AgentPool:
    def __init__(self, pool_size: int = 3, storage_root: str | None = None):
        self.pool_size = pool_size
        self.storage_root = storage_root or os.path.join(get_app_dir(), "chats")
        self.agents: dict[str, AgentSession] = {}
        self.warmed = False
        self._lock = asyncio.Lock()

    async def warm(self):
        if self.warmed:
            return
        async with self._lock:
            if self.warmed:
                return
            logger.info(f"Warming agent pool (size={self.pool_size})")
            for i in range(self.pool_size):
                aid = f"agent-{i}"
                self.agents[aid] = AgentSession(id=aid, created_at=asyncio.get_event_loop().time())
            self.warmed = True

    async def acquire(self, client_id: str) -> AgentSession | None:
        async with self._lock:
            for agent in self.agents.values():
                if not agent.busy:
                    agent.busy = True
                    agent.assigned_to = client_id
                    return agent
        return None

    async def release(self, agent_id: str):
        async with self._lock:
            agent = self.agents.get(agent_id)
            if agent:
                agent.busy = False
                agent.assigned_to = None

    async def execute_query(self, agent: AgentSession, query: str, context: str, chat_id: str) -> str:
        chat_dir = os.path.join(self.storage_root, chat_id)
        os.makedirs(chat_dir, exist_ok=True)

        prompt = f"""You are analyzing a conversation from Claude.ai. Here is the chat context:

<chat_context>
{context}
</chat_context>

User's question about this conversation:
{query}"""

        try:
            process = await asyncio.create_subprocess_exec(
                "claude", "--print", "--dangerously-skip-permissions",
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            agent.process = process
            stdout, stderr = await process.communicate(input=prompt.encode("utf-8"))
            response = stdout.decode("utf-8").strip()
            if process.returncode != 0 and not response:
                response = f"Error: {stderr.decode('utf-8').strip()}" if stderr else "Agent returned an error"
            self._save_exchange(chat_dir, query, context, response)
            return response
        except FileNotFoundError:
            return "Error: 'claude' CLI not found. Please install Claude Code."
        except Exception as e:
            return f"Error: {e}"
        finally:
            agent.process = None

    def _save_exchange(self, chat_dir: str, query: str, context: str, response: str):
        history_file = os.path.join(chat_dir, "history.jsonl")
        entry = {"timestamp": time.time(), "query": query, "context_length": len(context), "response": response}
        try:
            with open(history_file, "a") as f:
                f.write(json.dumps(entry) + "\n")
        except Exception as e:
            logger.error(f"Failed to save exchange: {e}")

    def get_status(self) -> dict:
        return {
            "pool_size": self.pool_size, "warmed": self.warmed, "storage_root": self.storage_root,
            "agents": [{"id": a.id, "busy": a.busy, "assigned_to": a.assigned_to} for a in self.agents.values()],
        }


# -- WebSocket Relay --

@dataclass
class ClientConnection:
    ws: object
    client_id: str
    name: str = ""          # extension or agent name
    is_extension: bool = False
    agent_id: str | None = None


class ConduitServer:
    def __init__(self, host: str, port: int, agent_pool: AgentPool, msg_logger: MessageLogger):
        self.host = host
        self.port = port
        self.agent_pool = agent_pool
        self.msg_logger = msg_logger
        self.clients: dict[str, ClientConnection] = {}
        # extension name → client_id mapping for routing
        self.extensions: dict[str, str] = {}
        # agent client_ids for broadcasting
        self.agents: set[str] = set()
        # pending tool calls: envelope id → agent client_id
        self.pending_requests: dict[str, str] = {}

    async def handler(self, websocket):
        remote = websocket.remote_address
        if remote and remote[0] not in ("127.0.0.1", "::1", "localhost"):
            logger.warning(f"Rejected non-localhost connection from {remote[0]}")
            await websocket.close(4003, "Only localhost connections allowed")
            return

        client_id = str(id(websocket))
        self.clients[client_id] = ClientConnection(ws=websocket, client_id=client_id)
        logger.info(f"Client connected: {client_id}")

        try:
            async for raw_message in websocket:
                try:
                    envelope = json.loads(raw_message)
                except json.JSONDecodeError:
                    continue
                await self.route_envelope(client_id, envelope)
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            await self.cleanup(client_id)

    async def route_envelope(self, client_id: str, envelope: dict):
        method = envelope.get("method", "")
        extension = envelope.get("extension", "")
        env_id = envelope.get("id", "")

        # Log every message
        self.msg_logger.log("in", envelope, from_id=client_id)

        # -- Registration --
        if method == "extension_connected":
            name = envelope.get("params", {}).get("name", "")
            client = self.clients.get(client_id)
            if client and name:
                client.name = name
                client.is_extension = True
                self.extensions[name] = client_id
                logger.info(f"Extension registered: {name} (client={client_id})")
            return

        if method == "agent_connected":
            name = envelope.get("params", {}).get("name", "")
            client = self.clients.get(client_id)
            if client:
                client.name = name or f"agent-{client_id[:8]}"
            self.agents.add(client_id)
            logger.info(f"Agent registered: {client.name if client else client_id}")
            return

        # -- Ping/pong (handled at relay level) --
        if method == "ping":
            pong = {"extension": extension, "id": env_id, "ts": int(time.time() * 1000), "method": "pong"}
            await self._send_to(client_id, pong)
            return

        if method == "pong":
            return  # Just consume

        # -- Response routing (has result or error → route back to requester) --
        if "result" in envelope or "error" in envelope:
            requester_id = self.pending_requests.pop(env_id, None)
            if requester_id:
                self.msg_logger.log("out", envelope, from_id=client_id)
                await self._send_to(requester_id, envelope)
            return

        # -- Request routing --
        # If sender is an agent → route to named extension
        if client_id in self.agents:
            target_client_id = self.extensions.get(extension)
            if target_client_id:
                self.pending_requests[env_id] = client_id
                self.msg_logger.log("fwd", envelope, from_id=client_id)
                await self._send_to(target_client_id, envelope)
            else:
                # Extension not connected — try handling internally (agent pool)
                await self._handle_internal(client_id, envelope)
            return

        # If sender is an extension → handle as outbound request to agent pool
        if client_id in [cid for cid in self.extensions.values()]:
            await self._handle_internal(client_id, envelope)
            return

        # Unknown sender — try internal handling
        await self._handle_internal(client_id, envelope)

    async def _handle_internal(self, client_id: str, envelope: dict):
        """Handle methods that conduit processes itself (agent pool, status)."""
        method = envelope.get("method", "")
        params = envelope.get("params", {}) or {}
        env_id = envelope.get("id", "")
        extension = envelope.get("extension", "")

        if method == "warm_pool":
            await self.agent_pool.warm()
            await self._respond(client_id, extension, env_id, method,
                                result={"status": self.agent_pool.get_status()})

        elif method == "query":
            query = params.get("query", "")
            context = params.get("context", "")
            chat_id = params.get("chat_id", "unknown")
            agent = await self.agent_pool.acquire(client_id)
            if not agent:
                await self._respond(client_id, extension, env_id, method,
                                    error={"code": 503, "message": "No agents available"})
                return
            try:
                response = await self.agent_pool.execute_query(agent, query, context, chat_id)
                await self._respond(client_id, extension, env_id, method,
                                    result={"response": response, "agent_id": agent.id, "chat_id": chat_id})
            finally:
                await self.agent_pool.release(agent.id)

        elif method == "get_status":
            connected = [
                {"name": c.name or "unnamed", "is_extension": c.is_extension}
                for c in self.clients.values()
                if c.name  # skip unnamed/unregistered
            ]
            await self._respond(client_id, extension, env_id, method,
                                result={
                                    "pool": self.agent_pool.get_status(),
                                    "clients": len(self.clients),
                                    "connected": connected,
                                })

        elif method == "set_storage_root":
            path = params.get("path", "")
            if path and os.path.isabs(path):
                self.agent_pool.storage_root = path
                os.makedirs(path, exist_ok=True)
                await self._respond(client_id, extension, env_id, method, result={"path": path})
            else:
                await self._respond(client_id, extension, env_id, method,
                                    error={"code": 400, "message": "Invalid path: must be absolute"})

        elif method == "get_chat_history":
            chat_id = params.get("chat_id", "")
            entries = self._load_chat_history(chat_id)
            await self._respond(client_id, extension, env_id, method,
                                result={"chat_id": chat_id, "entries": entries})

        else:
            logger.debug(f"Unhandled method: {method} from {client_id}")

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
        return entries

    async def _respond(self, client_id: str, extension: str, env_id: str, method: str,
                       result=None, error=None):
        envelope = {
            "extension": extension,
            "id": env_id,
            "ts": int(time.time() * 1000),
            "method": method,
        }
        if result is not None:
            envelope["result"] = result
        if error is not None:
            envelope["error"] = error
        self.msg_logger.log("out", envelope, from_id="conduit")
        await self._send_to(client_id, envelope)

    async def _send_to(self, client_id: str, envelope: dict):
        client = self.clients.get(client_id)
        if not client:
            return
        try:
            await client.ws.send(json.dumps(envelope))
        except Exception:
            pass

    async def cleanup(self, client_id: str):
        client = self.clients.pop(client_id, None)
        if not client:
            return
        if client.agent_id:
            await self.agent_pool.release(client.agent_id)
        # Remove from extensions/agents registries
        self.agents.discard(client_id)
        stale_exts = [name for name, cid in self.extensions.items() if cid == client_id]
        for name in stale_exts:
            del self.extensions[name]
            logger.info(f"Extension unregistered: {name}")
        # Clean up pending requests from this client
        stale_reqs = [eid for eid, cid in self.pending_requests.items() if cid == client_id]
        for eid in stale_reqs:
            del self.pending_requests[eid]
        logger.info(f"Client disconnected: {client_id} ({client.name or 'unnamed'})")

    async def run(self, shutdown_event: threading.Event | None = None, port_callback: callable = None):
        actual_port = self.port
        server = None
        for attempt_port in CONDUIT_PORT_LIST:
            try:
                server = await websockets.serve(self.handler, self.host, attempt_port)
                actual_port = server.sockets[0].getsockname()[1]
                break
            except OSError as e:
                logger.warning(f"Port {attempt_port} unavailable ({e}), trying next")
                continue

        if not server:
            raise RuntimeError(f"All conduit ports unavailable: {CONDUIT_PORT_LIST}")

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
    parser = argparse.ArgumentParser(description="Conduit — WebSocket Relay + Agent Pool")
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
        handlers=[logging.StreamHandler(sys.stderr), logging.FileHandler(log_file)],
    )

    native_mode = is_native_messaging()
    logger.info("Launched via Chrome native messaging" if native_mode else "Running in standalone mode")

    msg_logger = MessageLogger(log_dir)
    msg_logger.open()

    global _conduit_server
    agent_pool = AgentPool(pool_size=args.pool_size, storage_root=args.storage_root)
    server = ConduitServer(args.host, args.port, agent_pool, msg_logger)
    _conduit_server = server
    shutdown_event = threading.Event()

    if native_mode:
        nm_thread = threading.Thread(target=native_messaging_loop, args=(shutdown_event,), daemon=True)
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
        msg_logger.close()
        loop.close()
        logger.info("Server stopped")


if __name__ == "__main__":
    main()
