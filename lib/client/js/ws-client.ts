/**
 * Bridge WebSocket Client (for agents/external clients)
 *
 * Connects to the bridge relay's WebSocket server.
 * Used by CLI agents, Python scripts, and other non-extension clients.
 *
 * For browser extension clients, use lib/extension/js/ws-client.ts instead.
 */

import {
  DEFAULT_WS_PORT,
  type OutboundAgentMessage,
  type InboundAgentMessage,
  type ToolResultMessage,
} from './types';

export interface AgentClientConfig {
  name: string;
  port?: number;
  host?: string;
  autoReconnect?: boolean;
  maxReconnectAttempts?: number;
}

export type MessageHandler = (msg: InboundAgentMessage) => void;

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15_000;
const BACKOFF_FACTOR = 1.5;

export class BridgeAgentClient {
  private ws: WebSocket | null = null;
  private config: Required<AgentClientConfig>;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private handlers: Map<string, Set<MessageHandler>> = new Map();
  private pendingRequests: Map<string, (msg: InboundAgentMessage) => void> = new Map();

  constructor(config: AgentClientConfig) {
    this.config = {
      name: config.name,
      port: config.port ?? DEFAULT_WS_PORT,
      host: config.host ?? 'localhost',
      autoReconnect: config.autoReconnect ?? true,
      maxReconnectAttempts: config.maxReconnectAttempts ?? 30,
    };
  }

  get url(): string {
    return `ws://${this.config.host}:${this.config.port}`;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  connect(): void {
    if (this.ws) return;
    this.closed = false;
    this.openSocket();
  }

  close(): void {
    this.closed = true;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    if (this.ws) {
      try { this.ws.close(1000); } catch { /* ignore */ }
      this.ws = null;
    }
  }

  send(msg: OutboundAgentMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      console.warn('[AgentClient] Cannot send - not connected');
      return;
    }
    this.ws.send(JSON.stringify(msg));
  }

  /**
   * Send a message and wait for a response matched by tool_use_id or request type.
   */
  request(msg: OutboundAgentMessage, timeoutMs = 30000): Promise<InboundAgentMessage> {
    return new Promise((resolve, reject) => {
      const id = (msg as Record<string, unknown>)['tool_use_id'] as string
        ?? crypto.randomUUID();

      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error('Request timed out'));
      }, timeoutMs);

      this.pendingRequests.set(id, (response) => {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        resolve(response);
      });

      this.send(msg);
    });
  }

  onMessage(type: string, handler: MessageHandler): () => void {
    if (!this.handlers.has(type)) {
      this.handlers.set(type, new Set());
    }
    this.handlers.get(type)!.add(handler);
    return () => this.handlers.get(type)?.delete(handler);
  }

  // -- Private --

  private openSocket(): void {
    try {
      const ws = new WebSocket(this.url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        this.reconnectAttempts = 0;
        this.send({ type: 'agent_connected', name: this.config.name });
      });

      ws.addEventListener('message', (event) => {
        this.handleMessage(event.data as string);
      });

      ws.addEventListener('close', () => {
        this.ws = null;
        if (!this.closed && this.config.autoReconnect) {
          this.scheduleReconnect();
        }
      });

      ws.addEventListener('error', () => { /* close will fire */ });
    } catch {
      this.scheduleReconnect();
    }
  }

  private handleMessage(data: string): void {
    let msg: InboundAgentMessage;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }

    // Check for pending request match
    const toolUseId = (msg as ToolResultMessage).tool_use_id;
    if (toolUseId && this.pendingRequests.has(toolUseId)) {
      this.pendingRequests.get(toolUseId)!(msg);
      return;
    }

    // Handle ping
    if (msg.type === 'ping') {
      this.send({ type: 'pong' } as unknown as OutboundAgentMessage);
      return;
    }

    // Dispatch to handlers
    const handlers = this.handlers.get(msg.type);
    if (handlers) {
      for (const handler of handlers) {
        handler(msg);
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    this.reconnectAttempts++;
    if (this.reconnectAttempts > this.config.maxReconnectAttempts) return;

    const delay = Math.min(
      BASE_DELAY_MS * Math.pow(BACKOFF_FACTOR, this.reconnectAttempts - 1),
      MAX_DELAY_MS,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
