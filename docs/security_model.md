# Security Model

## Architecture

The system consists of a shared WebSocket relay (`conduit.py`) bound to `127.0.0.1:8084` and multiple Chrome extensions that connect to it. A single Conduit extension manages the lifecycle of the relay via Chrome's native messaging API. Client extensions (WebRig, Annotation, etc.) connect directly to the relay over WebSocket.

## Trust Boundary

The trust boundary is the local machine. The WebSocket server binds exclusively to `127.0.0.1`, rejecting connections from non-localhost addresses at both the TCP and application layers. Remote network access to the relay is not possible.

## Client Impersonation

**Client impersonation between extensions sharing the conduit is not preventable within this security model.** This is a fundamental consequence of Chrome's extension security architecture:

- Chrome extensions with `nativeMessaging` permission can execute arbitrary host processes, which can read any file accessible to the user.
- The WebSocket relay listens on a well-known localhost port, connectable by any local process.
- Any authentication token, shared secret, or capability declaration stored on disk or in `chrome.storage` (which is backed by on-disk LevelDB) is readable by any extension with filesystem access via a native host.
- There is no Chrome API that allows one extension to cryptographically verify the identity of another extension connecting over a shared local channel.

Therefore, a malicious extension installed in the same browser profile could:
1. Read any authentication tokens from the filesystem via a registered native host.
2. Connect to the WebSocket relay and impersonate any other extension.
3. Receive and respond to messages intended for the impersonated extension.

## Effective Permission Level

**The effective permission level of all extensions using the conduit should be assumed to be that of the extension with the highest privilege level installed.**

For example, if WebRig (which has `debugger`, `<all_urls>`, and `scripting` permissions) and Annotation (which has only `storage` and `activeTab`) both connect through the conduit, a compromised or malicious extension could impersonate WebRig and gain access to its full tool set (arbitrary JavaScript execution, screenshots, DOM access on all pages, etc.).

This means:
- Installing a high-privilege extension like WebRig elevates the attack surface for all extensions sharing the relay.
- Users should only install conduit client extensions that they trust to the same degree as the most privileged extension in the set.
- The conduit does not provide privilege separation between client extensions.

## Mitigations In Place

| Layer | Control | Protects Against |
|-------|---------|------------------|
| Network | `127.0.0.1` binding | Remote attackers |
| Application | Localhost origin check in WS handler | Spoofed remote connections |
| Routing | Capability-scoped message routing (planned) | Accidental cross-extension message delivery |

## Mitigations Not Possible

| Threat | Why |
|--------|-----|
| Malicious local process connecting to WS | Any localhost process can connect; no kernel-level caller identity |
| Extension impersonating another extension | Filesystem-accessible tokens are readable via `nativeMessaging` |
| Privilege escalation via conduit | All clients share the same relay; no process isolation between them |

## Comparison to Similar Systems

This is the same security model used by:
- **Chrome DevTools Protocol** (localhost WebSocket, no auth)
- **VS Code Debug Adapter Protocol** (localhost, trusted workspace)
- **Docker daemon socket** (local socket, root-equivalent access)
- **Electron IPC** (local channels, no inter-process auth)

In all these systems, local access implies trust. The security perimeter is the machine, not the communication channel.
