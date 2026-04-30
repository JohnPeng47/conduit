/**
 * AgentChatBox - the main annotation UI component.
 *
 * Renders an xterm.js terminal that streams a Claude Code PTY session
 * via conduit. Each chatbox gets its own session (chatId/boxId).
 *
 * States:
 * - expanded: Right-edge sidebar (position: fixed)
 * - collapsed: Draggable pill (position: absolute, page-relative)
 */

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { conduitClient } from '../lib/conduit-client';
import type { ChatSelection, ChatSiteAdapter } from './adapters/adapter';

export interface ChatBoxState {
  id: string;
  chatId: string;
  chatSelection: ChatSelection;
  /** Offset from the anchor (highlight bbox) top-right corner, in CSS pixels */
  offset: { x: number; y: number };
  /** Y-position of the highlight's top relative to the message's top, captured at creation time */
  highlightYInMessage: number;
  expanded: boolean;
  /** Whether the highlighted text has already been pasted into the PTY. Once true,
   *  reopens don't re-paste — the text is already in claude's chat history. */
  seeded: boolean;
}

export interface PersistedChatBox {
  boxId: string;
  chatId: string;
  selectionText: string;
  messageIndex: number;
  messageRole: 'human' | 'assistant';
  /** Offset from the highlight anchor — preserved across reloads */
  offsetX: number;
  offsetY: number;
  /** Highlight's top relative to message's top, in CSS pixels */
  highlightYInMessage: number;
  expanded: boolean;
  /** Whether the highlighted text was already pasted into the PTY on first open. */
  seeded: boolean;
}

export class AgentChatBox {
  private root: HTMLDivElement;
  private parentEl: HTMLElement;
  private adapter: ChatSiteAdapter;
  private state: ChatBoxState;
  private sessionId: string;     // unique per chatbox: `${chatId}/${boxId}`
  private isDragging = false;
  private dragOffset = { x: 0, y: 0 };
  private scrollListener: (() => void) | null = null;
  private scrollContainer: Element | null = null;

  // Terminal
  private terminal: Terminal | null = null;
  private fitAddon: FitAddon | null = null;
  private terminalContainer!: HTMLDivElement;
  private resizeObserver: ResizeObserver | null = null;
  private cleanupOutput: (() => void) | null = null;
  private cleanupExit: (() => void) | null = null;
  private sessionCreated = false;
  private sessionReady = false;

  // DOM references
  private container!: HTMLDivElement;
  private statusEl!: HTMLSpanElement;
  /** All <mark> elements wrapping the highlighted text (one per text node spanned). */
  private highlightMarks: HTMLElement[] = [];
  /** Set if we fell back to outlining the whole message (e.g., restored box, no live range). */
  private highlightFallbackEl: HTMLElement | null = null;

  constructor(parentEl: HTMLElement, adapter: ChatSiteAdapter, state: ChatBoxState) {
    this.parentEl = parentEl;
    this.adapter = adapter;
    this.state = state;
    this.sessionId = `${state.chatId}/${state.id}`;

    this.root = document.createElement('div');
    this.root.className = 'ca-chatbox-wrapper';
    this.root.dataset.chatboxId = state.id;

    this.buildUI();
    this.parentEl.appendChild(this.root);

    if (state.expanded) {
      this.expand();
    } else {
      this.collapse();
    }
  }

