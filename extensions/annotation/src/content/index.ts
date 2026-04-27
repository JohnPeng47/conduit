/**
 * Content Script Entry Point
 *
 * Mounts into a shadow DOM to isolate styles, initializes the selection
 * bubble and manages AgentChatBox instances.
 */

import { SelectionBubble } from './selection-bubble';
import { AgentChatBox, type ChatBoxState } from './agent-chat-box';
import { getChatId } from './chat-scraper';
import { conduitClient } from '../lib/conduit-client';

const LOG = '[ClaudeAnnotation]';

// Shadow DOM host for style isolation
let shadowHost: HTMLDivElement | null = null;
let shadowRoot: ShadowRoot | null = null;
let selectionBubble: SelectionBubble | null = null;
const chatBoxes: Map<string, AgentChatBox> = new Map();

function init(): void {
  // Only run on claude.ai/chat/<id> pages
  if (!window.location.pathname.match(/\/chat\/[a-f0-9-]+/)) {
    console.log(`${LOG} Not a chat page, skipping`);
    return;
  }

  console.log(`${LOG} Initializing on ${window.location.pathname}`);

  // Create shadow DOM host
  shadowHost = document.createElement('div');
  shadowHost.id = 'claude-annotation-root';
  shadowHost.style.cssText = 'position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483646; pointer-events: none;';
  document.body.appendChild(shadowHost);

  shadowRoot = shadowHost.attachShadow({ mode: 'open' });

  // Inject styles into shadow DOM
  const styleSheet = document.createElement('style');
  styleSheet.textContent = getStyles();
  shadowRoot.appendChild(styleSheet);

  // Create a container inside shadow DOM that can receive pointer events
  const container = document.createElement('div');
  container.style.cssText = 'position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; pointer-events: none; z-index: 2147483646;';
  container.id = 'ca-container';
  shadowRoot.appendChild(container);

  // Children of the container get pointer events
  const observer = new MutationObserver(() => {
    container.querySelectorAll(':scope > *').forEach((el) => {
      (el as HTMLElement).style.pointerEvents = 'auto';
    });
  });
  observer.observe(container, { childList: true });

  // Initialize selection bubble
  selectionBubble = new SelectionBubble(shadowRoot, onAskClaude);

  // Warm the agent pool
  conduitClient.warmPool().catch(() => {
    console.warn(`${LOG} Failed to warm agent pool (conduit may not be configured)`);
  });

  console.log(`${LOG} Ready`);
}

function onAskClaude(selectedText: string, selection: Selection): void {
  const chatId = getChatId();
  if (!chatId) {
    console.warn(`${LOG} No chat ID found`);
    return;
  }

  const boxId = `annotation-${Date.now()}`;

  // Check for saved position
  const savedPos = AgentChatBox.loadPosition(chatId, boxId);
  const defaultPos = { x: window.innerWidth - 280, y: 100 };

  const state: ChatBoxState = {
    id: boxId,
    chatId,
    selectedText,
    selection,
    position: savedPos || defaultPos,
    expanded: savedPos?.expanded ?? true,
  };

  if (!shadowRoot) return;

  const chatBox = new AgentChatBox(shadowRoot, state);
  chatBoxes.set(boxId, chatBox);

  console.log(`${LOG} Created chat box: ${boxId}`);
}

/**
 * Inline styles for shadow DOM - these are the same as styles.css
 * but injected directly since CSS files can't be loaded in shadow DOM
 * via content_scripts.
 */
