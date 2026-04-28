/**
 * Conduit Extension Service Worker
 *
 * Sole responsibilities:
 * 1. Launch conduit.py via native messaging (keeps it alive)
 * 2. Serve status to the popup (fetched from conduit.py)
 * 3. Expose ws_port and restart_host for any external callers
 */

import { nativeConduit } from './native-conduit';

const LOG = '[ConduitSW]';

// Launch conduit.py on startup
nativeConduit.connect();
console.log(`${LOG} Service worker started`);

// Handle messages from the popup and external callers
chrome.runtime.onMessage.addListener(
  (message: Record<string, unknown>, _sender, sendResponse) => {
    const type = message['type'] as string;

    if (type === 'get_status') {
      // Ask conduit.py for live connection info
      if (!nativeConduit.isConnected) {
        sendResponse({
          type: 'status',
          bridge: nativeConduit.getStatus(),
          connections: [],
        });
        return false;
      }

      // Request status from conduit.py via native messaging
      let responded = false;
      const unsub = nativeConduit.onMessage((msg) => {
        if (msg['type'] === 'status' && !responded) {
          responded = true;
          unsub();
          sendResponse({
            type: 'status',
            bridge: nativeConduit.getStatus(),
            connections: msg['connections'] || [],
          });
        }
      });

      nativeConduit.sendMessage({ type: 'get_status' });

      // Timeout fallback
      setTimeout(() => {
        if (!responded) {
          responded = true;
          unsub();
          sendResponse({
            type: 'status',
            bridge: nativeConduit.getStatus(),
            connections: [],
          });
        }
      }, 2000);

      return true; // async response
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

// Also handle external messages (other extensions asking for port/status)
chrome.runtime.onMessageExternal.addListener(
  (message: Record<string, unknown>, _sender, sendResponse) => {
    const type = message['type'] as string;

    if (type === 'get_ws_port') {
      const status = nativeConduit.getStatus();
      sendResponse({ type: 'ws_port', port: status.wsPort, hostConnected: status.connected });
      return false;
    }

    if (type === 'restart_host') {
      nativeConduit.close();
      nativeConduit.connect();
      sendResponse({ type: 'ok' });
      return false;
    }

    sendResponse({ type: 'error', message: `Unknown type: ${type}` });
    return false;
  }
);
