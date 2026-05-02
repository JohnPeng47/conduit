/**
 * Conduit Extension Client (for Chrome extension service workers)
 *
 * All messages use ConduitEnvelope format. The client auto-wraps
 * outbound messages and auto-unwraps inbound envelopes.
 *
 * Usage:
 *   const client = new ConduitExtensionClient({
 *     name: 'my-extension',
 *   });
 *
 *   client.onMethod('tool_call', async (envelope) => {
 *     const result = await handleTool(envelope.params);
 *     client.respond(envelope, result);
 *   });
 *
 *   client.connect();
 */

import { type ConduitEnvelope, DEFAULT_WS_PORT, CONDUIT_PORT_LIST } from '../../protocol/types';
import { type CapturedLog, capturedLogs, activate as activateLogCapture, startForwarding, stopForwarding } from './log-capture';

export { DEFAULT_WS_PORT, CONDUIT_PORT_LIST } from '../../protocol/types';
export type { ConduitEnvelope } from '../../protocol/types';
export { capturedLogs, type CapturedLog } from './log-capture';

export interface ExtensionClientConfig {
  /** Extension name — used in envelope routing */
  name: string;
  /** Max reconnect attempts per full port scan (default: 30) */
  maxReconnectAttempts?: number;
  /** Patch console.* and forward SW logs to conduit (default: false) */
  forwardLogs?: boolean;
}

export type MethodHandler = (envelope: ConduitEnvelope) => void | Promise<void>;

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15_000;
const BACKOFF_FACTOR = 1.5;
const LOG = '[ConduitExtClient]';

