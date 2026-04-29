#!/usr/bin/env python3
"""
Conduit — Native Messaging Host + WebSocket Relay.

Entry point: wires together the two servers (NativeServer for stdio,
ConduitServer for WS), the internal handler, and skill installation.

    python conduit.py
    python conduit.py --port 19840
"""

import os
import sys

# Ensure sibling modules are importable regardless of working directory
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import json
import argparse
import logging
import platform
import shutil
import sys
import threading

from logger import MessageLogger
from messages import NativeReady
from native_messaging import NativeServer, native_write, is_native_messaging
from internal import AgentPool, InternalHandler
from relay import ConduitServer, DEFAULT_PORT

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_DIR = os.path.dirname(SCRIPT_DIR)

logger = logging.getLogger("conduit")


# ── Skill installation ───────────────────────────────────────────────────────


def install_all_skills():
    """Scan extensions/ for conduit.json manifests and install skills/commands."""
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

        for dest_name, src_rel in manifest.get("skills", {}).items():
            src = os.path.join(ext_dir, src_rel)
            if os.path.isfile(src):
                try:
                    shutil.copy2(src, os.path.join(commands_dir, dest_name))
                    installed.append(f"{ext_name}/{dest_name}")
                except OSError as e:
                    logger.warning(f"Failed to install {ext_name}/{dest_name}: {e}")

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


# ── App data directory ───────────────────────────────────────────────────────


def get_app_dir() -> str:
    system = platform.system()
    if system == "Windows":
        base = os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))
        return os.path.join(base, ".conduit")
    elif system == "Darwin":
        return os.path.expanduser("~/Library/Application Support/.conduit")
    else:
        return os.path.expanduser("~/.local/share/.conduit")


# ── Entry point ──────────────────────────────────────────────────────────────


def main():
    parser = argparse.ArgumentParser(description="Conduit — WebSocket Relay + Agent Pool")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--host", default="127.0.0.1")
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

    # -- Shared components --
    msg_logger = MessageLogger(log_dir)
    msg_logger.open()

    agent_pool = AgentPool(pool_size=args.pool_size, storage_root=args.storage_root)
    internal = InternalHandler(agent_pool, log_dir=log_dir)
    shutdown_event = threading.Event()

    # -- WS server (extensions/agents ↔ conduit.py) --
    ws_server = ConduitServer(args.host, args.port, internal, msg_logger)
    internal.get_connections = ws_server.get_connections_snapshot

    # -- Native server (conduit extension ↔ conduit.py, stdio) --
    native_server = NativeServer(
        ws_port=args.port,
        get_connections=ws_server.get_connections_snapshot,
        on_connect=install_all_skills,
    )

    # -- Port file + native notification --
    port_file = os.path.join(log_dir, "port")

    def on_port_ready(actual_port: int):
        native_server.ws_port = actual_port
        if native_mode:
            native_write(NativeReady(ws_port=actual_port).to_wire())
        try:
            with open(port_file, "w") as f:
                f.write(str(actual_port))
        except Exception as e:
            logger.warning(f"Failed to write port file: {e}")

    # -- Start both servers --
    try:
        if native_mode:
            native_server.start(shutdown_event)
        ws_server.start(shutdown_event, port_callback=on_port_ready)
    finally:
        msg_logger.close()
        logger.info("Server stopped")


if __name__ == "__main__":
    main()
