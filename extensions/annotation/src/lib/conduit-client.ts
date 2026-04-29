/**
 * Bridge Client — content script side communication with the service worker.
 *
 * Content scripts cannot open WebSocket connections directly,
 * so this module sends messages to the extension's service worker
 * which forwards them to the WS relay.
 *
 * Terminal output is pushed from the SW via chrome.runtime.onMessage
 * and dispatched to registered listeners.
 */

export interface ChatHistoryEntry {
  timestamp: number;
  query: string;
  context_length: number;
  response: string;
}

type TerminalOutputListener = (data: string) => void;
type TerminalExitListener = (exitCode: number) => void;

const terminalOutputListeners = new Map<string, Set<TerminalOutputListener>>();
const terminalExitListeners = new Map<string, Set<TerminalExitListener>>();

// Listen for pushed messages from service worker (terminal_output, terminal_exit)
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'terminal_output') {
    const chatId = message.chatId as string;
    const data = message.data as string; // base64
    const listeners = terminalOutputListeners.get(chatId);
    if (listeners) {
      for (const cb of listeners) cb(data);
    }
  } else if (message.type === 'terminal_exit') {
    const chatId = message.chatId as string;
    const exitCode = (message.exitCode as number) ?? 0;
    const listeners = terminalExitListeners.get(chatId);
    if (listeners) {
      for (const cb of listeners) cb(exitCode);
    }
  }
});

function sendToSW(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (response?.type === 'error') {
        reject(new Error(response.message as string));
        return;
      }
      resolve(response ?? {});
    });
  });
}

export const conduitClient = {
  async warmPool(): Promise<void> {
    await sendToSW({ type: 'warm_pool' });
  },

  async terminalCreate(chatId: string, cols: number, rows: number): Promise<void> {
    await sendToSW({ type: 'terminal_create', chatId, cols, rows });
  },

  terminalInput(chatId: string, data: string): void {
    // Fire-and-forget — no response expected
    chrome.runtime.sendMessage({ type: 'terminal_input', chatId, data });
  },

  terminalResize(chatId: string, cols: number, rows: number): void {
    chrome.runtime.sendMessage({ type: 'terminal_resize', chatId, cols, rows });
  },

  async terminalDestroy(chatId: string): Promise<void> {
    await sendToSW({ type: 'terminal_destroy', chatId });
  },

  onTerminalOutput(chatId: string, callback: TerminalOutputListener): () => void {
    if (!terminalOutputListeners.has(chatId)) {
      terminalOutputListeners.set(chatId, new Set());
    }
    terminalOutputListeners.get(chatId)!.add(callback);
    return () => terminalOutputListeners.get(chatId)?.delete(callback);
  },

  onTerminalExit(chatId: string, callback: TerminalExitListener): () => void {
    if (!terminalExitListeners.has(chatId)) {
      terminalExitListeners.set(chatId, new Set());
    }
    terminalExitListeners.get(chatId)!.add(callback);
    return () => terminalExitListeners.get(chatId)?.delete(callback);
  },

  async getChatHistory(chatId: string): Promise<ChatHistoryEntry[]> {
    const resp = await sendToSW({ type: 'get_chat_history', chatId });
    return (resp.entries as ChatHistoryEntry[]) || [];
  },

  async setStorageRoot(path: string): Promise<void> {
    await sendToSW({ type: 'set_storage_root', path });
  },
};
