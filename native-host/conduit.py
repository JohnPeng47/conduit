#!/usr/bin/env python3
"""
Conduit — Native Messaging Host + WebSocket Relay.

Entry point: wires together the transport, relay, internal handlers,
and native messaging dispatch. Can also be run standalone.

    python conduit.py
    python conduit.py --port 19840
"""

import asyncio
import argparse
import json
import logging
import os
import platform
import signal
import shutil
import sys
import threading

from logger import MessageLogger
from messages import (
    parse_native,
    NativeConduitConnected,
    NativeGetStatus,
    NativeInstallSkills,
    NativePing,
    NativePong,
    NativeReady,
    NativeSkillsInstalled,
    NativeStatus,
)
from native_messaging import native_read, native_write, is_native_messaging
from internal import AgentPool, InternalHandler
from relay import ConduitServer, DEFAULT_PORT, CONDUIT_PORT_LIST

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_DIR = os.path.dirname(SCRIPT_DIR)

logger = logging.getLogger("conduit")

_conduit_server: ConduitServer | None = None


# ── Skill installation (triggered by native messages) ────────────────────────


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


# ── Native messaging dispatch (category 2) ──────────────────────────────────


def native_messaging_loop(shutdown_event: threading.Event):
    """Read native messages from the conduit extension and dispatch them."""
    try:
        while not shutdown_event.is_set():
            raw = native_read()
            if raw is None:
                logger.info("Native messaging stdin closed, shutting down")
                break

            msg = parse_native(raw)

            if isinstance(msg, NativePing):
                native_write(NativePong().model_dump())

            elif isinstance(msg, NativeGetStatus):
                connections = _conduit_server.get_connections_snapshot() if _conduit_server else []
                native_write(NativeStatus(
                    ws_port=DEFAULT_PORT,
                    connections=connections,
                ).model_dump())

            elif isinstance(msg, NativeConduitConnected):
                logger.info(f"Conduit extension connected: {msg.name}")
                install_all_skills()
                native_write(NativeReady(ws_port=DEFAULT_PORT).model_dump())

            elif isinstance(msg, NativeInstallSkills):
                install_all_skills()
                native_write(NativeSkillsInstalled().model_dump())

            else:
                logger.debug(f"Native message: {msg.type}")

    except Exception as e:
        logger.error(f"Native messaging loop error: {e}")
    finally:
        shutdown_event.set()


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

    msg_logger = MessageLogger(log_dir)
    msg_logger.open()

    agent_pool = AgentPool(pool_size=args.pool_size, storage_root=args.storage_root)
    internal = InternalHandler(agent_pool)

    global _conduit_server
    server = ConduitServer(args.host, args.port, internal, msg_logger)
    _conduit_server = server

    shutdown_event = threading.Event()

    if native_mode:
        nm_thread = threading.Thread(target=native_messaging_loop, args=(shutdown_event,), daemon=True)
        nm_thread.start()

    port_file = os.path.join(log_dir, "port")

    def on_port_ready(actual_port: int):
        if native_mode:
            native_write(NativeReady(ws_port=actual_port).model_dump())
        try:
            with open(port_file, "w") as f:
                f.write(str(actual_port))
        except Exception as e:
            logger.warning(f"Failed to write port file: {e}")
        logger.info(f"Server listening on {args.host}:{actual_port}")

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
        loop.run_until_complete(
            server.run(shutdown_event if native_mode else None, port_callback=on_port_ready)
        )
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    except Exception as e:
        logger.error(f"Server crashed: {type(e).__name__}: {e}")
    finally:
        msg_logger.close()
        loop.close()
        logger.info("Server stopped")


if __name__ == "__main__":
    main()
