#!/usr/bin/env python3
"""
Installer for the Claude Conduit native messaging host.

Usage:
    python install.py              # full install
    python install.py --skip-build # skip npm build, just register native host

Works on Windows, macOS, and Linux.
"""

import glob
import json
import os
import platform
import shutil
import subprocess
import sys

HOST_NAME = "com.claude.conduit"
SYSTEM = platform.system()


def is_wsl() -> bool:
    """Detect if running inside Windows Subsystem for Linux."""
    try:
        with open("/proc/version", "r") as f:
            return "microsoft" in f.read().lower()
    except FileNotFoundError:
        return False


WSL = is_wsl()

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_DIR = os.path.dirname(SCRIPT_DIR)
CONDUIT_JS = os.path.join(PROJECT_DIR, "dist", "native-host", "conduit.js")
CONDUIT_SRC = os.path.join(SCRIPT_DIR, "src", "index.ts")
CONDUIT_DIST = os.path.join(PROJECT_DIR, "dist", "conduit")


def find_win_exe(name: str) -> str:
    """Find a Windows executable, checking PATH then System32 fallback."""
    found = shutil.which(name)
    if found:
        return found
    fallback = f"/mnt/c/Windows/System32/{name}"
    if os.path.isfile(fallback):
        return fallback
    raise FileNotFoundError(f"Cannot find {name} (checked PATH and {fallback})")


def wsl_to_win(path: str) -> str:
    """Convert a WSL path to a Windows path via wslpath."""
    return subprocess.check_output(["wslpath", "-w", path], text=True).strip()


def win_to_wsl(path: str) -> str:
    """Convert a Windows path to a WSL path via wslpath."""
    return subprocess.check_output(["wslpath", "-u", path], text=True).strip()


def get_windows_env(var: str) -> str:
    """Get a Windows environment variable from WSL."""
    cmd = find_win_exe("cmd.exe")
    return subprocess.check_output(
        [cmd, "/C", f"echo %{var}%"],
        text=True, stderr=subprocess.DEVNULL,
    ).strip()


def get_app_dir() -> str:
    if SYSTEM == "Windows":
        base = os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))
        return os.path.join(base, ".conduit")
    elif WSL:
        # Put app data on the Windows side so Chrome can read it
        local_app_data = get_windows_env("LOCALAPPDATA")
        wsl_path = win_to_wsl(local_app_data)
        return os.path.join(wsl_path, ".conduit")
    elif SYSTEM == "Darwin":
        return os.path.expanduser("~/Library/Application Support/.conduit")
    else:
        return os.path.expanduser("~/.local/share/.conduit")


APP_DIR = get_app_dir()


def info(msg): print(f"  [+] {msg}")
def warn(msg): print(f"  [!] {msg}")
def error(msg): print(f"  [x] {msg}")
def header(msg):
    print(f"\n{'='*60}")
    print(f"  {msg}")
    print(f"{'='*60}")


# -- Cleanup --

def cleanup():
    header("Cleaning up previous installation")

    if SYSTEM == "Windows":
        try:
            import winreg
            key_path = f"Software\\Google\\Chrome\\NativeMessagingHosts\\{HOST_NAME}"
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key_path)
            info(f"Removed registry key: HKCU\\{key_path}")
        except FileNotFoundError:
            info("No registry entry found")
        except Exception as e:
            warn(f"Could not remove registry key: {e}")
    elif WSL:
        # Use reg.exe to delete Windows registry key from WSL
        key_path = f"HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\{HOST_NAME}"
        reg = find_win_exe("reg.exe")
        result = subprocess.run(
            [reg, "delete", key_path, "/f"],
            capture_output=True, text=True,
        )
        if result.returncode == 0:
            info(f"Removed registry key: {key_path}")
        else:
            info("No registry entry found")
    elif SYSTEM == "Darwin":
        target = os.path.expanduser(
            f"~/Library/Application Support/Google/Chrome/NativeMessagingHosts/{HOST_NAME}.json"
        )
        if os.path.exists(target) or os.path.islink(target):
            os.remove(target)
            info(f"Removed: {target}")
    else:
        target = os.path.expanduser(
            f"~/.config/google-chrome/NativeMessagingHosts/{HOST_NAME}.json"
        )
        if os.path.exists(target) or os.path.islink(target):
            os.remove(target)
            info(f"Removed: {target}")

    if os.path.isdir(APP_DIR):
        shutil.rmtree(APP_DIR)
        info(f"Removed app data: {APP_DIR}")

    info("Cleanup complete")


