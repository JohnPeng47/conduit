/**
 * Annotation Extension Service Worker
 *
 * Relays messages between the content script and the bridge extension.
 * Also handles tab detection for agent pool warming.
 */

const LOG = '[AnnotationSW]';

// Bridge extension ID - configurable via options
let bridgeExtensionId: string | null = null;

// Load config on startup
chrome.storage.sync.get(['bridgeExtensionId', 'storagePath', 'poolSize'], (result) => {
  bridgeExtensionId = result.bridgeExtensionId || null;
  console.log(`${LOG} Config loaded. Bridge ID: ${bridgeExtensionId || '(not set)'}`);

  if (bridgeExtensionId) {
    registerWithBridge();
  }
});

// Listen for config changes
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.bridgeExtensionId) {
    bridgeExtensionId = changes.bridgeExtensionId.newValue || null;
    console.log(`${LOG} Bridge ID updated: ${bridgeExtensionId}`);
    if (bridgeExtensionId) {
      registerWithBridge();
    }
  }
});

function registerWithBridge(): void {
  if (!bridgeExtensionId) return;
  chrome.runtime.sendMessage(
    bridgeExtensionId,
    { type: 'register', name: 'claude-annotation' },
    (response) => {
      if (chrome.runtime.lastError) {
        console.warn(`${LOG} Failed to register with bridge:`, chrome.runtime.lastError.message);
        return;
      }
      console.log(`${LOG} Registered with bridge:`, response);
    }
  );
}

function sendToBridge(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (!bridgeExtensionId) {
      reject(new Error('Bridge extension ID not configured'));
      return;
    }
    chrome.runtime.sendMessage(
      bridgeExtensionId,
      { type: 'relay', payload },
      (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response as Record<string, unknown>);
      }
    );
  });
}

function sendToBridgeFireAndForget(payload: Record<string, unknown>): void {
  if (!bridgeExtensionId) return;
  chrome.runtime.sendMessage(
    bridgeExtensionId,
    { type: 'relay_fire_and_forget', payload },
    () => {
      if (chrome.runtime.lastError) {
        console.warn(`${LOG} Fire-and-forget failed:`, chrome.runtime.lastError.message);
      }
    }
  );
}

// Handle messages from content script
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const type = message.type as string;

  switch (type) {
    case 'warm_pool': {
      sendToBridge({ type: 'warm_pool' })
        .then((resp) => sendResponse(resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'query': {
      const { query, context, chatId } = message;
      sendToBridge({ type: 'query', query, context, chat_id: chatId })
        .then((resp) => sendResponse(resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'get_bridge_status': {
      if (!bridgeExtensionId) {
        sendResponse({ type: 'error', message: 'Bridge not configured' });
        return false;
      }
      chrome.runtime.sendMessage(
        bridgeExtensionId,
        { type: 'get_bridge_status' },
        (response) => {
          if (chrome.runtime.lastError) {
            sendResponse({ type: 'error', message: chrome.runtime.lastError.message });
            return;
          }
          sendResponse(response);
        }
      );
      return true;
    }

    case 'get_chat_history': {
      const { chatId } = message;
      sendToBridge({ type: 'get_chat_history', chat_id: chatId })
        .then((resp) => sendResponse(resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'set_storage_root': {
      const { path } = message;
      sendToBridge({ type: 'set_storage_root', path })
        .then((resp) => sendResponse(resp))
        .catch((err) => sendResponse({ type: 'error', message: err.message }));
      return true;
    }

    case 'get_config': {
      chrome.storage.sync.get(['bridgeExtensionId', 'storagePath', 'poolSize'], (result) => {
        sendResponse(result);
      });
      return true;
    }

    default:
      return false;
  }
});

// Monitor tabs for claude.ai - warm the pool when detected
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (
    changeInfo.status === 'complete' &&
    tab.url?.match(/^https:\/\/claude\.ai\/chat\//)
  ) {
    console.log(`${LOG} Claude chat detected, warming agent pool`);
    sendToBridgeFireAndForget({ type: 'warm_pool' });
  }
});

console.log(`${LOG} Service worker started`);
