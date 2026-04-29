"""
Conduit message type hierarchy.

All messages in the conduit system derive from ConduitMessage, which carries
a c_type discriminator indicating the message category:

  NATIVE   — stdio between conduit.py and the conduit Chrome extension
  CONDUIT  — WS messages handled internally by conduit.py
  RELAY    — WS messages forwarded opaquely between agents and client extensions
"""

from __future__ import annotations

import time
import uuid
from enum import Enum
from typing import Any, Literal

from pydantic import BaseModel, Field


def _now_ms() -> int:
    return int(time.time() * 1000)


def _uuid4_str() -> str:
    return str(uuid.uuid4())


class CType(str, Enum):
    NATIVE = "native"
    CONDUIT = "conduit"
    RELAY = "relay"


class ConduitMessage(BaseModel):
    c_type: CType


# ── Native messages (cat 2, stdio) ──────────────────────────────────────────


class NativeMessage(ConduitMessage):
    c_type: Literal[CType.NATIVE] = CType.NATIVE
    type: str

    def to_wire(self) -> dict:
        """Serialize for the stdio wire format (excludes c_type)."""
        return self.model_dump(exclude={"c_type"})


class NativeConduitConnected(NativeMessage):
    type: Literal["conduit_connected"] = "conduit_connected"
    name: str = ""


class NativeReady(NativeMessage):
    type: Literal["ready"] = "ready"
    ws_port: int


class NativePing(NativeMessage):
    type: Literal["ping"] = "ping"


class NativePong(NativeMessage):
    type: Literal["pong"] = "pong"
    status: str = "running"


class NativeGetStatus(NativeMessage):
    type: Literal["get_status"] = "get_status"


class NativeStatus(NativeMessage):
    type: Literal["status"] = "status"
    ws_port: int
    status: str = "running"
    connections: list[dict] = Field(default_factory=list)


class NativeInstallSkills(NativeMessage):
    type: Literal["install_skills"] = "install_skills"


class NativeSkillsInstalled(NativeMessage):
    type: Literal["skills_installed"] = "skills_installed"
    success: bool = True


# ── Extension messages (cats 1 & 3, WS) ─────────────────────────────────────


class ErrorDetail(BaseModel):
    code: int
    message: str


class ExtensionMessage(ConduitMessage):
    """WS envelope — either handled by conduit (CONDUIT) or forwarded (RELAY)."""
    c_type: Literal[CType.CONDUIT, CType.RELAY]
    extension: str
    id: str = Field(default_factory=_uuid4_str)
    ts: int = Field(default_factory=_now_ms)
    method: str
    params: dict[str, Any] | None = None
    result: Any | None = None
    error: ErrorDetail | None = None

    def to_wire(self) -> dict:
        """Serialize for the WS wire format (excludes c_type)."""
        d: dict[str, Any] = {
            "extension": self.extension,
            "id": self.id,
            "ts": self.ts,
            "method": self.method,
        }
        if self.params is not None:
            d["params"] = self.params.model_dump() if isinstance(self.params, BaseModel) else self.params
        if self.result is not None:
            d["result"] = self.result
        if self.error is not None:
            d["error"] = {"code": self.error.code, "message": self.error.message}
        return d

    def make_response(self, *, result: Any = None, error: ErrorDetail | None = None) -> ExtensionMessage:
        """Create a response envelope matching this request's extension/id/method."""
        return ExtensionMessage(
            c_type=self.c_type,
            extension=self.extension,
            id=self.id,
            method=self.method,
            result=result,
            error=error,
        )


# Category 1: Conduit-handled (never forwarded)


class ExtensionConnectedParams(BaseModel):
    name: str


class ExtensionConnected(ExtensionMessage):
    c_type: Literal[CType.CONDUIT] = CType.CONDUIT
    method: Literal["extension_connected"] = "extension_connected"
    params: ExtensionConnectedParams


class AgentConnectedParams(BaseModel):
    name: str = ""


class AgentConnected(ExtensionMessage):
    c_type: Literal[CType.CONDUIT] = CType.CONDUIT
    method: Literal["agent_connected"] = "agent_connected"
    params: AgentConnectedParams | None = None


class Ping(ExtensionMessage):
    c_type: Literal[CType.CONDUIT] = CType.CONDUIT
    method: Literal["ping"] = "ping"


class Pong(ExtensionMessage):
    c_type: Literal[CType.CONDUIT] = CType.CONDUIT
    method: Literal["pong"] = "pong"


class WarmPool(ExtensionMessage):
    c_type: Literal[CType.CONDUIT] = CType.CONDUIT
    method: Literal["warm_pool"] = "warm_pool"


class QueryParams(BaseModel):
    query: str
    context: str = ""
    chat_id: str = "unknown"


class Query(ExtensionMessage):
    c_type: Literal[CType.CONDUIT] = CType.CONDUIT
    method: Literal["query"] = "query"
    params: QueryParams


class GetStatus(ExtensionMessage):
    c_type: Literal[CType.CONDUIT] = CType.CONDUIT
    method: Literal["get_status"] = "get_status"


class SetStorageRootParams(BaseModel):
    path: str


class SetStorageRoot(ExtensionMessage):
    c_type: Literal[CType.CONDUIT] = CType.CONDUIT
    method: Literal["set_storage_root"] = "set_storage_root"
    params: SetStorageRootParams


class GetChatHistoryParams(BaseModel):
    chat_id: str


class GetChatHistory(ExtensionMessage):
    c_type: Literal[CType.CONDUIT] = CType.CONDUIT
    method: Literal["get_chat_history"] = "get_chat_history"
    params: GetChatHistoryParams


class SwLogEntry(BaseModel):
    level: str
    args: list[str]
    timestamp: int


class SwLogParams(BaseModel):
    entries: list[SwLogEntry]


class SwLog(ExtensionMessage):
    c_type: Literal[CType.CONDUIT] = CType.CONDUIT
    method: Literal["sw_log"] = "sw_log"
    params: SwLogParams


# Category 3: Relay — no subclass needed.
# A plain ExtensionMessage with c_type=RELAY and any method is forwarded opaquely.


# ── Parsing helpers ──────────────────────────────────────────────────────────

CONDUIT_METHODS = {
    "extension_connected": ExtensionConnected,
    "agent_connected": AgentConnected,
    "ping": Ping,
    "pong": Pong,
    "warm_pool": WarmPool,
    "query": Query,
    "get_status": GetStatus,
    "set_storage_root": SetStorageRoot,
    "get_chat_history": GetChatHistory,
    "sw_log": SwLog,
}

NATIVE_TYPES = {
    "conduit_connected": NativeConduitConnected,
    "ping": NativePing,
    "get_status": NativeGetStatus,
    "install_skills": NativeInstallSkills,
}


def parse_envelope(raw: dict) -> ExtensionMessage:
    """Parse a raw WS JSON dict into a typed ExtensionMessage."""
    method = raw.get("method", "")
    cls = CONDUIT_METHODS.get(method)
    if cls:
        try:
            return cls.model_validate(raw)
        except Exception:
            pass  # malformed params — fall through to relay
    return ExtensionMessage(c_type=CType.RELAY, **raw)


def parse_native(raw: dict) -> NativeMessage:
    """Parse a raw native messaging JSON dict into a typed NativeMessage."""
    msg_type = raw.get("type", "")
    cls = NATIVE_TYPES.get(msg_type)
    if cls:
        return cls.model_validate(raw)
    return NativeMessage(type=msg_type)