# -- Prerequisites --

def check_prerequisites() -> bool:
    header("Checking prerequisites")
    ok = True

    if not shutil.which("node"):
        error("Node.js not found")
        ok = False
    else:
        info(f"Node.js: {subprocess.check_output(['node', '--version'], text=True).strip()}")

    if not shutil.which("npm"):
        error("npm not found")
        ok = False

    info(f"Python: {sys.version.split()[0]}")

    if not os.path.exists(CONDUIT_SRC):
        error(f"Host source not found: {CONDUIT_SRC}")
        ok = False

    # Check for claude CLI
    if shutil.which("claude"):
        info("Claude CLI: found")
    else:
        warn("Claude CLI not found - agents won't work until installed")

    return ok


# -- Build --

def build_extension() -> bool:
    header("Building extensions")
    npm = shutil.which("npm")
    if not npm:
        error("npm not found")
        return False

    info("Installing dependencies...")
    result = subprocess.run([npm, "install"], cwd=PROJECT_DIR)
    if result.returncode != 0:
        error("npm install failed")
        return False

    info("Building...")
    result = subprocess.run([npm, "run", "build"], cwd=PROJECT_DIR)
    if result.returncode != 0:
        error("Build failed")
        return False

    if os.path.isdir(CONDUIT_DIST):
        info(f"Build output: {CONDUIT_DIST}")
    else:
        error("dist/conduit not found after build")
        return False

    if os.path.exists(CONDUIT_JS):
        info(f"Native host build: {CONDUIT_JS}")
    else:
        error(f"Native host build not found: {CONDUIT_JS}")
        return False

    return True


# -- Chrome profiles --

def chrome_user_data_dir() -> str:
    if SYSTEM == "Windows":
        return os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\User Data")
    elif WSL:
        local_app_data = get_windows_env("LOCALAPPDATA")
        wsl_path = win_to_wsl(local_app_data)
        return os.path.join(wsl_path, "Google", "Chrome", "User Data")
    elif SYSTEM == "Darwin":
        return os.path.expanduser("~/Library/Application Support/Google/Chrome")
    else:
        return os.path.expanduser("~/.config/google-chrome")


def enumerate_profiles() -> list[dict]:
    chrome_dir = chrome_user_data_dir()
    profiles = []
    for prefs_path in glob.glob(os.path.join(chrome_dir, "*", "Preferences")):
        profile_dir = os.path.basename(os.path.dirname(prefs_path))
        if profile_dir in ("System Profile", "Guest Profile"):
            continue
        try:
            with open(prefs_path, "r", encoding="utf-8") as f:
                prefs = json.load(f)
        except (json.JSONDecodeError, OSError):
            continue
        name = prefs.get("profile", {}).get("name", profile_dir)
        acct = prefs.get("account_info", [])
        email = acct[0].get("email") if acct else None
        display = f"{name} ({email})" if email else name
        profiles.append({"dir": profile_dir, "name": display, "path": os.path.dirname(prefs_path)})
    return sorted(profiles, key=lambda p: p["dir"])


