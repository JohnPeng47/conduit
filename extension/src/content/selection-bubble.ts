/**
 * Selection Bubble - shows "Ask Claude" when user selects text.
 *
 * Attaches to the shadow DOM root and positions itself near the selection.
 */

export type BubbleClickHandler = (selectedText: string, selection: Selection) => void;

export class SelectionBubble {
  private bubble: HTMLDivElement;
  private shadowRoot: ShadowRoot;
  private onAskClaude: BubbleClickHandler;
  private currentSelection: Selection | null = null;
  private visible = false;

  constructor(shadowRoot: ShadowRoot, onAskClaude: BubbleClickHandler) {
    this.shadowRoot = shadowRoot;
    this.onAskClaude = onAskClaude;
    this.bubble = this.createBubble();
    this.shadowRoot.appendChild(this.bubble);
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
      if (this.currentSelection) {
        const text = this.currentSelection.toString().trim();
        if (text) {
          this.onAskClaude(text, this.currentSelection);
        }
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
    // Debounce - wait for selection to stabilize
    setTimeout(() => this.checkSelection(), 200);
  }

  private handleMouseDown(e: MouseEvent): void {
    // Hide bubble if clicking outside it
    const path = e.composedPath();
    if (!path.includes(this.bubble)) {
      this.hide();
    }
  }

  private checkSelection(): void {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || !selection.toString().trim()) {
      // Don't hide immediately - user might be adjusting selection
      return;
    }

    // Only show on claude.ai chat pages
    if (!window.location.pathname.match(/\/chat\/[a-f0-9-]+/)) {
      return;
    }

    // Check that selection is within the chat content area
    const anchorNode = selection.anchorNode;
    if (!anchorNode) return;

    const chatArea = document.querySelector('main, [class*="conversation"], [class*="thread"]');
    if (!chatArea) return;

    const anchorElement = anchorNode.nodeType === Node.TEXT_NODE
      ? anchorNode.parentElement
      : anchorNode as Element;

    if (!anchorElement || !chatArea.contains(anchorElement)) return;

    this.currentSelection = selection;
    this.show(selection);
  }

  private show(selection: Selection): void {
    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();

    // Position above the selection, centered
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
  }
}
