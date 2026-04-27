/**
 * Client Registry - tracks connected extension clients that use this bridge.
 *
 * Client extensions connect via chrome.runtime.sendMessage (external)
 * and this registry tracks their state for the status popup.
 */

export interface ConnectedClient {
  extensionId: string;
  name: string;
  connectedAt: number;
  lastMessageAt: number;
  lastMessage: string;
  messageCount: number;
}

export interface RelayedMessage {
  timestamp: number;
  from: string;
  direction: 'client->host' | 'host->client';
  type: string;
  preview: string;
}

const MAX_MESSAGE_LOG = 50;

class ClientRegistry {
  private clients: Map<string, ConnectedClient> = new Map();
  private messageLog: RelayedMessage[] = [];

  registerClient(extensionId: string, name: string): void {
    const existing = this.clients.get(extensionId);
    if (existing) {
      existing.name = name;
      return;
    }
    this.clients.set(extensionId, {
      extensionId,
      name,
      connectedAt: Date.now(),
      lastMessageAt: Date.now(),
      lastMessage: 'connected',
      messageCount: 0,
    });
  }

  recordMessage(
    extensionId: string,
    direction: 'client->host' | 'host->client',
    msg: Record<string, unknown>,
  ): void {
    const client = this.clients.get(extensionId);
    if (client) {
      client.lastMessageAt = Date.now();
      client.lastMessage = (msg['type'] as string) || 'unknown';
      client.messageCount++;
    }

    const preview = JSON.stringify(msg).slice(0, 120);
    this.messageLog.push({
      timestamp: Date.now(),
      from: client?.name || extensionId,
      direction,
      type: (msg['type'] as string) || 'unknown',
      preview,
    });

    if (this.messageLog.length > MAX_MESSAGE_LOG) {
      this.messageLog.shift();
    }
  }

  removeClient(extensionId: string): void {
    this.clients.delete(extensionId);
  }

  getClients(): ConnectedClient[] {
    return Array.from(this.clients.values());
  }

  getMessageLog(): RelayedMessage[] {
    return [...this.messageLog];
  }

  getSnapshot(): { clients: ConnectedClient[]; messages: RelayedMessage[] } {
    return {
      clients: this.getClients(),
      messages: this.getMessageLog(),
    };
  }
}

export const clientRegistry = new ClientRegistry();
