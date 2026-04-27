/**
 * AgentChatBox - the main annotation UI component.
 *
 * States:
 * - selected (expanded): Sidebar panel with scrollable chat history
 * - deselected (minimized): Small draggable pill with fixed position
 * - ondrag: Compact pill with highlighted text visible
 *
 * Chat history is displayed as a scrollable agent/user conversation.
 */

import { conduitClient, type ChatHistoryEntry } from '../lib/conduit-client';
import {
  scrapeMessagesUpToSelection,
  formatMessages,
  getChatId,
} from './chat-scraper';

export interface ChatBoxState {
  id: string;
  chatId: string;
  selectedText: string;
  selection: Selection;
  position: { x: number; y: number };
  expanded: boolean;
}

interface ConversationEntry {
  role: 'user' | 'agent';
  content: string;
  timestamp: number;
}

export class AgentChatBox {
  private root: HTMLDivElement;
  private shadowRoot: ShadowRoot;
  private state: ChatBoxState;
  private conversation: ConversationEntry[] = [];
  private highlightRange: Range | null = null;
  private isDragging = false;
  private dragOffset = { x: 0, y: 0 };
  private isQuerying = false;

  // DOM references
  private container!: HTMLDivElement;
  private chatHistory!: HTMLDivElement;
  private inputArea!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;
  private statusEl!: HTMLSpanElement;

  constructor(shadowHost: ShadowRoot, state: ChatBoxState) {
    this.shadowRoot = shadowHost;
    this.state = state;

    // Save the selection range for highlighting
    if (state.selection.rangeCount > 0) {
      this.highlightRange = state.selection.getRangeAt(0).cloneRange();
    }

    this.root = document.createElement('div');
    this.root.className = 'ca-chatbox-wrapper';
    this.root.dataset.chatboxId = state.id;

    this.buildUI();
    this.shadowRoot.appendChild(this.root);

    // Load previous chat history
    this.loadHistory();

    // Start expanded
    if (state.expanded) {
      this.expand();
    } else {
      this.collapse();
    }
  }

  destroy(): void {
    this.removeHighlight();
    this.root.remove();
  }

  getId(): string {
    return this.state.id;
  }

  // -- UI Construction --

