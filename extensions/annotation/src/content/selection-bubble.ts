/**
 * Selection Bubble - shows "Ask Claude" when user selects text.
 *
 * Attaches to the document DOM and positions itself near the selection.
 * Uses the ChatSiteAdapter to validate that the selection is inside a chat message.
 */

import { type ChatSelection, type ChatSiteAdapter, buildChatSelection } from './adapters/adapter';

export type BubbleClickHandler = (chatSelection: ChatSelection) => void;

export class SelectionBubble {
  private bubble: HTMLDivElement;
  private root: HTMLElement;
  private adapter: ChatSiteAdapter;
  private onAskClaude: BubbleClickHandler;
  private currentChatSelection: ChatSelection | null = null;
  private visible = false;

  constructor(root: HTMLElement, adapter: ChatSiteAdapter, onAskClaude: BubbleClickHandler) {
    this.root = root;
    this.adapter = adapter;
    this.onAskClaude = onAskClaude;
    this.bubble = this.createBubble();
    this.root.appendChild(this.bubble);
    this.attachListeners();
  }

  destroy(): void {
    document.removeEventListener('selectionchange', this.handleSelectionChange);
    document.removeEventListener('mousedown', this.handleMouseDown);
    this.bubble.remove();
  }

  private createBubble(): HTMLDivElement {
    const bubble = document.createElement('div');
    bubble.className = 'ca-selection-bubble';
    bubble.innerHTML = `
      <button class="ca-bubble-btn">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
        </svg>
        Ask Claude
      </button>
    `;
    bubble.style.display = 'none';

    const btn = bubble.querySelector('.ca-bubble-btn') as HTMLButtonElement;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.currentChatSelection) {
        this.onAskClaude(this.currentChatSelection);
      }
      this.hide();
    });

    return bubble;
  }

  private attachListeners(): void {
    this.handleSelectionChange = this.handleSelectionChange.bind(this);
    this.handleMouseDown = this.handleMouseDown.bind(this);

    document.addEventListener('selectionchange', this.handleSelectionChange);
    document.addEventListener('mousedown', this.handleMouseDown);
  }

  private handleSelectionChange(): void {
    setTimeout(() => this.checkSelection(), 200);
  }

  private handleMouseDown(e: MouseEvent): void {
    // Use composedPath() to see through shadow DOM boundaries
    if (!e.composedPath().includes(this.bubble)) {
      this.hide();
    }
  }

  private checkSelection(): void {
    const chatSelection = buildChatSelection(this.adapter);
    if (!chatSelection) return;

    this.currentChatSelection = chatSelection;
    this.show(chatSelection.range);
  }

  private show(range: Range): void {
    const rect = range.getBoundingClientRect();

    const bubbleWidth = 130;
    const left = rect.left + (rect.width / 2) - (bubbleWidth / 2);
    const top = rect.top - 40;

    this.bubble.style.display = 'block';
    this.bubble.style.position = 'fixed';
    this.bubble.style.left = `${Math.max(8, left)}px`;
    this.bubble.style.top = `${Math.max(8, top)}px`;
    this.bubble.style.zIndex = '2147483647';
    this.visible = true;
  }

  private hide(): void {
    this.bubble.style.display = 'none';
    this.visible = false;
    this.currentChatSelection = null;
  }
}