def detect_extension(profile: dict, ext_name: str) -> str | None:
    prefs_path = os.path.join(profile["path"], "Secure Preferences")
    try:
        with open(prefs_path, "r", encoding="utf-8") as f:
            prefs = json.load(f)
    except (json.JSONDecodeError, OSError):
        return None
    exts = prefs.get("extensions", {}).get("settings", {})
    for ext_id, ext_info in exts.items():
        ext_path = ext_info.get("path", "")
        if not ext_path:
            continue

        # On WSL, Chrome stores Windows paths — convert to WSL paths
        resolved_path = ext_path
        if WSL and (ext_path.startswith("C:") or ext_path.startswith("\\\\")):
            try:
                resolved_path = win_to_wsl(ext_path)
            except (subprocess.CalledProcessError, FileNotFoundError):
                continue

        if not os.path.isdir(resolved_path):
            continue

        manifest_path = os.path.join(resolved_path, "manifest.json")
        try:
            with open(manifest_path, "r", encoding="utf-8") as f:
                manifest = json.load(f)
            if manifest.get("name") == ext_name:
                return ext_id
        except (json.JSONDecodeError, OSError):
            pass
    return None


def setup_profile(profile: dict) -> str | None:
    # Show the Windows-accessible path if on WSL
    dist_display = wsl_to_win(CONDUIT_DIST) if WSL else CONDUIT_DIST
    print(f"\n  Profile: {profile['name']}")
    print(f"  1. Open Chrome with this profile")
    print(f"  2. Go to chrome://extensions")
    print(f"  3. Enable Developer mode")
    print(f"  4. Click 'Load unpacked' and select:")
    print(f"     {dist_display}")
    print()
    input("  Press Enter after loading the extension...")

    info(f"Scanning profile: {profile['path']}")
    prefs_path = os.path.join(profile["path"], "Secure Preferences")
    info(f"Secure Preferences exists: {os.path.exists(prefs_path)}")

    import time
    for i in range(6):
        ext_id = detect_extension(profile, "Claude Conduit")
        if ext_id:
            info(f"Extension detected: {ext_id}")
            return ext_id
        # On first attempt, dump what extensions we can see for debugging
        if i == 0:
            _debug_extensions(profile)
        print(f"\r  Waiting for Chrome to flush prefs... ({i+1}/6)", end="", flush=True)
        time.sleep(2)
    print()

    warn("Auto-detection failed. This usually means Chrome hasn't flushed")
    warn("Secure Preferences to disk yet. You can find the ID on chrome://extensions.")
    print()
    ext_id = input("  Paste extension ID (or Enter to skip): ").strip()
    return ext_id or None


def _debug_extensions(profile: dict):
    """Dump extension info to help diagnose detection failures."""
    prefs_path = os.path.join(profile["path"], "Secure Preferences")
    try:
        with open(prefs_path, "r", encoding="utf-8") as f:
            prefs = json.load(f)
    except (json.JSONDecodeError, OSError) as e:
        warn(f"  Cannot read Secure Preferences: {e}")
        return

    exts = prefs.get("extensions", {}).get("settings", {})
    info(f"  Found {len(exts)} extensions in Secure Preferences")

    # Look for anything that might be our extension
    for ext_id, ext_info in exts.items():
        ext_path = ext_info.get("path", "")
        if not ext_path:
            continue

        # Check if this looks like our dist path
        if "claude-annotation" in ext_path.lower() or "conduit" in ext_path.lower():
            info(f"  Candidate: {ext_id}")
            info(f"    path: {ext_path}")

            resolved = ext_path
            if WSL and (ext_path.startswith("C:") or ext_path.startswith("\\\\")):
                try:
                    resolved = win_to_wsl(ext_path)
                    info(f"    resolved: {resolved}")
                except Exception as e:
                    warn(f"    wslpath failed: {e}")
                    continue

            info(f"    isdir: {os.path.isdir(resolved)}")
            manifest = os.path.join(resolved, "manifest.json")
            info(f"    manifest exists: {os.path.exists(manifest)}")
            if os.path.exists(manifest):
                try:
                    with open(manifest) as f:
                        m = json.load(f)
                    info(f"    manifest name: {m.get('name', '???')}")
                except Exception as e:
                    warn(f"    manifest read error: {e}")


# -- Register --

