"""
Category 1: Conduit-handled messages.

Handles registration, ping/pong, and all internal methods (agent pool,
status, storage, chat history). These messages are never forwarded.
"""

import asyncio
import json
import logging
import os
import time
from dataclasses import dataclass

from messages import (
    CType,
    ErrorDetail,
    ExtensionConnected,
    ExtensionMessage,
    AgentConnected,
    Ping,
    Query,
    WarmPool,
    GetStatus,
    SetStorageRoot,
    GetChatHistory,
    SwLog,
)

logger = logging.getLogger("conduit")


# ── Agent Pool ───────────────────────────────────────────────────────────────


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
        self.storage_root = storage_root or os.path.join(_get_app_dir(), "chats")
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


def _get_app_dir() -> str:
    import platform
    system = platform.system()
    if system == "Windows":
        base = os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))
        return os.path.join(base, ".conduit")
    elif system == "Darwin":
        return os.path.expanduser("~/Library/Application Support/.conduit")
    else:
        return os.path.expanduser("~/.local/share/.conduit")


# ── Internal message handlers ────────────────────────────────────────────────


class InternalHandler:
    """Handles category 1 (CONDUIT) messages that conduit processes itself."""

    def __init__(self, agent_pool: AgentPool, log_dir: str | None = None,
                 get_connections: callable = None):
        self.agent_pool = agent_pool
        self.log_dir = log_dir or _get_app_dir()
        self.get_connections = get_connections or (lambda: [])

    async def handle(self, msg: ExtensionMessage) -> ExtensionMessage | None:
        """Dispatch an internal message. Returns a response envelope, or None."""
        method = msg.method

        if method == "warm_pool":
            await self.agent_pool.warm()
            return msg.make_response(result={"status": self.agent_pool.get_status()})

        elif method == "query":
            assert isinstance(msg, Query)
            p = msg.params
            agent = await self.agent_pool.acquire("internal")
            if not agent:
                return msg.make_response(error=ErrorDetail(code=503, message="No agents available"))
            try:
                response = await self.agent_pool.execute_query(agent, p.query, p.context, p.chat_id)
                return msg.make_response(result={"response": response, "agent_id": agent.id, "chat_id": p.chat_id})
            finally:
                await self.agent_pool.release(agent.id)

        elif method == "get_status":
            connected = self.get_connections()
            return msg.make_response(result={
                "pool": self.agent_pool.get_status(),
                "clients": len(connected),
                "connected": connected,
            })

        elif method == "set_storage_root":
            assert isinstance(msg, SetStorageRoot)
            path = msg.params.path
            if path and os.path.isabs(path):
                self.agent_pool.storage_root = path
                os.makedirs(path, exist_ok=True)
                return msg.make_response(result={"path": path})
            else:
                return msg.make_response(error=ErrorDetail(code=400, message="Invalid path: must be absolute"))

        elif method == "get_chat_history":
            assert isinstance(msg, GetChatHistory)
            entries = self._load_chat_history(msg.params.chat_id)
            return msg.make_response(result={"chat_id": msg.params.chat_id, "entries": entries})

        elif method == "sw_log":
            assert isinstance(msg, SwLog)
            self._write_sw_logs(msg.extension, msg.params.entries)
            return None  # fire-and-forget, no response

        else:
            logger.debug(f"Unhandled internal method: {method}")
            return None

    def _write_sw_logs(self, extension: str, entries: list) -> None:
        """Append service worker log entries to ~/.conduit/logs/{extension}.log"""
        logs_dir = os.path.join(self.log_dir, "logs")
        os.makedirs(logs_dir, exist_ok=True)
        log_file = os.path.join(logs_dir, f"{extension}.log")
        try:
            with open(log_file, "a") as f:
                for entry in entries:
                    ts = time.strftime("%H:%M:%S", time.localtime(entry.timestamp / 1000))
                    ms = entry.timestamp % 1000
                    level = entry.level.upper()
                    text = " ".join(entry.args)
                    f.write(f"[{ts}.{ms:03d}] [{level}] {text}\n")
        except Exception as e:
            logger.error(f"Failed to write SW logs for {extension}: {e}")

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
