"""
Native messaging transport layer.

Chrome native messaging uses length-prefixed JSON over stdin/stdout.
This module handles only the wire protocol — no application logic.
"""

import json
import struct
import sys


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
