"""
Category 3: Relay — forwards WS envelopes between agents and client extensions.

Also handles registration (category 1) at the connection level, since it
manages the extensions/agents/pending_requests routing tables.
"""

import asyncio
import json
import logging
import signal
import time
import threading
from dataclasses import dataclass

import websockets

from logger import MessageLogger
from messages import CType, ExtensionMessage, ExtensionConnected, AgentConnected, parse_envelope
from internal import InternalHandler

logger = logging.getLogger("conduit")

# Must match lib/types.ts CONDUIT_PORT_LIST
CONDUIT_PORT_LIST = [19840, 19851, 19862, 19873, 19884, 19895, 19906, 19917, 19928, 19939]
DEFAULT_PORT = CONDUIT_PORT_LIST[0]


@dataclass
class ClientConnection:
    ws: object
    client_id: str
    name: str = ""
    is_extension: bool = False
    agent_id: str | None = None


class ConduitServer:
    def __init__(self, host: str, port: int, internal: InternalHandler, msg_logger: MessageLogger):
        self.host = host
        self.port = port
        self.internal = internal
        self.msg_logger = msg_logger
        self.clients: dict[str, ClientConnection] = {}
        self.extensions: dict[str, str] = {}        # extension name → client_id
        self.agents: set[str] = set()                # agent client_ids
        self.pending_requests: dict[str, str] = {}   # envelope id → requester client_id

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
                    raw = json.loads(raw_message)
                except json.JSONDecodeError:
                    continue
                msg = parse_envelope(raw)
                await self.route(client_id, msg, raw)
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            await self.cleanup(client_id)

    async def route(self, client_id: str, msg: ExtensionMessage, raw: dict):
        """Route an envelope based on its c_type and method."""
        self.msg_logger.log("in", raw, from_id=client_id)

        # -- Registration (conduit-handled, modifies routing tables) --
        if msg.method == "extension_connected":
            name = msg.params.name if isinstance(msg, ExtensionConnected) else ""
            client = self.clients.get(client_id)
            if client and name:
                client.name = name
                client.is_extension = True
                self.extensions[name] = client_id
                logger.info(f"Extension registered: {name} (client={client_id})")
            return

        if msg.method == "agent_connected":
            name = msg.params.name if isinstance(msg, AgentConnected) and msg.params else ""
            client = self.clients.get(client_id)
            if client:
                client.name = name or f"agent-{client_id[:8]}"
            self.agents.add(client_id)
            logger.info(f"Agent registered: {client.name if client else client_id}")
            return

        # -- Ping/pong (relay-level) --
        if msg.method == "ping":
            pong = {"extension": msg.extension, "id": msg.id, "ts": int(time.time() * 1000), "method": "pong"}
            await self._send_to(client_id, pong)
            return

        if msg.method == "pong":
            return

        # -- Response routing (has result or error → route back to requester) --
        if msg.result is not None or msg.error is not None:
            requester_id = self.pending_requests.pop(msg.id, None)
            if requester_id:
                self.msg_logger.log("out", raw, from_id=client_id)
                await self._send_to(requester_id, raw)
            return

        # -- Request routing --
        if msg.c_type == CType.RELAY or client_id in self.agents:
            # Agent → extension: forward to named extension
            target_client_id = self.extensions.get(msg.extension)
            if target_client_id:
                self.pending_requests[msg.id] = client_id
                self.msg_logger.log("fwd", raw, from_id=client_id)
                await self._send_to(target_client_id, raw)
                return

        # Fall through to internal handling (conduit methods, or extension → pool)
        response = await self.internal.handle(msg)
        if response:
            wire = response.to_wire()
            self.msg_logger.log("out", wire, from_id="conduit")
            await self._send_to(client_id, wire)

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
            await self.internal.agent_pool.release(client.agent_id)
        self.agents.discard(client_id)
        stale_exts = [name for name, cid in self.extensions.items() if cid == client_id]
        for name in stale_exts:
            del self.extensions[name]
            logger.info(f"Extension unregistered: {name}")
        stale_reqs = [eid for eid, cid in self.pending_requests.items() if cid == client_id]
        for eid in stale_reqs:
            del self.pending_requests[eid]
        logger.info(f"Client disconnected: {client_id} ({client.name or 'unnamed'})")

    def get_connections_snapshot(self) -> list[dict]:
        return [
            {"client_id": cid, "name": c.name or "unnamed", "is_extension": c.is_extension}
            for cid, c in self.clients.items()
        ]

    def start(self, shutdown_event: threading.Event, port_callback=None):
        """Start the WS server (blocking — runs the asyncio event loop)."""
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
            loop.run_until_complete(self._run(shutdown_event, port_callback))
        except (KeyboardInterrupt, asyncio.CancelledError):
            pass
        except Exception as e:
            logger.error(f"Server crashed: {type(e).__name__}: {e}")
        finally:
            loop.close()

    async def _run(self, shutdown_event: threading.Event, port_callback=None):
        server = None
        for attempt_port in CONDUIT_PORT_LIST:
            try:
                server = await websockets.serve(
                    self.handler, self.host, attempt_port,
                    ping_interval=30, ping_timeout=10,
                )
                self.port = server.sockets[0].getsockname()[1]
                break
            except OSError as e:
                logger.warning(f"Port {attempt_port} unavailable ({e}), trying next")
                continue

        if not server:
            raise RuntimeError(f"All conduit ports unavailable: {CONDUIT_PORT_LIST}")

        logger.info(f"Listening on ws://{self.host}:{self.port}")

        if port_callback:
            port_callback(self.port)

        try:
            while not shutdown_event.is_set():
                await asyncio.sleep(1)
        finally:
            if server:
                server.close()
                await server.wait_closed()
