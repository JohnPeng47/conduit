/**
 * WebRig Browser Extension — Headless Service Worker Entry Point
 *
 * Connects directly to ws://localhost:8084 for agent communication
 * via the shared conduit extension client library.
 */

// -- Log Capture (must be first -- patches console before anything logs) --
import './logCapture';

console.log('[ServiceWorker] WebRig extension (headless) loaded');

// -- Tools (register all tool definitions) --
import '../tools/index';

// -- User-Agent rule for API requests --
import { setupUserAgentRule } from './userAgentRule';

// -- WebSocket Bridge (connects directly to conduit.py WS server) --
import {
  webSocketBridge,
  initWebSocketBridge,
  closeWebSocketBridge,
  reinitWebSocketBridge,
} from './webSocketBridge';

// -- Tab Manager --
import { tabManager } from './tabManager';

// -- Scheduled Tasks + Alarms --
import { setupAlarmListener, registerAllAlarms } from './alarms';

// -- Deep Links --
import { setupDeepLinks } from './deepLinks';

// -- Message Router --
import { setupMessageRouter } from './messageRouter';

// -- Common init (called on install, startup, and keepalive wake) --

function initAll(): void {
  setupMessageRouter();
  setupAlarmListener();

  setupDeepLinks(async () => {
    closeWebSocketBridge();
    initWebSocketBridge();
  });

  tabManager.initialize();

  // Connect/reconnect to conduit if not already connected
  if (!webSocketBridge.isConnected) {
    initWebSocketBridge();
  }
}

// -- Lifecycle: Install --

chrome.runtime.onInstalled.addListener(async (details) => {
  console.log('[ServiceWorker] Installed:', details.reason);
  await setupUserAgentRule();
  initAll();
  await registerAllAlarms();

  // Set up keepalive alarm (fires every 25s to prevent SW suspension)
  chrome.alarms.create('conduit-keepalive', { periodInMinutes: 25 / 60 });
});

// -- Lifecycle: Startup --

chrome.runtime.onStartup.addListener(async () => {
  console.log('[ServiceWorker] Startup');
  await setupUserAgentRule();
  initAll();
  await registerAllAlarms();

  chrome.alarms.create('conduit-keepalive', { periodInMinutes: 25 / 60 });
});

// -- Keepalive alarm: reconnect WS if service worker was suspended --

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'conduit-keepalive') {
    if (!webSocketBridge.isConnected) {
      console.log('[ServiceWorker] Keepalive: reconnecting to conduit');
      initWebSocketBridge();
    }
  }
});

// -- Action click (headless: just log) --

chrome.action.onClicked.addListener(async (tab) => {
  console.log('[ServiceWorker] Action clicked on tab:', tab.id);
});

// -- Keyboard shortcut --

chrome.commands.onCommand.addListener((command) => {
  if (command === 'toggle-side-panel') {
    console.log('[ServiceWorker] Keyboard shortcut triggered');
  }
});

// -- Update available --

chrome.runtime.onUpdateAvailable.addListener((details) => {
  console.log('[ServiceWorker] Update available:', details.version);
  chrome.storage.local.set({ updateAvailable: details.version });
});

// -- Tab removal listener --

chrome.tabs.onRemoved.addListener((tabId) => {
  void tabManager.handleTabClosed(tabId);
});

// -- Ensure imports are retained --
void webSocketBridge;
void tabManager;

export {};
