/**
 * Chat Scraper - extracts conversation history from the claude.ai DOM.
 *
 * Parses the rendered chat messages and returns structured text
 * up to a given selection point.
 */

export interface ChatMessage {
  role: 'human' | 'assistant';
  content: string;
  index: number;
}

/**
 * Extract all chat messages from the current page DOM.
 */
export function scrapeAllMessages(): ChatMessage[] {
  const messages: ChatMessage[] = [];

  // claude.ai renders messages in a conversation container.
  // Each turn is typically a div with data-testid or role-specific classes.
  // We'll use multiple selectors to be resilient to DOM changes.

  const messageElements = document.querySelectorAll(
    '[data-testid^="chat-message-"], .font-claude-message, .font-user-message'
  );

  if (messageElements.length > 0) {
    messageElements.forEach((el, i) => {
      const role = detectRole(el);
      const content = extractTextContent(el);
      if (content.trim()) {
        messages.push({ role, content: content.trim(), index: i });
      }
    });
    return messages;
  }

  // Fallback: look for the conversation thread container
  const threadContainer = document.querySelector(
    '[class*="thread"], [class*="conversation"], main'
  );
  if (!threadContainer) return messages;

  // Look for alternating human/assistant message blocks
  const blocks = threadContainer.querySelectorAll('[class*="message"], [class*="Message"]');
  blocks.forEach((block, i) => {
    const role = detectRole(block);
    const content = extractTextContent(block);
    if (content.trim()) {
      messages.push({ role, content: content.trim(), index: i });
    }
  });

  return messages;
}

/**
 * Get messages up to (and including) the element containing the selection.
 */
export function scrapeMessagesUpToSelection(selection: Selection): ChatMessage[] {
  const allMessages = scrapeAllMessages();
  if (allMessages.length === 0) return [];

  const anchorNode = selection.anchorNode;
  if (!anchorNode) return allMessages;

  // Find which message element contains the selection
  const selectedElement = anchorNode.nodeType === Node.TEXT_NODE
    ? anchorNode.parentElement
    : anchorNode as Element;

  if (!selectedElement) return allMessages;

  // Walk up to find the message container
  const messageContainer = findMessageContainer(selectedElement);
  if (!messageContainer) return allMessages;

  // Find the index of this message in the DOM order
  const allMessageElements = document.querySelectorAll(
    '[data-testid^="chat-message-"], .font-claude-message, .font-user-message, [class*="message"]'
  );

  let cutoffIndex = allMessages.length;
  allMessageElements.forEach((el, i) => {
    if (el === messageContainer || el.contains(messageContainer) || messageContainer.contains(el)) {
      // Include this message and all before it
      cutoffIndex = Math.min(cutoffIndex, i + 1);
    }
  });

  // Map DOM index to our message array
  return allMessages.filter((m) => m.index < cutoffIndex);
}

/**
 * Format messages as a readable string for the agent context.
 */
export function formatMessages(messages: ChatMessage[]): string {
  return messages
    .map((m) => {
      const label = m.role === 'human' ? 'Human' : 'Assistant';
      return `${label}:\n${m.content}`;
    })
    .join('\n\n---\n\n');
}

// -- Helpers --

function detectRole(element: Element): 'human' | 'assistant' {
  const text = element.className + ' ' + (element.getAttribute('data-testid') || '');
  const lower = text.toLowerCase();

  if (lower.includes('human') || lower.includes('user')) return 'human';
  if (lower.includes('assistant') || lower.includes('claude')) return 'assistant';

  // Check for avatar or role indicator inside
  const avatar = element.querySelector('[class*="avatar"], [class*="Avatar"]');
  if (avatar) {
    const avatarText = (avatar.textContent || '').toLowerCase();
    if (avatarText.includes('you') || avatarText.includes('human')) return 'human';
    return 'assistant';
  }

  // Default based on position (odd = human in typical chat UIs)
  return 'human';
}

function extractTextContent(element: Element): string {
  // Prefer innerText as it respects visibility and layout
  return (element as HTMLElement).innerText || element.textContent || '';
}

function findMessageContainer(element: Element): Element | null {
  let el: Element | null = element;
  while (el) {
    const testId = el.getAttribute('data-testid');
    if (testId?.startsWith('chat-message-')) return el;

    const className = el.className || '';
    if (
      className.includes('message') ||
      className.includes('Message') ||
      className.includes('font-claude-message') ||
      className.includes('font-user-message')
    ) {
      return el;
    }

    el = el.parentElement;
  }
  return null;
}

/**
 * Get the chat ID from the current URL.
 */
export function getChatId(): string | null {
  const match = window.location.pathname.match(/\/chat\/([a-f0-9-]+)/);
  return match ? match[1] : null;
}
