"""
Bridge WebSocket Client (Python)

Connects to the bridge relay's WebSocket server for agent/CLI use.

Usage:
    import asyncio
    from bridge_client import BridgeClient

    async def main():
        client = BridgeClient(name="my-agent")
        await client.connect()

        # Call a tool on a connected browser extension
        result = await client.tool_call("screenshot", tab_id=0)
        print(result)

        # List available tools
        tools = await client.list_tools()
        print(tools)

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
class BridgeClient:
    """WebSocket client for connecting to the bridge relay as an agent."""

    name: str
    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    auto_reconnect: bool = True
    max_reconnect_attempts: int = 30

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
        """Connect to the bridge relay and identify as an agent."""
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

    async def tool_call(
        self,
        tool: str,
        args: dict | None = None,
        tab_id: int | None = None,
        timeout: float = 30.0,
    ) -> dict:
        """Execute a tool on a connected browser extension.

        Returns the tool result message.
        """
        tool_use_id = str(uuid.uuid4())
        msg = {
            "type": "tool_call",
            "tool": tool,
            "args": args or {},
            "tool_use_id": tool_use_id,
        }
        if tab_id is not None:
            msg["tab_id"] = tab_id

        return await self._request(msg, tool_use_id, timeout)

    async def list_tools(self, timeout: float = 5.0) -> dict:
        """Request tool list from connected browser extensions."""
        request_id = str(uuid.uuid4())
        msg = {"type": "list_tools", "request_id": request_id}
        return await self._request(msg, request_id, timeout)

    async def list_browsers(self, timeout: float = 5.0) -> dict:
        """List connected browser extensions."""
        request_id = str(uuid.uuid4())
        msg = {"type": "list_browsers", "request_id": request_id}
        return await self._request(msg, request_id, timeout)

    async def list_tab_groups(self, timeout: float = 5.0) -> dict:
        """Request tab groups from connected browser extensions."""
        request_id = str(uuid.uuid4())
        msg = {"type": "list_tab_groups", "request_id": request_id}
        return await self._request(msg, request_id, timeout)

    def on(self, message_type: str, handler: Callable):
        """Register a handler for a specific message type."""
        if message_type not in self._handlers:
            self._handlers[message_type] = []
        self._handlers[message_type].append(handler)

    async def send(self, msg: dict):
        """Send a raw message to the relay."""
        await self._send(msg)

    # -- Private --

    async def _send(self, msg: dict):
        if not self._ws or not self._ws.open:
            raise ConnectionError("Not connected")
        await self._ws.send(json.dumps(msg))

    async def _request(self, msg: dict, request_id: str, timeout: float) -> dict:
        """Send a message and wait for a response matched by tool_use_id or request_id."""
        future = asyncio.get_event_loop().create_future()
        self._pending[request_id] = future
        await self._send(msg)
        try:
            return await asyncio.wait_for(future, timeout=timeout)
        except asyncio.TimeoutError:
            self._pending.pop(request_id, None)
            raise TimeoutError(f"Request {request_id} timed out after {timeout}s")

    async def _receive_loop(self):
        """Background task that receives messages and routes them."""
        try:
            async for raw in self._ws:
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue

                msg_type = msg.get("type", "")

                # Handle ping
                if msg_type == "ping":
                    await self._send({"type": "pong"})
                    continue

                # Check pending requests
                tool_use_id = msg.get("tool_use_id")
                request_id = msg.get("request_id")
                match_id = tool_use_id or request_id

                if match_id and match_id in self._pending:
                    future = self._pending.pop(match_id)
                    if not future.done():
                        future.set_result(msg)
                    continue

                # Dispatch to handlers
                handlers = self._handlers.get(msg_type, [])
                for handler in handlers:
                    try:
                        result = handler(msg)
                        if asyncio.iscoroutine(result):
                            await result
                    except Exception as e:
                        print(f"[BridgeClient] Handler error: {e}")

        except websockets.exceptions.ConnectionClosed:
            pass
        except asyncio.CancelledError:
            raise
        except Exception as e:
            print(f"[BridgeClient] Receive loop error: {e}")
