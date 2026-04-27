/**
 * Bridge Extension Service Worker
 *
 * Initializes the native messaging bridge and handles external messages
 * from client extensions, relaying them to the native host.
 */

import { nativeBridge } from './native-bridge';
import { clientRegistry } from './client-registry';

const LOG = '[BridgeSW]';

// Initialize native bridge on startup
nativeBridge.connect();
console.log(`${LOG} Bridge service worker started`);

// Track pending requests: requestId -> { extensionId, sendResponse }
const pendingRequests = new Map<
  string,
  { extensionId: string; resolve: (response: Record<string, unknown>) => void }
>();

// Forward host responses to pending client requests
nativeBridge.onMessage((msg) => {
  const requestId = msg['request_id'] as string | undefined;
  if (requestId && pendingRequests.has(requestId)) {
    const pending = pendingRequests.get(requestId)!;
    pendingRequests.delete(requestId);
    clientRegistry.recordMessage(pending.extensionId, 'host->client', msg);
    pending.resolve(msg);
  }
});

// Handle messages from client extensions (via externally_connectable)
chrome.runtime.onMessageExternal.addListener(
  (message: Record<string, unknown>, sender, sendResponse) => {
    const extensionId = sender.id || 'unknown';
    const type = message['type'] as string;

    console.log(`${LOG} External message from ${extensionId}: ${type}`);

    switch (type) {
      case 'register': {
        const name = (message['name'] as string) || extensionId;
        clientRegistry.registerClient(extensionId, name);
        const status = nativeBridge.getStatus();
        sendResponse({
          type: 'registered',
          status: 'ok',
          wsPort: status.wsPort,
          hostConnected: status.connected,
        });
        return false;
      }

      case 'get_ws_port': {
        const status = nativeBridge.getStatus();
        sendResponse({
          type: 'ws_port',
          port: status.wsPort,
          hostConnected: status.connected,
        });
        return false;
      }

      case 'restart_host': {
        nativeBridge.close();
        nativeBridge.connect();
        sendResponse({ type: 'ok' });
        return false;
      }

      case 'get_bridge_status': {
        const status = nativeBridge.getStatus();
        const snapshot = clientRegistry.getSnapshot();
        sendResponse({
          type: 'bridge_status',
          bridge: status,
          ...snapshot,
        });
        return false;
      }

      case 'relay': {
        // Relay a message to the native host and return the response
        const payload = message['payload'] as Record<string, unknown>;
        if (!payload) {
          sendResponse({ type: 'error', message: 'Missing payload' });
          return false;
        }

        if (!nativeBridge.isConnected) {
          sendResponse({ type: 'error', message: 'Native host not connected' });
          return false;
        }

        const requestId = crypto.randomUUID();
        clientRegistry.recordMessage(extensionId, 'client->host', payload);

        pendingRequests.set(requestId, {
          extensionId,
          resolve: sendResponse,
        });

        nativeBridge.sendMessage({ ...payload, request_id: requestId });

        // Timeout after 30s
        setTimeout(() => {
          if (pendingRequests.has(requestId)) {
            pendingRequests.delete(requestId);
            sendResponse({ type: 'error', message: 'Request timed out' });
          }
        }, 30000);

        return true; // Keep sendResponse channel open for async reply
      }

      case 'relay_fire_and_forget': {
        // Send to host without waiting for response
        const payload = message['payload'] as Record<string, unknown>;
        if (!payload) {
          sendResponse({ type: 'error', message: 'Missing payload' });
          return false;
        }

        if (!nativeBridge.isConnected) {
          sendResponse({ type: 'error', message: 'Native host not connected' });
          return false;
        }

        clientRegistry.recordMessage(extensionId, 'client->host', payload);
        nativeBridge.sendMessage(payload);
        sendResponse({ type: 'ok' });
        return false;
      }

      default: {
        sendResponse({ type: 'error', message: `Unknown message type: ${type}` });
        return false;
      }
    }
  }
);

// Handle messages from the popup
chrome.runtime.onMessage.addListener(
  (message: Record<string, unknown>, _sender, sendResponse) => {
    const type = message['type'] as string;

    if (type === 'get_status') {
      const status = nativeBridge.getStatus();
      const snapshot = clientRegistry.getSnapshot();
      sendResponse({
        type: 'status',
        bridge: status,
        ...snapshot,
      });
      return false;
    }

    if (type === 'reconnect') {
      nativeBridge.close();
      nativeBridge.connect();
      sendResponse({ type: 'ok' });
      return false;
    }

    return false;
  }
);
