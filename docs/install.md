# Installation

## Prerequisites

- Chrome browser
- Node.js + npm
- Python 3 with `websockets` package
- Claude Code CLI (for annotation extension agent pool)

## Quick Start

```bash
# 1. Build all extensions
npm run build

# 2. Install native host (registers with Chrome, installs skills)
python3 native-host/install.py

# 3. Load extensions in Chrome (chrome://extensions, Developer mode)
#    Load unpacked: dist/conduit
#    Load unpacked: dist/webrig
#    Load unpacked: dist/extension   (annotation)
```

## What install.py Does

```
┌─────────────────────────────────────────────────────────┐
│  install.py                                             │
│                                                         │
│  1. npm run build              Build all 3 extensions   │
│  2. pip install websockets     Python dependency        │
│  3. Detect Chrome profiles     Scan User Data dir       │
│  4. User loads conduit ext     chrome://extensions      │
│  5. Detect extension ID        Poll Secure Preferences  │
│  6. Register native host       Write registry/symlink   │
│  7. Print paths                For webrig + annotation  │
└─────────────────────────────────────────────────────────┘
```

### Native Host Registration

The install script registers `com.claude.conduit` as a native messaging host:

| Platform | Registration |
|----------|-------------|
| Windows | Registry: `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.claude.conduit` |
| WSL | Registry via `reg.exe`, `.bat` wrapper calls `wsl.exe -- python3 conduit.py` |
| macOS | Symlink in `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/` |
| Linux | Symlink in `~/.config/google-chrome/NativeMessagingHosts/` |

### WSL-Specific Handling

When running from WSL:
- Chrome profiles found via `cmd.exe` → `%LOCALAPPDATA%` → `wslpath`
- Native host manifest placed on Windows filesystem (`/mnt/c/.../AppData/Local/.conduit/`)
- `.bat` wrapper bridges Chrome (Windows) → `wsl.exe` → Python (WSL)
- Extension paths displayed as `\\wsl.localhost\...` UNC paths

## Automatic Skill Installation

When conduit.py starts (triggered by conduit extension loading), it:

1. Scans `extensions/*/conduit.json` for manifests
2. Copies declared skills and commands to `~/.claude/commands/`
3. Runs on every reconnect to keep skills in sync with the repo

### conduit.json Format

```json
{
  "name": "webrig",
  "skills": {
    "browser.md": "commands/browser.md"
  },
  "commands": {
    "browser-ws-client.py": "commands/browser-ws-client.py"
  }
}
```

- `skills`: Markdown files (Claude Code skill descriptions)
- `commands`: Executable scripts (CLI tools)

Keys are destination filenames in `~/.claude/commands/`, values are source paths relative to the extension directory.

## Rebuilding After Code Changes

```bash
# Rebuild everything
npm run build

# Rebuild individual extensions
npm run build:conduit
npm run build:extension
npm run build:webrig

# Watch mode (auto-rebuild on changes)
npm run dev:conduit
npm run dev:extension
npm run dev:webrig
```

After rebuilding:
- **conduit extension**: Reload in chrome://extensions. This restarts conduit.py.
- **webrig/annotation**: Reload in chrome://extensions. Service worker reconnects automatically.
- **conduit.py changes**: Click "Reconnect" in conduit popup (or reload conduit extension).
- **Skill/command changes**: conduit.py re-installs on next reconnect.
