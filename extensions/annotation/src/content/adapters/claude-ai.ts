/**
 * claude.ai adapter.
 *
 * DOM structure (as of 2026-04):
 *   User messages:   [data-testid="user-message"] with class containing "font-user-message"
 *   Claude responses: .font-claude-response
 *   No <main> element — conversation is in nested divs.
 */

import { type ChatMessage, type ChatSiteAdapter, registerAdapter } from './adapter';

const USER_SELECTOR = '[data-testid="user-message"]';
const CLAUDE_SELECTOR = '.font-claude-response';
const ALL_SELECTOR = `${USER_SELECTOR}, ${CLAUDE_SELECTOR}`;

function scrapeAll(): ChatMessage[] {
  const elements = document.querySelectorAll(ALL_SELECTOR);
  const messages: ChatMessage[] = [];
  elements.forEach((el, i) => {
    const role = el.matches(USER_SELECTOR) ? 'human' as const : 'assistant' as const;
    const content = (el as HTMLElement).innerText || el.textContent || '';
    if (content.trim()) {
      messages.push({ role, content: content.trim(), index: i });
    }
  });
  return messages;
}

const claudeAiAdapter: ChatSiteAdapter = {
  matches(url: string): boolean {
    return /^https:\/\/claude\.ai\/chat\/[a-f0-9-]+/.test(url);
  },

  findMessage(el: Element): ChatMessage | null {
    let current: Element | null = el;
    while (current) {
      if (current.matches(ALL_SELECTOR)) {
        const all = Array.from(document.querySelectorAll(ALL_SELECTOR));
        const index = all.indexOf(current);
        if (index === -1) return null;

        const role = current.matches(USER_SELECTOR) ? 'human' as const : 'assistant' as const;
        const content = (current as HTMLElement).innerText || current.textContent || '';
        return { role, content: content.trim(), index };
      }
      current = current.parentElement;
    }
    return null;
  },

  getMessagesUpTo(message: ChatMessage): ChatMessage[] {
    const all = scrapeAll();
    return all.filter((m) => m.index <= message.index);
  },

  getChatId(): string | null {
    const match = window.location.pathname.match(/\/chat\/([a-f0-9-]+)/);
    return match ? match[1] : null;
  },
};

registerAdapter(claudeAiAdapter);