def create_wrapper() -> str:
    """Create the platform-specific wrapper that Chrome launches.

    On WSL, Chrome (Windows) needs a .bat that calls wsl.exe to run Node.
    """
    os.makedirs(APP_DIR, exist_ok=True)

    if SYSTEM == "Windows":
        bat_path = os.path.join(APP_DIR, "conduit.bat")
        node_exe = (shutil.which("node") or "node").replace("/", "\\")
        host_win = CONDUIT_JS.replace("/", "\\")
        with open(bat_path, "w") as f:
            f.write(f'@echo off\r\n"{node_exe}" "{host_win}" %*\r\n')
        info(f"Created wrapper: {bat_path}")
        return bat_path
    elif WSL:
        # Create a .bat file on the Windows side that calls into WSL
        bat_path = os.path.join(APP_DIR, "conduit.bat")
        # Get the WSL distro name
        wsl_exe = find_win_exe("wsl.exe")
        raw = subprocess.check_output(
            [wsl_exe, "-l", "-q"],
            stderr=subprocess.DEVNULL,
        )
        # WSL outputs UTF-16-LE
        distros = [d.strip("\x00\r\n ") for d in raw.decode("utf-16-le", errors="ignore").splitlines() if d.strip("\x00\r\n ")]
        # Prefer the current distro (WSL_DISTRO_NAME env var)
        distro = os.environ.get("WSL_DISTRO_NAME", distros[0] if distros else "Ubuntu")
        info(f"WSL distro: {distro}")
        node_path = shutil.which("node") or "node"
        with open(bat_path, "w") as f:
            f.write(f'@echo off\r\nwsl.exe -d {distro} -- {node_path} {CONDUIT_JS} %*\r\n')
        info(f"Created WSL wrapper: {bat_path}")
        return bat_path
    else:
        sh_path = os.path.join(APP_DIR, "conduit.sh")
        node_path = shutil.which("node") or "node"
        with open(sh_path, "w") as f:
            f.write(f'#!/bin/sh\nexec "{node_path}" "{CONDUIT_JS}" "$@"\n')
        os.chmod(sh_path, 0o755)
        info(f"Created wrapper: {sh_path}")
        return sh_path


def register_native_host(extension_ids: list[str]):
    header("Registering native messaging host")
    origins = [f"chrome-extension://{eid}/" for eid in extension_ids]
    info(f"Allowed origins: {origins}")

    host_path = create_wrapper()

    # For WSL/Windows, the manifest path in the registry must be a Windows path
    if WSL:
        manifest_win_path = wsl_to_win(os.path.join(APP_DIR, f"{HOST_NAME}.json"))
        host_win_path = wsl_to_win(host_path)
    elif SYSTEM == "Windows":
        manifest_win_path = os.path.join(APP_DIR, f"{HOST_NAME}.json")
        host_win_path = host_path.replace("/", "\\")
    else:
        manifest_win_path = None
        host_win_path = None

    manifest_path = os.path.join(APP_DIR, f"{HOST_NAME}.json")
    manifest = {
        "name": HOST_NAME,
        "description": "Claude Conduit native messaging host",
        "path": host_win_path if host_win_path else host_path,
        "type": "stdio",
        "allowed_origins": origins,
    }
    with open(manifest_path, "w") as f:
        json.dump(manifest, f, indent=2)
    info(f"Wrote manifest: {manifest_path}")

    if SYSTEM == "Windows":
        import winreg
        key_path = f"Software\\Google\\Chrome\\NativeMessagingHosts\\{HOST_NAME}"
        key = winreg.CreateKey(winreg.HKEY_CURRENT_USER, key_path)
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, manifest_path)
        winreg.CloseKey(key)
        info(f"Registered: HKCU\\{key_path}")
    elif WSL:
        # Use reg.exe to write to Windows registry from WSL
        key_path = f"HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\{HOST_NAME}"
        reg = find_win_exe("reg.exe")
        result = subprocess.run(
            [reg, "add", key_path, "/ve", "/t", "REG_SZ", "/d", manifest_win_path, "/f"],
            capture_output=True, text=True,
        )
        if result.returncode == 0:
            info(f"Registered: {key_path}")
            info(f"  -> {manifest_win_path}")
        else:
            error(f"Failed to register: {result.stderr.strip()}")
    elif SYSTEM == "Darwin":
        target_dir = os.path.expanduser(
            "~/Library/Application Support/Google/Chrome/NativeMessagingHosts"
        )
        os.makedirs(target_dir, exist_ok=True)
        target = os.path.join(target_dir, f"{HOST_NAME}.json")
        if os.path.exists(target):
            os.remove(target)
        os.symlink(manifest_path, target)
        info(f"Symlinked: {target}")
    else:
        target_dir = os.path.expanduser("~/.config/google-chrome/NativeMessagingHosts")
        os.makedirs(target_dir, exist_ok=True)
        target = os.path.join(target_dir, f"{HOST_NAME}.json")
        if os.path.exists(target):
            os.remove(target)
        os.symlink(manifest_path, target)
        info(f"Symlinked: {target}")


