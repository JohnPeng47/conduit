/**
 * Conduit Extension Service Worker
 *
 * Initializes the native messaging bridge and handles external messages
 * from client extensions, relaying them to the native host.
 */

import { nativeConduit } from './native-conduit';
import { clientRegistry } from './client-registry';

const LOG = '[ConduitSW]';

// Initialize native bridge on startup
nativeConduit.connect();
console.log(`${LOG} Bridge service worker started`);

// Track pending requests: requestId -> { extensionId, sendResponse }
const pendingRequests = new Map<
  string,
  { extensionId: string; resolve: (response: Record<string, unknown>) => void }
>();

// Forward host responses to pending client requests
nativeConduit.onMessage((msg) => {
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
        const status = nativeConduit.getStatus();
        sendResponse({
          type: 'registered',
          status: 'ok',
          wsPort: status.wsPort,
          hostConnected: status.connected,
        });
        return false;
      }

      case 'get_ws_port': {
        const status = nativeConduit.getStatus();
        sendResponse({
          type: 'ws_port',
          port: status.wsPort,
          hostConnected: status.connected,
        });
        return false;
      }

      case 'restart_host': {
        nativeConduit.close();
        nativeConduit.connect();
        sendResponse({ type: 'ok' });
        return false;
      }

      case 'get_conduit_status': {
        const status = nativeConduit.getStatus();
        const snapshot = clientRegistry.getSnapshot();
        sendResponse({
          type: 'conduit_status',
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

        if (!nativeConduit.isConnected) {
          sendResponse({ type: 'error', message: 'Native host not connected' });
          return false;
        }

        const requestId = crypto.randomUUID();
        clientRegistry.recordMessage(extensionId, 'client->host', payload);

        pendingRequests.set(requestId, {
          extensionId,
          resolve: sendResponse,
        });

        nativeConduit.sendMessage({ ...payload, request_id: requestId });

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

        if (!nativeConduit.isConnected) {
          sendResponse({ type: 'error', message: 'Native host not connected' });
          return false;
        }

        clientRegistry.recordMessage(extensionId, 'client->host', payload);
        nativeConduit.sendMessage(payload);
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
      const status = nativeConduit.getStatus();
      const snapshot = clientRegistry.getSnapshot();
      sendResponse({
        type: 'status',
        bridge: status,
        ...snapshot,
      });
      return false;
    }

    if (type === 'reconnect') {
      nativeConduit.close();
      nativeConduit.connect();
      sendResponse({ type: 'ok' });
      return false;
    }

    return false;
  }
);
