/**
 * Bridge Client - content script side communication with the service worker.
 *
 * Provides a clean async API for the content script to interact with
 * the bridge extension and native host via the service worker.
 */

export interface QueryResponse {
  response: string;
  agentId: string;
  chatId: string;
}

export interface BridgeStatusResponse {
  bridge: {
    connected: boolean;
    confirmed: boolean;
    wsPort: number | null;
    hostUpSince: number | null;
    reconnectAttempts: number;
    lastError: string | null;
  };
  clients: Array<{
    extensionId: string;
    name: string;
    connectedAt: number;
    lastMessageAt: number;
    lastMessage: string;
    messageCount: number;
  }>;
}

export interface ChatHistoryEntry {
  timestamp: number;
  query: string;
  context_length: number;
  response: string;
}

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
      resolve(response);
    });
  });
}

export const bridgeClient = {
  async warmPool(): Promise<void> {
    await sendToSW({ type: 'warm_pool' });
  },

  async query(query: string, context: string, chatId: string): Promise<QueryResponse> {
    const resp = await sendToSW({ type: 'query', query, context, chatId });
    return {
      response: (resp.response as string) || '',
      agentId: (resp.agent_id as string) || '',
      chatId: (resp.chat_id as string) || chatId,
    };
  },

  async getStatus(): Promise<BridgeStatusResponse> {
    const resp = await sendToSW({ type: 'get_bridge_status' });
    return resp as unknown as BridgeStatusResponse;
  },

  async getChatHistory(chatId: string): Promise<ChatHistoryEntry[]> {
    const resp = await sendToSW({ type: 'get_chat_history', chatId });
    return (resp.entries as ChatHistoryEntry[]) || [];
  },

  async setStorageRoot(path: string): Promise<void> {
    await sendToSW({ type: 'set_storage_root', path });
  },
};
