/**
 * Bridge Agent Client (TypeScript/JS)
 *
 * For non-extension clients: CLI tools, agents, scripts.
 * Connects to the conduit relay and can:
 *   - Call tools on connected browser extensions
 *   - Send arbitrary messages (forwarded by host to target extension)
 *   - Receive responses
 *
 * The client does NOT need to know extension-specific message formats.
 * It just sends JSON and gets JSON back. The host routes based on
 * tool registration and connection identity.
 */

import { DEFAULT_WS_PORT, type ToolResultMessage } from './types';

export interface AgentClientConfig {
  /** Agent name for identification */
  name: string;
  /** WS port (default: 8084) */
  port?: number;
  host?: string;
  autoReconnect?: boolean;
  maxReconnectAttempts?: number;
}

export type MessageHandler = (msg: Record<string, unknown>) => void;

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15_000;
const BACKOFF_FACTOR = 1.5;

/**
 * WebSocket client for connecting to the conduit relay as an agent.
 *
 * Usage:
 *   const client = new ConduitAgentClient({ name: 'my-agent' });
 *   client.onMessage('tool_result', (msg) => console.log(msg));
 *   client.connect();
 *   client.send({ type: 'tool_call', tool: 'screenshot', args: {}, tool_use_id: '123' });
 */
export class ConduitAgentClient {
  private ws: WebSocket | null = null;
  private config: Required<AgentClientConfig>;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private handlers: Map<string, Set<MessageHandler>> = new Map();
  private pendingRequests: Map<string, (msg: Record<string, unknown>) => void> = new Map();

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

  /** Send any JSON message to the relay. */
  send(msg: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(msg));
  }

  /**
   * Send a message and await a response matched by tool_use_id or request_id.
   */
  request(msg: Record<string, unknown>, timeoutMs = 30000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = (msg.tool_use_id as string) ?? (msg.request_id as string) ?? crypto.randomUUID();
      if (!msg.tool_use_id && !msg.request_id) msg.request_id = id;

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

  /** Register a handler for a specific inbound message type. */
  onMessage(type: string, handler: MessageHandler): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(handler);
    return () => this.handlers.get(type)?.delete(handler);
  }

  private openSocket(): void {
    try {
      const ws = new WebSocket(this.url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        this.reconnectAttempts = 0;
        this.send({ type: 'agent_connected', name: this.config.name });
      });
      ws.addEventListener('message', (e) => this.handleMessage(e.data as string));
      ws.addEventListener('close', () => {
        this.ws = null;
        if (!this.closed && this.config.autoReconnect) this.scheduleReconnect();
      });
      ws.addEventListener('error', () => { });
    } catch {
      this.scheduleReconnect();
    }
  }

  private handleMessage(data: string): void {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(data); } catch { return; }

    // Pending request match
    const id = (msg.tool_use_id as string) ?? (msg.request_id as string);
    if (id && this.pendingRequests.has(id)) {
      this.pendingRequests.get(id)!(msg);
      return;
    }

    if (msg.type === 'ping') { this.send({ type: 'pong' }); return; }

    const handlers = this.handlers.get(msg.type as string);
    if (handlers) for (const h of handlers) h(msg);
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
