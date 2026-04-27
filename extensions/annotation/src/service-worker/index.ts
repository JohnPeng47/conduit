/**
 * Annotation Extension Service Worker
 *
 * Connects to conduit relay via ConduitExtensionClient.
 * All messages use ConduitEnvelope format.
 */

import { ConduitExtensionClient } from '../../../../lib/extension/js/ws-client';

const LOG = '[AnnotationSW]';

const client = new ConduitExtensionClient({
  name: 'annotation',
});

client.connect();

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

// Handle messages from content script
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const type = message.type as string;

  switch (type) {
    case 'warm_pool': {
      client.request('warm_pool')
        .then((resp) => sendResponse(resp.result ?? resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'query': {
      const { query, context, chatId } = message;
      client.request('query', { query, context, chat_id: chatId })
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
      chrome.storage.sync.get(['storagePath', 'poolSize'], (result) => {
        sendResponse(result);
      });
      return true;
    }

    case 'get_conduit_status': {
      sendResponse({ connected: client.isConnected, port: 8084 });
      return false;
    }

    default:
      return false;
  }
});

// Warm pool when claude.ai chat tab detected
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url?.match(/^https:\/\/claude\.ai\/chat\//)) {
    console.log(`${LOG} Claude chat detected, warming agent pool`);
    if (client.isConnected) {
      client.emit('warm_pool');
    }
  }
});

console.log(`${LOG} Service worker started`);