function getStyles(): string {
  return `
    /* Selection Bubble */
    .ca-selection-bubble {
      position: fixed;
      z-index: 2147483647;
      pointer-events: auto;
    }

    .ca-bubble-btn {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border: none;
      border-radius: 8px;
      background: #6366f1;
      color: white;
      font-size: 13px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      cursor: pointer;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
      transition: background 0.15s, transform 0.1s;
      white-space: nowrap;
    }

    .ca-bubble-btn:hover {
      background: #4f46e5;
      transform: translateY(-1px);
    }

    .ca-bubble-btn:active {
      transform: translateY(0);
    }

    /* ChatBox Wrapper */
    .ca-chatbox-wrapper {
      position: fixed;
      z-index: 2147483646;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px;
      color: #e0e0e0;
      pointer-events: auto;
    }

    /* ChatBox - Expanded (Sidebar) */
    .ca-chatbox.ca-chatbox-expanded {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
      background: #1a1a2e;
      border-left: 1px solid #2a2a4a;
      box-shadow: -4px 0 20px rgba(0, 0, 0, 0.4);
    }

    .ca-chatbox-expanded .ca-chatbox-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 10px 14px;
      background: #16213e;
      border-bottom: 1px solid #2a2a4a;
      cursor: default;
      flex-shrink: 0;
    }

    .ca-chatbox-expanded .ca-chatbox-preview {
      padding: 8px 14px;
      background: #0f1629;
      border-bottom: 1px solid #2a2a4a;
      font-size: 12px;
      color: #888;
      max-height: 60px;
      overflow-y: auto;
      flex-shrink: 0;
    }

    .ca-chatbox-expanded .ca-chatbox-history {
      flex: 1;
      overflow-y: auto;
      padding: 10px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .ca-chatbox-expanded .ca-chatbox-input-container {
      display: flex;
      gap: 8px;
      padding: 10px 14px;
      border-top: 1px solid #2a2a4a;
      background: #16213e;
      flex-shrink: 0;
    }

    /* ChatBox - Collapsed (Pill) */
    .ca-chatbox.ca-chatbox-collapsed {
      background: #1a1a2e;
      border: 1px solid #3a3a6a;
      border-radius: 10px;
      box-shadow: 0 2px 12px rgba(0, 0, 0, 0.4);
      max-width: 260px;
      overflow: hidden;
    }

    .ca-chatbox-collapsed .ca-chatbox-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 6px 10px;
      background: #16213e;
      cursor: grab;
      border-radius: 10px 10px 0 0;
    }

    .ca-chatbox-collapsed .ca-chatbox-preview {
      padding: 4px 10px 6px;
      font-size: 11px;
      color: #666;
      max-height: 40px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .ca-chatbox-collapsed .ca-chatbox-history,
    .ca-chatbox-collapsed .ca-chatbox-input-container {
      display: none;
    }

    /* Header elements */
    .ca-chatbox-title {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 600;
      color: #fff;
    }

    .ca-chatbox-label {
      white-space: nowrap;
    }

    .ca-chatbox-status {
      font-size: 11px;
      font-weight: normal;
      color: #888;
    }

    .ca-chatbox-controls {
      display: flex;
      gap: 4px;
    }

    .ca-chatbox-btn {
      width: 22px;
      height: 22px;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: #888;
      cursor: pointer;
      font-size: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s, color 0.15s;
    }

    .ca-chatbox-btn:hover {
      background: #2a2a4a;
      color: #e0e0e0;
    }

    /* Chat messages */
    .ca-chat-message {
      max-width: 90%;
    }

    .ca-chat-user {
      align-self: flex-end;
    }

    .ca-chat-agent {
      align-self: flex-start;
    }

    .ca-chat-label {
      font-size: 11px;
      font-weight: 600;
      margin-bottom: 2px;
      text-transform: uppercase;
      letter-spacing: 0.3px;
    }

    .ca-chat-user .ca-chat-label {
      color: #6366f1;
      text-align: right;
    }

    .ca-chat-agent .ca-chat-label {
      color: #22c55e;
    }

    .ca-chat-body {
      padding: 8px 12px;
      border-radius: 10px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .ca-chat-user .ca-chat-body {
      background: #312e81;
      border-bottom-right-radius: 2px;
    }

    .ca-chat-agent .ca-chat-body {
      background: #16213e;
      border: 1px solid #2a2a4a;
      border-bottom-left-radius: 2px;
    }

    /* Input */
    .ca-chatbox-input {
      flex: 1;
      padding: 8px 10px;
      border: 1px solid #2a2a4a;
      border-radius: 6px;
      background: #0f1629;
      color: #e0e0e0;
      font-family: inherit;
      font-size: 13px;
      resize: none;
      outline: none;
      transition: border-color 0.15s;
    }

    .ca-chatbox-input:focus {
      border-color: #6366f1;
    }

    .ca-chatbox-input::placeholder {
      color: #555;
    }

    .ca-chatbox-send {
      padding: 8px 16px;
      border: none;
      border-radius: 6px;
      background: #6366f1;
      color: white;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.15s;
      white-space: nowrap;
      align-self: flex-end;
    }

    .ca-chatbox-send:hover {
      background: #4f46e5;
    }

    .ca-chatbox-send:disabled {
      background: #3a3a6a;
      cursor: not-allowed;
    }

    /* Scrollbar */
    .ca-chatbox-history::-webkit-scrollbar {
      width: 6px;
    }

    .ca-chatbox-history::-webkit-scrollbar-track {
      background: transparent;
    }

    .ca-chatbox-history::-webkit-scrollbar-thumb {
      background: #2a2a4a;
      border-radius: 3px;
    }

    .ca-chatbox-history::-webkit-scrollbar-thumb:hover {
      background: #3a3a6a;
    }
  `;
}

// Initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

// Re-initialize on URL changes (SPA navigation)
let lastUrl = location.href;
new MutationObserver(() => {
  if (location.href !== lastUrl) {
    lastUrl = location.href;
    // Clean up existing instances
    chatBoxes.forEach((box) => box.destroy());
    chatBoxes.clear();
    if (selectionBubble) {
      selectionBubble.destroy();
      selectionBubble = null;
    }
    if (shadowHost) {
      shadowHost.remove();
      shadowHost = null;
      shadowRoot = null;
    }
    // Re-init if still on a chat page
    init();
  }
}).observe(document.body, { childList: true, subtree: true });
