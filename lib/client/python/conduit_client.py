"""
Bridge WebSocket Client (Python)

Generic agent/CLI client for connecting to the conduit relay.
Sends tool calls to browser extensions and receives results.
Can also send arbitrary JSON messages that the host forwards
to the appropriate extension.

Usage:
    import asyncio
    from conduit_client import ConduitClient

    async def main():
        client = ConduitClient(name="my-agent")
        await client.connect()

        # Call a browser tool (routed to the extension that registered it)
        result = await client.tool_call("screenshot", args={"format": "png"})
        print(result["content"])

        # List available tools across all connected extensions
        tools = await client.list_tools()

        # Send any arbitrary message (forwarded to matching extension)
        resp = await client.request({"type": "my_custom_msg", "data": "hello"})

        await client.close()

    asyncio.run(main())
"""

import asyncio
import json
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable

try:
    import websockets
except ImportError:
    raise ImportError("Install websockets: pip install websockets")

DEFAULT_HOST = "localhost"
DEFAULT_PORT = 8084


@dataclass
class ConduitClient:
    """Generic WebSocket client for connecting to the conduit relay as an agent."""

    name: str
    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT

    _ws: Any = field(default=None, repr=False)
    _pending: dict = field(default_factory=dict, repr=False)
    _handlers: dict = field(default_factory=dict, repr=False)
    _closed: bool = field(default=False, repr=False)
    _receive_task: Any = field(default=None, repr=False)

    @property
    def url(self) -> str:
        return f"ws://{self.host}:{self.port}"

    @property
    def is_connected(self) -> bool:
        return self._ws is not None and self._ws.open

    async def connect(self):
        """Connect to the conduit relay and identify as an agent."""
        self._closed = False
        self._ws = await websockets.connect(self.url)
        await self._send({"type": "agent_connected", "name": self.name})
        self._receive_task = asyncio.create_task(self._receive_loop())

    async def close(self):
        """Gracefully disconnect."""
        self._closed = True
        if self._receive_task:
            self._receive_task.cancel()
            try:
                await self._receive_task
            except asyncio.CancelledError:
                pass
        if self._ws:
            await self._ws.close()
            self._ws = None

    async def send(self, msg: dict):
        """Send any JSON message to the relay (forwarded to appropriate extension)."""
        await self._send(msg)

    async def request(self, msg: dict, timeout: float = 30.0) -> dict:
        """Send a message and wait for response matched by tool_use_id or request_id."""
        request_id = msg.get("tool_use_id") or msg.get("request_id") or str(uuid.uuid4())
        if "tool_use_id" not in msg and "request_id" not in msg:
            msg["request_id"] = request_id

        future = asyncio.get_event_loop().create_future()
        self._pending[request_id] = future
        await self._send(msg)
        try:
            return await asyncio.wait_for(future, timeout=timeout)
        except asyncio.TimeoutError:
            self._pending.pop(request_id, None)
            raise TimeoutError(f"Request timed out after {timeout}s")

    async def tool_call(
        self,
        tool: str,
        args: dict | None = None,
        tab_id: int | None = None,
        timeout: float = 30.0,
    ) -> dict:
        """Execute a tool on a connected browser extension."""
        tool_use_id = str(uuid.uuid4())
        msg = {
            "type": "tool_call",
            "tool": tool,
            "args": args or {},
            "tool_use_id": tool_use_id,
        }
        if tab_id is not None:
            msg["tab_id"] = tab_id
        return await self.request(msg, timeout)

    async def list_tools(self, timeout: float = 5.0) -> dict:
        """Request tool list from connected extensions."""
        return await self.request({"type": "list_tools"}, timeout)

    def on(self, message_type: str, handler: Callable):
        """Register a handler for a specific inbound message type."""
        if message_type not in self._handlers:
            self._handlers[message_type] = []
        self._handlers[message_type].append(handler)

    # -- Private --

    async def _send(self, msg: dict):
        if not self._ws or not self._ws.open:
            raise ConnectionError("Not connected")
        await self._ws.send(json.dumps(msg))

    async def _receive_loop(self):
        try:
            async for raw in self._ws:
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue

                msg_type = msg.get("type", "")

                # Auto-respond to ping
                if msg_type == "ping":
                    await self._send({"type": "pong"})
                    continue

                # Match pending requests by tool_use_id or request_id
                match_id = msg.get("tool_use_id") or msg.get("request_id")
                if match_id and match_id in self._pending:
                    future = self._pending.pop(match_id)
                    if not future.done():
                        future.set_result(msg)
                    continue

                # Dispatch to handlers
                for handler in self._handlers.get(msg_type, []):
                    try:
                        result = handler(msg)
                        if asyncio.iscoroutine(result):
                            await result
                    except Exception as e:
                        print(f"[ConduitClient] Handler error: {e}")

        except websockets.exceptions.ConnectionClosed:
            pass
        except asyncio.CancelledError:
            raise
