"""
Conduit WebSocket Client (Python)

All messages use the ConduitEnvelope format:
  {extension, id, ts, method, params?, result?, error?}

Usage:
    from conduit_client import ConduitClient

    async def main():
        client = ConduitClient(name="my-agent")
        await client.connect()

        result = await client.request("webrig", "tool_call", {
            "tool": "screenshot", "args": {}, "tool_use_id": "abc"
        })
        print(result["result"])

        await client.close()
"""

import asyncio
import json
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable

try:
    import websockets
except ImportError:
    raise ImportError("Install websockets: pip install websockets")

DEFAULT_HOST = "localhost"
# Must match lib/types.ts CONDUIT_PORT_LIST
CONDUIT_PORT_LIST = [19840, 19851, 19862, 19873, 19884, 19895, 19906, 19917, 19928, 19939]
DEFAULT_PORT = CONDUIT_PORT_LIST[0]


def _envelope(extension: str, method: str, params: dict | None = None,
              result: Any = None, error: dict | None = None,
              msg_id: str | None = None) -> dict:
    """Build a ConduitEnvelope."""
    env = {
        "extension": extension,
        "id": msg_id or str(uuid.uuid4()),
        "ts": int(time.time() * 1000),
        "method": method,
    }
    if params is not None:
        env["params"] = params
    if result is not None:
        env["result"] = result
    if error is not None:
        env["error"] = error
    return env


@dataclass
class ConduitClient:
    """WebSocket client for connecting to conduit as an agent."""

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
        """Connect and identify as an agent. Tries all ports in CONDUIT_PORT_LIST."""
        self._closed = False
        last_error = None
        for port in CONDUIT_PORT_LIST:
            url = f"ws://{self.host}:{port}"
            try:
                self._ws = await websockets.connect(url, open_timeout=2)
                self.port = port
                await self._send(_envelope("_agent", "agent_connected", {"name": self.name}))
                self._receive_task = asyncio.create_task(self._receive_loop())
                return
            except (ConnectionRefusedError, OSError, asyncio.TimeoutError) as e:
                last_error = e
                continue
        raise ConnectionRefusedError(
            f"Cannot connect to conduit on any port: {CONDUIT_PORT_LIST}. Last error: {last_error}"
        )

    async def close(self):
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

    async def send(self, envelope: dict):
        """Send a raw envelope."""
        await self._send(envelope)

    async def emit(self, extension: str, method: str, params: dict | None = None) -> str:
        """Build and send an envelope. Returns the message id."""
        env = _envelope(extension, method, params)
        await self._send(env)
        return env["id"]

    async def request(self, extension: str, method: str,
                      params: dict | None = None, timeout: float = 30.0) -> dict:
        """Send a request and wait for response matched by id."""
        env = _envelope(extension, method, params)
        msg_id = env["id"]

        future = asyncio.get_event_loop().create_future()
        self._pending[msg_id] = future
        await self._send(env)
        try:
            return await asyncio.wait_for(future, timeout=timeout)
        except asyncio.TimeoutError:
            self._pending.pop(msg_id, None)
            raise TimeoutError(f"Request timed out after {timeout}s")

    async def tool_call(self, extension: str, tool: str,
                        args: dict | None = None, tab_id: int | None = None,
                        timeout: float = 30.0) -> dict:
        """Convenience: call a tool on an extension."""
        params = {
            "tool": tool,
            "args": args or {},
            "tool_use_id": str(uuid.uuid4()),
        }
        if tab_id is not None:
            params["tab_id"] = tab_id
        return await self.request(extension, "tool_call", params, timeout)

    async def list_tools(self, extension: str, timeout: float = 5.0) -> dict:
        return await self.request(extension, "list_tools", timeout=timeout)

    def on(self, method: str, handler: Callable):
        """Register a handler for a specific inbound method."""
        if method not in self._handlers:
            self._handlers[method] = []
        self._handlers[method].append(handler)

    # -- Private --

    async def _send(self, envelope: dict):
        if not self._ws or not self._ws.open:
            raise ConnectionError("Not connected")
        await self._ws.send(json.dumps(envelope))

    async def _receive_loop(self):
        try:
            async for raw in self._ws:
                try:
                    envelope = json.loads(raw)
                except json.JSONDecodeError:
                    continue

                method = envelope.get("method", "")

                if method == "ping":
                    await self._send(_envelope("_agent", "pong", msg_id=envelope.get("id")))
                    continue

                msg_id = envelope.get("id")
                if msg_id and msg_id in self._pending:
                    future = self._pending.pop(msg_id)
                    if not future.done():
                        future.set_result(envelope)
                    continue

                for handler in self._handlers.get(method, []):
                    try:
                        result = handler(envelope)
                        if asyncio.iscoroutine(result):
                            await result
                    except Exception as e:
                        print(f"[ConduitClient] Handler error: {e}")

        except websockets.exceptions.ConnectionClosed:
            pass
        except asyncio.CancelledError:
            raise


class ConduitCLICommand:
    """Base class for CLI commands installed by conduit.

    Subclass this and implement your CLI logic. The confirm_install
    method provides a built-in subcommand that verifies the full
    round-trip: client -> conduit.py -> extension WS -> extension -> back.
    """

    def __init__(self, extension_name: str, host: str = DEFAULT_HOST, port: int = DEFAULT_PORT):
        self.extension_name = extension_name
        self.host = host
        self.port = port

    async def confirm_install(self) -> bool:
        """Verify the extension is alive by pinging through the full stack.

        Returns True if the extension responded, False otherwise.
        """
        client = ConduitClient(name=f"{self.extension_name}-install-check",
                               host=self.host, port=self.port)
        try:
            await client.connect()
            resp = await client.request(
                self.extension_name, "ping", timeout=5.0,
            )
            alive = resp.get("method") == "pong" or resp.get("result") is not None
            if alive:
                print(f"[conduit] {self.extension_name} extension confirmed alive")
            else:
                print(f"[conduit] {self.extension_name} unexpected response: {resp}")
            return alive
        except (ConnectionRefusedError, TimeoutError, OSError) as e:
            print(f"[conduit] {self.extension_name} not reachable: {e}")
            return False
        finally:
            await client.close()
