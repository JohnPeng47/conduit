/**
 * Bridge WebSocket Client (for browser extensions)
 *
 * Connects to the bridge relay's WebSocket server from a Chrome extension
 * service worker. Handles registration, reconnection, heartbeat, and
 * typed message dispatching.
 *
 * Usage:
 *   import { BridgeExtensionClient } from '../../lib/extension/js/ws-client';
 *
 *   const client = new BridgeExtensionClient({
 *     name: 'webrig',
 *     capabilities: ['tool_call', 'list_tools'],
 *     tools: toolRegistry.getAllSchemas(),
 *   });
 *
 *   client.onMessage('tool_call', async (msg) => {
 *     const result = await executeTool(msg);
 *     client.send({type: 'tool_result', ...result});
 *   });
 *
 *   client.connect();
 */

import {
  DEFAULT_WS_PORT,
  type ExtensionConnectedMessage,
  type InboundExtensionMessage,
  type OutboundExtensionMessage,
  type ToolSchema,
} from '../../client/js/types';

export { DEFAULT_WS_PORT } from '../../client/js/types';
export type { InboundExtensionMessage, OutboundExtensionMessage } from '../../client/js/types';

export interface ExtensionClientConfig {
  /** Unique extension name for routing */
  name: string;
  /** Message types this extension handles inbound */
  capabilities: string[];
  /** Tools this extension provides (for tool-providing extensions like webrig) */
  tools?: ToolSchema[];
  /** WebSocket port (default: 8084) */
  port?: number;
  /** Max reconnect attempts (default: 30) */
  maxReconnectAttempts?: number;
}

export type MessageHandler<T = Record<string, unknown>> = (msg: T) => void | Promise<void>;

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15_000;
const BACKOFF_FACTOR = 1.5;
const LOG = '[BridgeExtClient]';

export class BridgeExtensionClient {
  private ws: WebSocket | null = null;
  private config: Required<ExtensionClientConfig>;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private handlers: Map<string, Set<MessageHandler>> = new Map();
  private pendingRequests: Map<string, {
    resolve: (msg: Record<string, unknown>) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = new Map();

  constructor(config: ExtensionClientConfig) {
    this.config = {
      name: config.name,
      capabilities: config.capabilities,
      tools: config.tools ?? [],
      port: config.port ?? DEFAULT_WS_PORT,
      maxReconnectAttempts: config.maxReconnectAttempts ?? 30,
    };
  }

  get url(): string {
    return `ws://localhost:${this.config.port}`;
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
      try { this.ws.close(1000, 'Client closing'); } catch { /* ignore */ }
      this.ws = null;
    }
  }

  send(msg: OutboundExtensionMessage | Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      console.warn(`${LOG} Cannot send - not connected`);
      return;
    }
    try {
      this.ws.send(JSON.stringify(msg));
    } catch (err) {
      console.error(`${LOG} Send failed:`, err);
    }
  }

  /**
   * Send a message and await a response matched by request_id.
   */
  request(msg: Record<string, unknown>, timeoutMs = 30000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const requestId = (msg.request_id as string) || crypto.randomUUID();
      msg.request_id = requestId;

      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`Request timed out: ${msg.type}`));
      }, timeoutMs);

      this.pendingRequests.set(requestId, { resolve, timer });
      this.send(msg as OutboundExtensionMessage);
    });
  }

  /**
   * Register a handler for a specific inbound message type.
   */
  onMessage<T extends InboundExtensionMessage = InboundExtensionMessage>(
    type: T['type'],
    handler: MessageHandler<T>,
  ): () => void {
    if (!this.handlers.has(type)) {
      this.handlers.set(type, new Set());
    }
    this.handlers.get(type)!.add(handler as MessageHandler);
    return () => this.handlers.get(type)?.delete(handler as MessageHandler);
  }

  // -- Private --

  private openSocket(): void {
    try {
      const ws = new WebSocket(this.url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        console.log(`${LOG} Connected to ${this.url}`);
        this.reconnectAttempts = 0;
        this.sendRegistration();
      });

      ws.addEventListener('message', (event) => {
        this.handleRawMessage(event.data as string);
      });

      ws.addEventListener('close', (event) => {
        console.log(`${LOG} Disconnected (code=${event.code})`);
        this.ws = null;
        if (!this.closed) {
          this.scheduleReconnect();
        }
      });

      ws.addEventListener('error', () => { /* close fires next */ });
    } catch (err) {
      console.error(`${LOG} WebSocket creation failed:`, err);
      this.scheduleReconnect();
    }
  }

  private sendRegistration(): void {
    const msg: ExtensionConnectedMessage = {
      type: 'extension_connected',
      name: this.config.name,
      capabilities: this.config.capabilities,
      tools: this.config.tools.map((t) => t.name),
      tool_schemas: this.config.tools,
    };
    this.send(msg);
  }

  private handleRawMessage(data: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }

    const type = msg.type as string;

    // Ping/pong heartbeat
    if (type === 'ping') {
      this.send({ type: 'pong' });
      return;
    }

    // Auto-respond to list_tools
    if (type === 'list_tools' && this.config.tools.length > 0) {
      this.send({
        type: 'tool_list',
        tools: this.config.tools.map((t) => t.name),
        tool_schemas: this.config.tools,
      });
      return;
    }

    // Check for pending request match
    const requestId = msg.request_id as string | undefined;
    if (requestId && this.pendingRequests.has(requestId)) {
      const pending = this.pendingRequests.get(requestId)!;
      clearTimeout(pending.timer);
      this.pendingRequests.delete(requestId);
      pending.resolve(msg);
      return;
    }

    // Dispatch to registered handlers
    const handlers = this.handlers.get(type);
    if (handlers) {
      for (const handler of handlers) {
        try {
          const result = handler(msg as InboundExtensionMessage);
          if (result instanceof Promise) {
            result.catch((err) => console.error(`${LOG} Handler error:`, err));
          }
        } catch (err) {
          console.error(`${LOG} Handler error:`, err);
        }
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    this.reconnectAttempts++;

    if (this.reconnectAttempts > this.config.maxReconnectAttempts) {
      console.error(`${LOG} Max reconnect attempts exceeded`);
      return;
    }

    const delay = Math.min(
      BASE_DELAY_MS * Math.pow(BACKOFF_FACTOR, this.reconnectAttempts - 1),
      MAX_DELAY_MS,
    );

    if (this.reconnectAttempts <= 3 || this.reconnectAttempts % 5 === 0) {
      console.log(`${LOG} Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempts})`);
    }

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
