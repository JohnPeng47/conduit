"""
Message logger — writes every WS envelope to ~/.conduit/messages.jsonl.
"""

import json
import os
import time


class MessageLogger:
    """Append-only JSONL log of all WS traffic through conduit."""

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
        if "error" in envelope:
            entry["error"] = envelope["error"]
        try:
            self._file.write(json.dumps(entry) + "\n")
            self._file.flush()
        except Exception:
            pass
