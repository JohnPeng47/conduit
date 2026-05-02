/**
 * Annotation Extension Service Worker
 *
 * Connects to conduit relay via ConduitExtensionClient.
 * Forwards terminal messages between content script and conduit.
 * Relays pushed terminal_output/exit events to content script tabs.
 */

import { ConduitExtensionClient } from '../../../../lib/clients/extension/js/ws-client';

const LOG = '[AnnotationSW]';

const client = new ConduitExtensionClient({
  name: 'annotation',
  forwardLogs: true,
});

client.connect();

// Keepalive: MV3 suspends service workers after ~30s idle, killing the WS.
// A periodic alarm wakes the SW and reconnects if needed.
chrome.alarms.create('conduit-keepalive', { periodInMinutes: 25 / 60 });

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'conduit-keepalive') {
    if (!client.isConnected) {
      console.log(`${LOG} Keepalive: reconnecting to conduit`);
      client.connect();
    }
  }
});

// Load storage config and send to conduit
chrome.storage.sync.get(['storagePath'], (result) => {
  if (result.storagePath) {
    const interval = setInterval(() => {
      if (client.isConnected) {
        client.emit('set_storage_root', { path: result.storagePath });
        clearInterval(interval);
      }
    }, 1000);
  }
});

// -- Relay pushed terminal output/exit from conduit → content script tabs --

client.onMethod('terminal_output', (envelope) => {
  const params = (envelope.params ?? {}) as { chat_id?: string; data?: string };
  broadcastToTabs({
    type: 'terminal_output',
    chatId: params.chat_id ?? '',
    data: params.data ?? '',
  });
});

client.onMethod('terminal_exit', (envelope) => {
  const params = (envelope.params ?? {}) as { chat_id?: string; exit_code?: number };
  broadcastToTabs({
    type: 'terminal_exit',
    chatId: params.chat_id ?? '',
    exitCode: params.exit_code ?? 0,
  });
});

function broadcastToTabs(message: Record<string, unknown>): void {
  chrome.tabs.query({ url: 'https://claude.ai/*' }, (tabs) => {
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, message).catch(() => { /* tab may not have content script */ });
      }
    }
  });
}

// -- Handle messages from content script --

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const type = message.type as string;

  switch (type) {
    case 'warm_pool': {
      client.request('warm_pool')
        .then((resp) => sendResponse(resp.result ?? resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'terminal_create': {
      const { chatId, cols, rows } = message;
      client.request('terminal_create', { chat_id: chatId, cols, rows })
        .then((resp) => sendResponse(resp.result ?? resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'terminal_input': {
      const { chatId, data } = message;
      client.emit('terminal_input', { chat_id: chatId, data });
      // fire-and-forget — don't hold sendResponse
      return false;
    }

    case 'terminal_resize': {
      const { chatId, cols, rows } = message;
      client.emit('terminal_resize', { chat_id: chatId, cols, rows });
      return false;
    }

    case 'terminal_destroy': {
      const { chatId } = message;
      client.request('terminal_destroy', { chat_id: chatId })
        .then((resp) => sendResponse(resp.result ?? resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'get_chat_history': {
      const { chatId } = message;
      client.request('get_chat_history', { chat_id: chatId })
        .then((resp) => sendResponse(resp.result ?? resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'set_storage_root': {
      const { path } = message;
      client.request('set_storage_root', { path })
        .then((resp) => sendResponse(resp.result ?? resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'get_config': {
      chrome.storage.sync.get(['storagePath'], (result) => {
        sendResponse(result);
      });
      return true;
    }

    case 'get_conduit_status': {
      sendResponse({ connected: client.isConnected });
      return false;
    }

    default:
      return false;
  }
});

console.log(`${LOG} Service worker started`);