# -- Main --

def main():
    print(f"\n  Claude Conduit Installer")
    platform_label = f"WSL ({SYSTEM})" if WSL else SYSTEM
    print(f"  Platform: {platform_label} ({platform.machine()})")
    print(f"  Project:  {PROJECT_DIR}")
    print(f"  Host:     {CONDUIT_JS}")
    print(f"  App dir:  {APP_DIR}")
    if WSL:
        print(f"  App dir (Win): {wsl_to_win(APP_DIR)}")

    skip_build = "--skip-build" in sys.argv

    cleanup()

    if not check_prerequisites():
        error("Prerequisites check failed")
        sys.exit(1)

    if not skip_build:
        if not build_extension():
            sys.exit(1)
    else:
        info("Skipping build")
        if not os.path.isdir(CONDUIT_DIST):
            error("dist/conduit not found. Run without --skip-build first.")
            sys.exit(1)
        if not os.path.exists(CONDUIT_JS):
            error(f"{CONDUIT_JS} not found. Run without --skip-build first.")
            sys.exit(1)

    os.makedirs(APP_DIR, exist_ok=True)

    profiles = enumerate_profiles()
    if not profiles:
        error("No Chrome profiles found")
        sys.exit(1)

    print("\n  Chrome profiles:")
    for i, p in enumerate(profiles, 1):
        print(f"    {i}. {p['name']}")
    selection = input("\n  Select profiles (e.g. 1,2): ").strip()
    try:
        indices = [int(x.strip()) for x in selection.split(",")]
    except ValueError:
        error("Invalid input")
        sys.exit(1)

    selected = [profiles[i-1] for i in indices if 1 <= i <= len(profiles)]
    if not selected:
        error("No valid profiles selected")
        sys.exit(1)

    extension_ids = []
    for profile in selected:
        ext_id = setup_profile(profile)
        if ext_id:
            extension_ids.append(ext_id)

    if not extension_ids:
        error("No extension IDs detected")
        sys.exit(1)

    register_native_host(extension_ids)

    header("Installation complete")
    print("  Restart Chrome to activate the conduit.")
    print()

    # Show paths for loading other extensions
    ext_dist = os.path.join(PROJECT_DIR, "dist", "extension")
    wr_dist = os.path.join(PROJECT_DIR, "dist", "webrig")
    if WSL:
        ext_display = wsl_to_win(ext_dist)
        wr_display = wsl_to_win(wr_dist)
    else:
        ext_display = ext_dist
        wr_display = wr_dist

    print("  Also load these as unpacked extensions (chrome://extensions):")
    print(f"    Annotation: {ext_display}")
    print(f"    WebRig:     {wr_display}")
    print()
    print("  Extensions connect to conduit automatically (no configuration needed).")
    print(f"  Logs: {APP_DIR}\n")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n  Aborted.")
        sys.exit(1)
