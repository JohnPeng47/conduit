"""
Native messaging transport + server.

Chrome native messaging uses length-prefixed JSON over stdin/stdout.
NativeServer wraps this transport with a handle/run pattern that
mirrors ConduitServer for the WS transport.
"""

import json
import logging
import struct
import sys
import threading
from typing import Callable

from messages import (
    NativeMessage,
    NativeConduitConnected,
    NativeGetStatus,
    NativeInstallSkills,
    NativePing,
    NativePong,
    NativeReady,
    NativeSkillsInstalled,
    NativeStatus,
    parse_native,
)

logger = logging.getLogger("conduit")


# ── Wire protocol ────────────────────────────────────────────────────────────


def native_read() -> dict | None:
    """Read one native messaging frame from stdin. Returns None on EOF."""
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    raw_msg = sys.stdin.buffer.read(msg_len)
    if not raw_msg:
        return None
    return json.loads(raw_msg.decode("utf-8"))


def native_write(msg: dict):
    """Write one native messaging frame to stdout."""
    data = json.dumps(msg).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def is_native_messaging() -> bool:
    """True when launched by Chrome (stdin is not a terminal)."""
    return not sys.stdin.isatty()


# ── Server ───────────────────────────────────────────────────────────────────


class NativeServer:
    """Stdio server for the conduit extension ↔ conduit.py channel.

    Mirrors ConduitServer: has a handle() for dispatch and run() for the loop.
    """

    def __init__(self, ws_port: int, get_connections: Callable[[], list[dict]],
                 on_connect: Callable[[], None] | None = None):
        self.ws_port = ws_port
        self.get_connections = get_connections
        self.on_connect = on_connect

    def handle(self, msg: NativeMessage) -> NativeMessage | None:
        """Dispatch an inbound native message. Returns a response, or None."""
        if isinstance(msg, NativePing):
            return NativePong()

        elif isinstance(msg, NativeGetStatus):
            return NativeStatus(
                ws_port=self.ws_port,
                connections=self.get_connections(),
            )

        elif isinstance(msg, NativeConduitConnected):
            logger.info(f"Conduit extension connected: {msg.name}")
            if self.on_connect:
                self.on_connect()
            return NativeReady(ws_port=self.ws_port)

        elif isinstance(msg, NativeInstallSkills):
            if self.on_connect:
                self.on_connect()
            return NativeSkillsInstalled()

        else:
            logger.debug(f"Native message: {msg.type}")
            return None

    def start(self, shutdown_event: threading.Event):
        """Start the stdio loop in a background thread."""
        threading.Thread(target=self._run, args=(shutdown_event,), daemon=True).start()

    def _run(self, shutdown_event: threading.Event):
        """Blocking loop: read from stdio, dispatch, write response."""
        try:
            while not shutdown_event.is_set():
                raw = native_read()
                if raw is None:
                    logger.info("Native messaging stdin closed, shutting down")
                    break
                msg = parse_native(raw)
                resp = self.handle(msg)
                if resp:
                    native_write(resp.to_wire())
        except Exception as e:
            logger.error(f"Native messaging loop error: {e}")
        finally:
            shutdown_event.set()