  private buildUI(): void {
    this.container = document.createElement('div');
    this.container.className = 'ca-chatbox';

    // Header
    const header = document.createElement('div');
    header.className = 'ca-chatbox-header';
    header.innerHTML = `
      <div class="ca-chatbox-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
        </svg>
        <span class="ca-chatbox-label">Claude Agent</span>
        <span class="ca-chatbox-status"></span>
      </div>
      <div class="ca-chatbox-controls">
        <button class="ca-chatbox-btn ca-btn-minimize" title="Minimize">_</button>
        <button class="ca-chatbox-btn ca-btn-close" title="Close">x</button>
      </div>
    `;

    this.statusEl = header.querySelector('.ca-chatbox-status') as HTMLSpanElement;

    // Make header draggable
    header.addEventListener('mousedown', this.onDragStart.bind(this));

    // Minimize button
    header.querySelector('.ca-btn-minimize')!.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.state.expanded) {
        this.collapse();
      } else {
        this.expand();
      }
    });

    // Close button
    header.querySelector('.ca-btn-close')!.addEventListener('click', (e) => {
      e.stopPropagation();
      this.destroy();
    });

    // Selected text preview
    const preview = document.createElement('div');
    preview.className = 'ca-chatbox-preview';
    preview.textContent = this.state.selectedText.slice(0, 150) +
      (this.state.selectedText.length > 150 ? '...' : '');

    // Chat history area
    this.chatHistory = document.createElement('div');
    this.chatHistory.className = 'ca-chatbox-history';

    // Input area
    const inputContainer = document.createElement('div');
    inputContainer.className = 'ca-chatbox-input-container';

    this.inputArea = document.createElement('textarea');
    this.inputArea.className = 'ca-chatbox-input';
    this.inputArea.placeholder = 'Ask about this conversation...';
    this.inputArea.rows = 2;
    this.inputArea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.sendQuery();
      }
    });

    this.sendBtn = document.createElement('button');
    this.sendBtn.className = 'ca-chatbox-send';
    this.sendBtn.textContent = 'Send';
    this.sendBtn.addEventListener('click', () => this.sendQuery());

    inputContainer.appendChild(this.inputArea);
    inputContainer.appendChild(this.sendBtn);

    // Assemble
    this.container.appendChild(header);
    this.container.appendChild(preview);
    this.container.appendChild(this.chatHistory);
    this.container.appendChild(inputContainer);
    this.root.appendChild(this.container);
  }

  // -- State Management --

  expand(): void {
    this.state.expanded = true;
    this.container.classList.remove('ca-chatbox-collapsed');
    this.container.classList.add('ca-chatbox-expanded');

    // Position as sidebar on right
    this.root.style.position = 'fixed';
    this.root.style.right = '0';
    this.root.style.top = '0';
    this.root.style.left = 'auto';
    this.root.style.bottom = '0';
    this.root.style.width = '400px';
    this.root.style.height = '100vh';
    this.root.style.zIndex = '2147483646';

    this.addHighlight();
    this.scrollToBottom();
    this.inputArea.focus();
    this.savePosition();
  }

  collapse(): void {
    this.state.expanded = false;
    this.container.classList.remove('ca-chatbox-expanded');
    this.container.classList.add('ca-chatbox-collapsed');

    // Position as fixed pill
    this.root.style.position = 'fixed';
    this.root.style.right = 'auto';
    this.root.style.top = 'auto';
    this.root.style.bottom = 'auto';
    this.root.style.width = 'auto';
    this.root.style.height = 'auto';
    this.root.style.left = `${this.state.position.x}px`;
    this.root.style.top = `${this.state.position.y}px`;
    this.root.style.zIndex = '2147483646';

    this.removeHighlight();
    this.savePosition();
  }

  // -- Drag Handling --

  private onDragStart(e: MouseEvent): void {
    // Only drag from header, not from buttons
    if ((e.target as HTMLElement).closest('.ca-chatbox-controls')) return;
    if (this.state.expanded) return; // Don't drag when expanded as sidebar

    this.isDragging = true;
    const rect = this.root.getBoundingClientRect();
    this.dragOffset.x = e.clientX - rect.left;
    this.dragOffset.y = e.clientY - rect.top;

    this.addHighlight(); // Show highlight during drag

    const onMove = (ev: MouseEvent) => {
      if (!this.isDragging) return;
      const x = ev.clientX - this.dragOffset.x;
      const y = ev.clientY - this.dragOffset.y;
      this.root.style.left = `${x}px`;
      this.root.style.top = `${y}px`;
      this.state.position.x = x;
      this.state.position.y = y;
    };

    const onUp = () => {
      this.isDragging = false;
      if (!this.state.expanded) {
        this.removeHighlight();
      }
      this.savePosition();
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  // -- Highlight --

  private addHighlight(): void {
    if (!this.highlightRange) return;
    try {
      // Add a CSS class to highlight the selected text range
      const span = document.createElement('span');
      span.className = 'ca-highlight-overlay';
      span.style.cssText = 'background: rgba(99, 102, 241, 0.2); outline: 2px solid rgba(99, 102, 241, 0.5); border-radius: 2px;';

      // We can't wrap arbitrary ranges easily without breaking the DOM,
      // so we use the Selection API to re-select the range
      const selection = document.getSelection();
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(this.highlightRange);
      }
    } catch {
      // Range may have been invalidated by DOM changes
    }
  }

  private removeHighlight(): void {
    // Clear the selection highlight
    const selection = document.getSelection();
    if (selection) {
      selection.removeAllRanges();
    }
  }

  // -- Chat --

  private async sendQuery(): Promise<void> {
    const query = this.inputArea.value.trim();
    if (!query || this.isQuerying) return;

    const chatId = getChatId();
    if (!chatId) {
      this.addMessage('agent', 'Error: Could not determine chat ID from URL');
      return;
    }

    // Add user message to conversation
    this.addMessage('user', query);
    this.inputArea.value = '';
    this.isQuerying = true;
    this.sendBtn.disabled = true;
    this.setStatus('thinking...');

    try {
      // Scrape context from the page
      let context: string;
      if (this.highlightRange) {
        // Temporarily restore selection to scrape context
        const selection = document.getSelection();
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(this.highlightRange);
          const messages = scrapeMessagesUpToSelection(selection);
          context = formatMessages(messages);
          selection.removeAllRanges();
        } else {
          context = `Selected text: ${this.state.selectedText}`;
        }
      } else {
        context = `Selected text: ${this.state.selectedText}`;
      }

      // Include previous conversation for continuity
      if (this.conversation.length > 2) {
        const prevExchanges = this.conversation
          .slice(0, -1) // Exclude the query we just added
          .map((e) => `${e.role === 'user' ? 'User' : 'Agent'}: ${e.content}`)
          .join('\n');
        context += `\n\n--- Previous annotation discussion ---\n${prevExchanges}`;
      }

      const result = await conduitClient.query(query, context, chatId);
      this.addMessage('agent', result.response);
      this.setStatus('');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.addMessage('agent', `Error: ${msg}`);
      this.setStatus('error');
    } finally {
      this.isQuerying = false;
      this.sendBtn.disabled = false;
    }
  }

  private addMessage(role: 'user' | 'agent', content: string): void {
    this.conversation.push({ role, content, timestamp: Date.now() });

    const msgEl = document.createElement('div');
    msgEl.className = `ca-chat-message ca-chat-${role}`;

    const label = document.createElement('div');
    label.className = 'ca-chat-label';
    label.textContent = role === 'user' ? 'You' : 'Claude Agent';

    const body = document.createElement('div');
    body.className = 'ca-chat-body';
    body.textContent = content;

    msgEl.appendChild(label);
    msgEl.appendChild(body);
    this.chatHistory.appendChild(msgEl);
    this.scrollToBottom();
  }

  private setStatus(status: string): void {
    this.statusEl.textContent = status ? `(${status})` : '';
  }

  private scrollToBottom(): void {
    requestAnimationFrame(() => {
      this.chatHistory.scrollTop = this.chatHistory.scrollHeight;
    });
  }

  private async loadHistory(): Promise<void> {
    const chatId = getChatId();
    if (!chatId) return;

    try {
      const entries = await conduitClient.getChatHistory(chatId);
      for (const entry of entries) {
        this.addMessage('user', entry.query);
        this.addMessage('agent', entry.response);
      }
    } catch {
      // History may not exist yet, that's fine
    }
  }

  private savePosition(): void {
    const chatId = getChatId();
    if (!chatId) return;

    const key = `ca-position-${chatId}-${this.state.id}`;
    const data = {
      x: this.state.position.x,
      y: this.state.position.y,
      expanded: this.state.expanded,
    };
    try {
      localStorage.setItem(key, JSON.stringify(data));
    } catch {
      // localStorage may be full or unavailable
    }
  }

  static loadPosition(chatId: string, boxId: string): { x: number; y: number; expanded: boolean } | null {
    const key = `ca-position-${chatId}-${boxId}`;
    try {
      const data = localStorage.getItem(key);
      if (data) return JSON.parse(data);
    } catch {
      // ignore
    }
    return null;
  }
}
