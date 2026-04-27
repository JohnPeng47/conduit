/**
 * Annotation Extension Service Worker
 *
 * Connects directly to ws://localhost:8084 via the shared bridge client.
 * Handles queries from the content script and relays them to the agent pool.
 */

import { ConduitExtensionClient } from '../../../../lib/extension/js/ws-client';

const LOG = '[AnnotationSW]';

const client = new ConduitExtensionClient({
  name: 'annotation',
  capabilities: ['query_response', 'pool_warmed', 'chat_history', 'storage_root_set'],
});

// Connect on load
client.connect();

// Load storage config and send to host
chrome.storage.sync.get(['storagePath'], (result) => {
  if (result.storagePath) {
    // Will be sent once connected
    const interval = setInterval(() => {
      if (client.isConnected) {
        client.send({ type: 'set_storage_root', path: result.storagePath });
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
      client.request({ type: 'warm_pool' })
        .then((resp) => sendResponse(resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'query': {
      const { query, context, chatId } = message;
      client.request({ type: 'query', query, context, chat_id: chatId })
        .then((resp) => sendResponse(resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'get_chat_history': {
      const { chatId } = message;
      client.request({ type: 'get_chat_history', chat_id: chatId })
        .then((resp) => sendResponse(resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'set_storage_root': {
      const { path } = message;
      client.request({ type: 'set_storage_root', path })
        .then((resp) => sendResponse(resp))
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
      sendResponse({
        connected: client.isConnected,
        port: 8084,
      });
      return false;
    }

    default:
      return false;
  }
});

// Warm pool when a claude.ai chat tab is detected
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (
    changeInfo.status === 'complete' &&
    tab.url?.match(/^https:\/\/claude\.ai\/chat\//)
  ) {
    console.log(`${LOG} Claude chat detected, warming agent pool`);
    if (client.isConnected) {
      client.send({ type: 'warm_pool' });
    }
  }
});

console.log(`${LOG} Service worker started`);
