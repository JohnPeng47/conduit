/**
 * Conduit Agent Client (TypeScript/JS)
 *
 * For non-extension clients: CLI tools, agents, scripts.
 * All messages are wrapped in ConduitEnvelope with extension routing.
 */

import { type ConduitEnvelope, DEFAULT_WS_PORT, CONDUIT_PORT_LIST } from '../../protocol/types';
import type { ToolCallParams } from './types';

export interface AgentClientConfig {
  name: string;
  port?: number;
  host?: string;
  autoReconnect?: boolean;
  maxReconnectAttempts?: number;
}

export type MessageHandler = (envelope: ConduitEnvelope) => void;

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15_000;
const BACKOFF_FACTOR = 1.5;

export class ConduitAgentClient {
  private ws: WebSocket | null = null;
  private config: Required<AgentClientConfig>;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private handlers: Map<string, Set<MessageHandler>> = new Map();
  private pendingRequests: Map<string, (envelope: ConduitEnvelope) => void> = new Map();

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
    if (this.ws) {
      try { this.ws.close(1000); } catch { /* */ }
      this.ws = null;
    }
  }

  /** Send an envelope to the relay. */
  send(envelope: ConduitEnvelope): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(envelope));
  }

  /** Build and send an envelope. */
  emit(extension: string, method: string, params?: Record<string, unknown>): string {
    const id = crypto.randomUUID();
    this.send({ extension, id, ts: Date.now(), method, params });
    return id;
  }

  /** Send a request and await the response envelope matched by id. */
  request(extension: string, method: string, params?: Record<string, unknown>, timeoutMs = 30000): Promise<ConduitEnvelope> {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request timed out: ${method}`));
      }, timeoutMs);

      this.pendingRequests.set(id, (resp) => {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        resolve(resp);
      });

      this.send({ extension, id, ts: Date.now(), method, params });
    });
  }

  /** Convenience: call a tool on an extension. */
  async toolCall(extension: string, tool: string, args: Record<string, unknown> = {}, tabId?: number): Promise<ConduitEnvelope> {
    const params: ToolCallParams = { tool, args, tool_use_id: crypto.randomUUID(), tab_id: tabId };
    return this.request(extension, 'tool_call', params as unknown as Record<string, unknown>);
  }

  /** Convenience: list tools on an extension. */
  async listTools(extension: string): Promise<ConduitEnvelope> {
    return this.request(extension, 'list_tools', undefined, 5000);
  }

  /** Register a handler for a specific method. */
  onMethod(method: string, handler: MessageHandler): () => void {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method)!.add(handler);
    return () => this.handlers.get(method)?.delete(handler);
  }

  private openSocket(): void {
    try {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.addEventListener('open', () => {
        this.reconnectAttempts = 0;
        this.send({
          extension: '_agent',
          id: crypto.randomUUID(),
          ts: Date.now(),
          method: 'agent_connected',
          params: { name: this.config.name },
        });
      });
      ws.addEventListener('message', (e) => this.handleMessage(e.data as string));
      ws.addEventListener('close', () => {
        this.ws = null;
        if (!this.closed && this.config.autoReconnect) this.scheduleReconnect();
      });
      ws.addEventListener('error', () => {});
    } catch {
      this.scheduleReconnect();
    }
  }

  private handleMessage(data: string): void {
    let envelope: ConduitEnvelope;
    try { envelope = JSON.parse(data); } catch { return; }

    if (envelope.method === 'ping') {
      this.send({ extension: '_agent', id: envelope.id, ts: Date.now(), method: 'pong' });
      return;
    }

    if (envelope.id && this.pendingRequests.has(envelope.id)) {
      this.pendingRequests.get(envelope.id)!(envelope);
      return;
    }

    const handlers = this.handlers.get(envelope.method);
    if (handlers) for (const h of handlers) h(envelope);
  }

  private scheduleReconnect(): void {
    if (this.closed || ++this.reconnectAttempts > this.config.maxReconnectAttempts) return;
    const delay = Math.min(BASE_DELAY_MS * Math.pow(BACKOFF_FACTOR, this.reconnectAttempts - 1), MAX_DELAY_MS);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }
}
