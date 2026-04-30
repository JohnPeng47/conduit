/**
 * Content Script Entry Point
 *
 * Mounts directly into the document DOM (no shadow DOM).
 * All styles use the `ca-` namespace prefix to avoid conflicts with claude.ai.
 */

import { SelectionBubble } from './selection-bubble';
import { AgentChatBox, type ChatBoxState } from './agent-chat-box';
import { type ChatSelection, type ChatSiteAdapter, getAdapter } from './adapters/adapter';
import './adapters/claude-ai'; // register the adapter
import xtermCss from '@xterm/xterm/css/xterm.css?inline';

const LOG = '[ClaudeAnnotation]';

let bubbleHost: HTMLDivElement | null = null;  // host for the selection bubble (fixed positioning)
let styleEl: HTMLStyleElement | null = null;
let selectionBubble: SelectionBubble | null = null;
let currentAdapter: ChatSiteAdapter | null = null;
const chatBoxes: Map<string, AgentChatBox> = new Map();

function init(): void {
  currentAdapter = getAdapter();
  if (!currentAdapter) {
    console.log(`${LOG} No adapter for this page, skipping`);
    return;
  }

  console.log(`${LOG} Initializing on ${window.location.pathname}`);

  // Inject styles
  styleEl = document.createElement('style');
  styleEl.id = 'ca-styles';
  styleEl.textContent = getStyles();
  document.head.appendChild(styleEl);

  // Host for the selection bubble — a small fixed-position container
  bubbleHost = document.createElement('div');
  bubbleHost.id = 'ca-bubble-host';
  document.body.appendChild(bubbleHost);

  selectionBubble = new SelectionBubble(bubbleHost, currentAdapter, onAskClaude);

  // Restore persisted chatboxes from previous page load.
  // Chatboxes are appended directly to document.body so absolute positioning
  // uses page-relative coordinates (pills scroll with the page).
  const chatId = currentAdapter.getChatId();
  if (chatId) {
    const persisted = AgentChatBox.loadPersistedBoxes(chatId);
    for (const box of persisted) {
      const state: ChatBoxState = {
        id: box.boxId,
        chatId: box.chatId,
        chatSelection: {
          text: box.selectionText,
          range: document.createRange(), // dummy; anchor re-found via messageIndex
          message: { role: box.messageRole, content: '', index: box.messageIndex },
        },
        offset: { x: box.offsetX ?? 8, y: box.offsetY ?? 0 },
        highlightYInMessage: box.highlightYInMessage ?? 0,
        expanded: false, // always restore collapsed
        // Default to seeded for legacy persisted boxes — they've already had
        // their conversation, don't re-paste on resume.
        seeded: box.seeded ?? true,
      };
      const chatBox = new AgentChatBox(document.body, currentAdapter!, state);
      chatBoxes.set(box.boxId, chatBox);
      console.log(`${LOG} Restored chat box: ${box.boxId}`);
    }
  }

  console.log(`${LOG} Ready`);
}

function onAskClaude(chatSelection: ChatSelection): void {
  if (!currentAdapter) return;

  const chatId = currentAdapter.getChatId();
  if (!chatId) {
    console.warn(`${LOG} No chat ID found`);
    return;
  }

  const boxId = `annotation-${Date.now()}`;

  // Capture y-offset of the highlighted text within its message element.
  // Used as the pill's vertical anchor so the pill sits next to the actual
  // selection, not the top of the (potentially long) message container.
  const highlightYInMessage = computeHighlightY(chatSelection);

  const state: ChatBoxState = {
    id: boxId,
    chatId,
    chatSelection,
    // Pill defaults to 8px right of the highlight, same y
    offset: AgentChatBox.defaultOffset(),
    highlightYInMessage,
    expanded: true,
    seeded: false,
  };

  const chatBox = new AgentChatBox(document.body, currentAdapter, state);
  chatBoxes.set(boxId, chatBox);

  console.log(`${LOG} Created chat box: ${boxId}`);
}

/**
 * Compute the y-offset of the selection's bounding box top relative to its
 * containing message element's top, in CSS pixels. Used to anchor the pill
 * to the highlighted text rather than the (often much taller) message.
 */
function computeHighlightY(chatSelection: ChatSelection): number {
  try {
    const range = chatSelection.range;
    if (!range || range.collapsed) return 0;
    const rangeRect = range.getBoundingClientRect();
    // Find the enclosing message element
    const startNode = range.startContainer;
    const startEl = startNode.nodeType === Node.TEXT_NODE
      ? startNode.parentElement
      : startNode as Element;
    const msgEl = startEl?.closest(
      '[data-testid="user-message"], .font-claude-response, [data-testid^="chat-message-"]',
    );
    if (!msgEl) return 0;
    const msgRect = msgEl.getBoundingClientRect();
    return rangeRect.top - msgRect.top;
  } catch {
    return 0;
  }
}

function getStyles(): string {
  return `
    /* xterm.js base styles */
    ${xtermCss}

    /* Bubble host (fixed positioning) */
    #ca-bubble-host {
      position: fixed;
      top: 0;
      left: 0;
      z-index: 2147483647;
      pointer-events: none;
    }
    #ca-bubble-host > * {
      pointer-events: auto;
    }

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

    /* ChatBox Wrapper (positioning is set by the JS based on state) */
    .ca-chatbox-wrapper {
      z-index: 2147483646;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px;
      color: #e0e0e0;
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
      flex-shrink: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      line-clamp: 2;
    }
    .ca-chatbox-expanded .ca-chatbox-terminal {
      flex: 1;
      overflow: hidden;
      background: #0f1629;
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
    .ca-chatbox-collapsed .ca-chatbox-terminal {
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

    /* Highlight for selected text associated with a chatbox */
    mark.ca-highlight {
      background: rgba(99, 102, 241, 0.15);
      outline: 2px solid rgba(99, 102, 241, 0.5);
      border-radius: 2px;
    }
    .ca-highlight-msg {
      outline: 2px solid rgba(99, 102, 241, 0.5);
      border-radius: 4px;
    }

    /* xterm.js inside our container */
    .ca-chatbox-terminal .xterm {
      height: 100%;
    }
    .ca-chatbox-terminal .xterm-viewport {
      overflow-y: auto;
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
    chatBoxes.forEach((box) => box.destroy());
    chatBoxes.clear();
    if (selectionBubble) {
      selectionBubble.destroy();
      selectionBubble = null;
    }
    if (bubbleHost) {
      bubbleHost.remove();
      bubbleHost = null;
    }
    if (styleEl) {
      styleEl.remove();
      styleEl = null;
    }
    currentAdapter = null;
    init();
  }
}).observe(document.body, { childList: true, subtree: true });
