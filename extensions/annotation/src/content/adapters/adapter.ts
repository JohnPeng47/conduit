/**
 * Chat site adapter interface.
 *
 * Abstracts DOM scraping so the annotation extension can work across
 * different AI chat sites. Each adapter knows how to find messages
 * and extract roles/text from a specific site's DOM.
 */

export interface ChatMessage {
  role: 'human' | 'assistant';
  content: string;
  index: number;
}

export interface ChatSelection {
  /** Live DOM range for highlighting (not persisted) */
  range: Range;
  /** The selected text */
  text: string;
  /** The message this selection is inside */
  message: ChatMessage;
}

export interface ChatSiteAdapter {
  /** Does this adapter handle the current URL? */
  matches(url: string): boolean;
  /** Walk up from a DOM element to find which message it's in. Returns null if not in a message. */
  findMessage(el: Element): ChatMessage | null;
  /** Get all messages up to and including the given one (re-scraped from DOM). */
  getMessagesUpTo(message: ChatMessage): ChatMessage[];
  /** Extract the chat ID from the current URL. */
  getChatId(): string | null;
}

/**
 * Build a ChatSelection from the browser's Selection API + adapter.
 * Returns null if the selection is not inside a chat message.
 */
export function buildChatSelection(adapter: ChatSiteAdapter): ChatSelection | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !selection.toString().trim()) return null;

  const anchorNode = selection.anchorNode;
  if (!anchorNode) return null;

  const el = anchorNode.nodeType === Node.TEXT_NODE
    ? anchorNode.parentElement
    : anchorNode as Element;
  if (!el) return null;

  const message = adapter.findMessage(el);
  if (!message) return null;

  return {
    range: selection.getRangeAt(0).cloneRange(),
    text: selection.toString().trim(),
    message,
  };
}

/** Format messages as a readable context string for the agent. */
export function formatContext(messages: ChatMessage[]): string {
  return messages
    .map((m) => `${m.role === 'human' ? 'Human' : 'Assistant'}:\n${m.content}`)
    .join('\n\n---\n\n');
}

// ── Adapter registry ────────────────────────────────────────────────────────

const adapters: ChatSiteAdapter[] = [];

export function registerAdapter(adapter: ChatSiteAdapter): void {
  adapters.push(adapter);
}

/** Find the adapter that matches the current URL, or null. */
export function getAdapter(): ChatSiteAdapter | null {
  const url = window.location.href;
  return adapters.find((a) => a.matches(url)) ?? null;
}