export class ConduitExtensionClient {
  private ws: WebSocket | null = null;
  private config: { name: string; maxReconnectAttempts: number; forwardLogs: boolean };
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private connectedPort: number | null = null;
  private portIndex = 0;
  private handlers: Map<string, Set<MethodHandler>> = new Map();
  private pendingRequests: Map<string, {
    resolve: (envelope: ConduitEnvelope) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = new Map();

  constructor(config: ExtensionClientConfig) {
    this.config = {
      name: config.name,
      maxReconnectAttempts: config.maxReconnectAttempts ?? 30,
      forwardLogs: config.forwardLogs ?? false,
    };
    if (this.config.forwardLogs) {
      activateLogCapture();
    }
  }

  get name(): string {
    return this.config.name;
  }

  get url(): string {
    const port = this.connectedPort ?? CONDUIT_PORT_LIST[this.portIndex] ?? DEFAULT_WS_PORT;
    return `ws://localhost:${port}`;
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
    stopForwarding();
    if (this.ws) {
      try { this.ws.close(1000, 'Client closing'); } catch { /* */ }
      this.ws = null;
    }
  }

  /** Send a raw envelope. */
  send(envelope: ConduitEnvelope): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      console.warn(`${LOG} Cannot send - not connected`);
      return;
    }
    try {
      this.ws.send(JSON.stringify(envelope));
    } catch (err) {
      console.error(`${LOG} Send failed:`, err);
    }
  }

  /** Build and send an outbound envelope. Returns the message id. */
  emit(method: string, params?: Record<string, unknown>): string {
    const id = crypto.randomUUID();
    this.send({ extension: this.config.name, id, ts: Date.now(), method, params });
    return id;
  }

  /** Respond to an inbound envelope (keeps same id for correlation). */
  respond(inbound: ConduitEnvelope, result: unknown): void {
    this.send({
      extension: this.config.name,
      id: inbound.id,
      ts: Date.now(),
      method: inbound.method,
      result,
    });
  }

  /** Respond to an inbound envelope with an error. */
  respondError(inbound: ConduitEnvelope, code: number, message: string): void {
    this.send({
      extension: this.config.name,
      id: inbound.id,
      ts: Date.now(),
      method: inbound.method,
      error: { code, message },
    });
  }

  /** Send a request and await response matched by id. */
  request(method: string, params?: Record<string, unknown>, timeoutMs = 30000): Promise<ConduitEnvelope> {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request timed out: ${method}`));
      }, timeoutMs);

      this.pendingRequests.set(id, { resolve, timer });
      this.send({ extension: this.config.name, id, ts: Date.now(), method, params });
    });
  }

  /** Register a handler for a specific inbound method. */
  onMethod(method: string, handler: MethodHandler): () => void {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method)!.add(handler);
    return () => this.handlers.get(method)?.delete(handler);
  }

  // -- Private --

  private openSocket(): void {
    // Close any lingering socket before opening a new one
    if (this.ws) {
      try { this.ws.close(1000, 'Replacing connection'); } catch { /* */ }
      this.ws = null;
    }

    const port = CONDUIT_PORT_LIST[this.portIndex] ?? DEFAULT_WS_PORT;
    const url = `ws://localhost:${port}`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return; // stale socket
        console.log(`${LOG} Connected to ${url}`);
        this.connectedPort = port;
        this.reconnectAttempts = 0;
        this.portIndex = 0; // reset for next reconnect cycle
        // Register with conduit
        this.send({
          extension: this.config.name,
          id: crypto.randomUUID(),
          ts: Date.now(),
          method: 'extension_connected',
          params: { name: this.config.name },
        });
        // Start forwarding logs once connected
        if (this.config.forwardLogs) {
          startForwarding((entries) => this.flushLogs(entries));
        }
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return; // stale socket
        this.handleRawMessage(event.data as string);
      });

      ws.addEventListener('close', (event) => {
        if (this.ws !== ws) return; // stale close from a replaced socket
        console.log(`${LOG} Disconnected (code=${event.code})`);
        this.ws = null;
        this.connectedPort = null;
        if (this.config.forwardLogs) stopForwarding();
        if (!this.closed) this.scheduleReconnect();
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return; // stale error from a replaced socket
        this.ws = null;
        if (!this.closed) {
          this.portIndex++;
          if (this.portIndex < CONDUIT_PORT_LIST.length) {
            this.openSocket();
          } else {
            this.portIndex = 0;
            this.scheduleReconnect();
          }
        }
      });
    } catch (err) {
      console.error(`${LOG} WebSocket creation failed:`, err);
      this.portIndex = 0;
      this.scheduleReconnect();
    }
  }

  private handleRawMessage(data: string): void {
    let envelope: ConduitEnvelope;
    try { envelope = JSON.parse(data); } catch { return; }

    // Auto: ping → pong
    if (envelope.method === 'ping') {
      this.send({ extension: this.config.name, id: envelope.id, ts: Date.now(), method: 'pong' });
      return;
    }

    // Pending request match by id
    if (envelope.id && this.pendingRequests.has(envelope.id)) {
      const pending = this.pendingRequests.get(envelope.id)!;
      clearTimeout(pending.timer);
      this.pendingRequests.delete(envelope.id);
      pending.resolve(envelope);
      return;
    }

    // Dispatch to method handlers
    const handlers = this.handlers.get(envelope.method);
    if (handlers) {
      for (const handler of handlers) {
        try {
          const result = handler(envelope);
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
    if (this.closed || ++this.reconnectAttempts > this.config.maxReconnectAttempts) return;
    const delay = Math.min(BASE_DELAY_MS * Math.pow(BACKOFF_FACTOR, this.reconnectAttempts - 1), MAX_DELAY_MS);
    if (this.reconnectAttempts <= 3 || this.reconnectAttempts % 5 === 0) {
      console.log(`${LOG} Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempts})`);
    }
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  private flushLogs(entries: CapturedLog[]): void {
    if (!this.isConnected || entries.length === 0) return;
    this.send({
      extension: this.config.name,
      id: crypto.randomUUID(),
      ts: Date.now(),
      method: 'sw_log',
      params: { entries },
    });
  }
}