  destroy(): void {
    this.removeHighlight();
    this.detachScrollListener();
    this.cleanupOutput?.();
    this.cleanupExit?.();
    this.resizeObserver?.disconnect();
    this.terminal?.dispose();
    this.removePersistedState();
    this.root.remove();
    // Server PTY session persists — don't destroy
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

    header.addEventListener('mousedown', this.onDragStart.bind(this));
    header.querySelector('.ca-btn-minimize')!.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.state.expanded) this.collapse();
      else this.expand();
    });
    header.querySelector('.ca-btn-close')!.addEventListener('click', (e) => {
      e.stopPropagation();
      this.destroy();
    });

    // Selected text preview
    const preview = document.createElement('div');
    preview.className = 'ca-chatbox-preview';
    const text = this.state.chatSelection.text;
    preview.textContent = text.slice(0, 150) + (text.length > 150 ? '...' : '');

    // Terminal container
    this.terminalContainer = document.createElement('div');
    this.terminalContainer.className = 'ca-chatbox-terminal';

    this.container.appendChild(header);
    this.container.appendChild(preview);
    this.container.appendChild(this.terminalContainer);
    this.root.appendChild(this.container);
  }

  // -- Terminal --

  private initTerminal(): void {
    if (this.terminal) return;

    this.terminal = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'Cascadia Code', 'Fira Code', 'JetBrains Mono', Menlo, Monaco, monospace",
      theme: {
        background: '#0f1629',
        foreground: '#e0e0e0',
        cursor: '#6366f1',
        selectionBackground: '#312e81',
      },
      allowProposedApi: true,
    });

    this.fitAddon = new FitAddon();
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.open(this.terminalContainer);

    // Stop keyboard events from bubbling past our root into document/body
    // where claude.ai might handle them. Bubble phase only (capture phase
    // would prevent xterm itself from receiving events).
    const stopBubble = (e: Event) => e.stopPropagation();
    this.root.addEventListener('keydown', stopBubble, false);
    this.root.addEventListener('keyup', stopBubble, false);
    this.root.addEventListener('keypress', stopBubble, false);

    // User keystrokes → conduit (drop input until session emits first output)
    this.terminal.onData((data) => {
      if (!this.sessionReady) return;
      conduitClient.terminalInput(this.sessionId, data);
    });

    // Terminal output from conduit → xterm
    this.cleanupOutput = conduitClient.onTerminalOutput(this.sessionId, (base64Data) => {
      if (!this.sessionReady) {
        this.sessionReady = true;
        this.setStatus('');
        if (!this.state.seeded) this.seedHighlightedText();
      }
      const bytes = Uint8Array.from(atob(base64Data), (c) => c.charCodeAt(0));
      this.terminal?.write(bytes);
    });

    this.cleanupExit = conduitClient.onTerminalExit(this.sessionId, (exitCode) => {
      this.setStatus(`exited (${exitCode})`);
    });

    // Resize the PTY when the terminal container changes size
    this.resizeObserver = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        if (this.fitAddon && this.terminal && this.state.expanded) {
          this.fitAddon.fit();
          conduitClient.terminalResize(this.sessionId, this.terminal.cols, this.terminal.rows);
        }
      });
    });
    this.resizeObserver.observe(this.terminalContainer);

    this.createSession();
  }

  private async createSession(): Promise<void> {
    if (this.sessionCreated) return;
    this.sessionCreated = true;
    this.setStatus('connecting...');

    try {
      const cols = this.terminal?.cols ?? 120;
      const rows = this.terminal?.rows ?? 40;
      await conduitClient.terminalCreate(this.sessionId, cols, rows);
      this.setStatus('initializing...');
      // sessionReady flips true on first output
    } catch (err) {
      this.setStatus('error');
      console.error('[AgentChatBox] Failed to create session:', err);
    }
  }

  // -- State Management --

  expand(): void {
    this.state.expanded = true;
    this.container.classList.remove('ca-chatbox-collapsed');
    this.container.classList.add('ca-chatbox-expanded');

    // Sidebar: fixed to the right edge of the viewport
    this.root.style.position = 'fixed';
    this.root.style.right = '0';
    this.root.style.top = '0';
    this.root.style.left = 'auto';
    this.root.style.bottom = '0';
    this.root.style.width = '500px';
    this.root.style.height = '100vh';
    this.root.style.zIndex = '2147483646';

    this.detachScrollListener();
    this.addHighlight();
    this.saveState();

    // Lazy-init terminal on first expand
    requestAnimationFrame(() => {
      this.initTerminal();
      this.fitAddon?.fit();
      this.terminal?.focus();
    });
  }

  collapse(): void {
    this.state.expanded = false;
    this.container.classList.remove('ca-chatbox-expanded');
    this.container.classList.add('ca-chatbox-collapsed');

    // Pill: position:fixed in our DOM, but tracks the anchor message's
    // viewport position via a scroll listener. The offset (state.offset)
    // is preserved across reloads relative to the anchor.
    this.root.style.position = 'fixed';
    this.root.style.right = 'auto';
    this.root.style.bottom = 'auto';
    this.root.style.width = 'auto';
    this.root.style.height = 'auto';
    this.root.style.zIndex = '2147483646';

    this.updatePillPosition();
    this.attachScrollListener();
    this.removeHighlight();
    this.saveState();
  }

  private pillRetryAttempts = 0;

  /** Recompute pill viewport position from anchor message's bounding box + saved offset. */
  private updatePillPosition(): void {
    const anchor = this.findMessageElement();
    if (!anchor) {
      // Anchor not in DOM yet (page still loading) — retry a few times
      if (this.pillRetryAttempts < 20) {
        this.pillRetryAttempts++;
        setTimeout(() => this.updatePillPosition(), 200);
      } else {
        // Give up and place the pill at a reasonable visible spot
        this.root.style.left = `${window.innerWidth - 280}px`;
        this.root.style.top = `100px`;
      }
      return;
    }
    this.pillRetryAttempts = 0;
    const rect = anchor.getBoundingClientRect();
    // Anchor y = top of the highlighted text (offset within the message), not top of message
    const anchorTop = rect.top + this.state.highlightYInMessage;
    const x = rect.right + this.state.offset.x;
    const y = anchorTop + this.state.offset.y;
    this.root.style.left = `${x}px`;
    this.root.style.top = `${y}px`;
  }

  /** Listen to scroll events on the chat scroll container and the window. */
  private attachScrollListener(): void {
    this.detachScrollListener();
    this.scrollContainer = this.findScrollContainer();
    this.scrollListener = () => {
      if (!this.isDragging) this.updatePillPosition();
    };
    if (this.scrollContainer) {
      this.scrollContainer.addEventListener('scroll', this.scrollListener, { passive: true });
    }
    window.addEventListener('scroll', this.scrollListener, { passive: true });
    window.addEventListener('resize', this.scrollListener, { passive: true });
  }

  private detachScrollListener(): void {
    if (!this.scrollListener) return;
    if (this.scrollContainer) {
      this.scrollContainer.removeEventListener('scroll', this.scrollListener);
    }
    window.removeEventListener('scroll', this.scrollListener);
    window.removeEventListener('resize', this.scrollListener);
    this.scrollListener = null;
    this.scrollContainer = null;
  }

  /** Find the nearest scrollable ancestor of the anchor message. */
  private findScrollContainer(): Element | null {
    const anchor = this.findMessageElement();
    if (!anchor) return null;
    let el: Element | null = anchor.parentElement;
    while (el) {
      const s = getComputedStyle(el);
      if (s.overflow === 'auto' || s.overflow === 'scroll' ||
        s.overflowY === 'auto' || s.overflowY === 'scroll') {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  // -- Drag Handling --

  private onDragStart(e: MouseEvent): void {
    if ((e.target as HTMLElement).closest('.ca-chatbox-controls')) return;
    if (this.state.expanded) return;

    this.isDragging = true;
    const rootRect = this.root.getBoundingClientRect();
    // Cursor offset within the pill (in viewport coords)
    this.dragOffset.x = e.clientX - rootRect.left;
    this.dragOffset.y = e.clientY - rootRect.top;

    this.addHighlight();

    const onMove = (ev: MouseEvent) => {
      if (!this.isDragging) return;
      // New pill viewport position
      const left = ev.clientX - this.dragOffset.x;
      const top = ev.clientY - this.dragOffset.y;
      this.root.style.left = `${left}px`;
      this.root.style.top = `${top}px`;

      // Recompute offset relative to the highlight's CURRENT position
      // (highlight top = messageRect.top + highlightYInMessage)
      const anchor = this.findMessageElement();
      if (anchor) {
        const a = anchor.getBoundingClientRect();
        const anchorTop = a.top + this.state.highlightYInMessage;
        this.state.offset.x = left - a.right;
        this.state.offset.y = top - anchorTop;
      }
    };

    const onUp = () => {
      this.isDragging = false;
      if (!this.state.expanded) this.removeHighlight();
      this.saveState();
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  // -- Highlight --

  private addHighlight(): void {
    this.removeHighlight();
    const range = this.state.chatSelection.range;
    if (!range || range.collapsed) {
      // No live range — for restored boxes, fall back to message outline
      const el = this.findMessageElement();
      if (el) {
        el.classList.add('ca-highlight-msg');
        this.highlightFallbackEl = el as HTMLElement;
      }
      return;
    }
    try {
      this.highlightMarks = wrapRangeInMarks(range);
      if (this.highlightMarks.length === 0) {
        throw new Error('no text nodes wrapped');
      }
    } catch {
      // Couldn't wrap (no text nodes / DOM weirdness) — outline the message
      const el = this.findMessageElement();
      if (el) {
        el.classList.add('ca-highlight-msg');
        this.highlightFallbackEl = el as HTMLElement;
      }
    }
  }

  private removeHighlight(): void {
    // Unwrap any marks we created
    for (const mark of this.highlightMarks) {
      const parent = mark.parentNode;
      if (!parent) continue;
      while (mark.firstChild) {
        parent.insertBefore(mark.firstChild, mark);
      }
      parent.removeChild(mark);
      parent.normalize(); // merge adjacent text nodes back together
    }
    this.highlightMarks = [];

    // Remove the fallback outline class if we used it
    if (this.highlightFallbackEl) {
      this.highlightFallbackEl.classList.remove('ca-highlight-msg');
      this.highlightFallbackEl = null;
    }
  }

  /** Find the DOM element associated with the selected message (works for restored boxes too). */
  private findMessageElement(): Element | null {
    // Try via the live Range first
    try {
      const range = this.state.chatSelection.range;
      if (range && !range.collapsed) {
        const node = range.startContainer;
        const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node as Element;
        const msg = el?.closest(
          '[data-testid="user-message"], .font-claude-response, [data-testid^="chat-message-"]',
        );
        if (msg) return msg;
      }
    } catch { /* range invalid after restore */ }

    // Fall back to message index
    const all = document.querySelectorAll('[data-testid="user-message"], .font-claude-response');
    const idx = this.state.chatSelection.message.index;
    if (idx >= 0 && idx < all.length) return all[idx];
    return null;
  }

  /** Default offset for a new chatbox: pill sits 8px to the right of the anchor's right edge, same y. */
  static defaultOffset(): { x: number; y: number } {
    return { x: 8, y: 0 };
  }

  // -- Status --

  private setStatus(status: string): void {
    this.statusEl.textContent = status ? `(${status})` : '';
  }

  /** Paste the highlighted text into claude's input box on first open, so the
   *  user has the excerpt ready to ask about. Bracketed paste mode prevents
   *  claude from interpreting the text as keystrokes; the trailing \n inside
   *  the paste leaves the cursor on a fresh line for the user's question. */
  private seedHighlightedText(): void {
    if (this.state.seeded) return;
    this.state.seeded = true;
    this.saveState();
    const text = this.state.chatSelection.text;
    if (!text) return;
    // Wait for claude's TUI to finish rendering its input box (trust auto-confirm
    // takes ~100ms; banner + input render needs another beat).
    setTimeout(() => {
      const seq = `\x1b[200~${text}\n\x1b[201~`;
      conduitClient.terminalInput(this.sessionId, seq);
    }, 1000);
  }

  // -- Persistence --

  private saveState(): void {
    const key = `ca-box-${this.state.chatId}/${this.state.id}`;
    const data: PersistedChatBox = {
      boxId: this.state.id,
      chatId: this.state.chatId,
      selectionText: this.state.chatSelection.text,
      messageIndex: this.state.chatSelection.message.index,
      messageRole: this.state.chatSelection.message.role,
      offsetX: this.state.offset.x,
      offsetY: this.state.offset.y,
      highlightYInMessage: this.state.highlightYInMessage,
      expanded: this.state.expanded,
      seeded: this.state.seeded,
    };
    try {
      localStorage.setItem(key, JSON.stringify(data));
    } catch { /* */ }
  }

  private removePersistedState(): void {
    try {
      localStorage.removeItem(`ca-box-${this.state.chatId}/${this.state.id}`);
    } catch { /* */ }
  }

  static loadPersistedBoxes(chatId: string): PersistedChatBox[] {
    const prefix = `ca-box-${chatId}/`;
    const boxes: PersistedChatBox[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(prefix)) {
          const raw = localStorage.getItem(key);
          if (raw) boxes.push(JSON.parse(raw));
        }
      }
    } catch { /* */ }
    return boxes;
  }
}

/**
 * Wrap each text segment that intersects the range in its own <mark>
 * element with class `ca-highlight`. Handles ranges that span multiple
 * elements (e.g., a selection across several paragraphs).
 *
 * Returns the array of <mark> elements created. Caller owns cleanup
 * (unwrap + parent.normalize()).
 */
function wrapRangeInMarks(range: Range): HTMLElement[] {
  // Collect every text node that intersects the range.
  // We collect first, then mutate, because mutation invalidates the walker.
  const textNodes: Text[] = [];
  const walker = document.createTreeWalker(
    range.commonAncestorContainer,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode: (node) =>
        range.intersectsNode(node) && (node.nodeValue?.length ?? 0) > 0
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT,
    },
  );
  let n: Node | null;
  while ((n = walker.nextNode())) textNodes.push(n as Text);

  // Capture range bounds before mutating (splitText can move nodes).
  const startContainer = range.startContainer;
  const startOffset = range.startOffset;
  const endContainer = range.endContainer;
  const endOffset = range.endOffset;

  const marks: HTMLElement[] = [];
  for (const node of textNodes) {
    if (!node.parentNode) continue;
    const len = node.nodeValue?.length ?? 0;
    if (len === 0) continue;

    // Determine which slice of this text node lies inside the range.
    const start = node === startContainer ? startOffset : 0;
    const end = node === endContainer ? endOffset : len;
    if (start >= end) continue;

    // Split off the leading portion (outside the range).
    let middle: Text = node;
    if (start > 0) middle = middle.splitText(start);
    // Split off the trailing portion (outside the range).
    if (end - start < (middle.nodeValue?.length ?? 0)) {
      middle.splitText(end - start);
    }

    // Wrap the middle slice in a <mark>.
    const mark = document.createElement('mark');
    mark.className = 'ca-highlight';
    middle.parentNode!.insertBefore(mark, middle);
    mark.appendChild(middle);
    marks.push(mark);
  }
  return marks;
}
