/**
 * Native Messaging Bridge - connects to the local native messaging host.
 *
 * Uses chrome.runtime.connectNative() to communicate with a Python relay
 * that manages an agent pool and WebSocket server.
 */

const NATIVE_HOST_NAME = 'com.claude.annotation_bridge';
const LOG = '[NativeBridge]';

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
const BACKOFF_FACTOR = 1.5;
const MAX_RECONNECT_ATTEMPTS = 50;

const PERMANENT_ERROR_PATTERNS = [
  'not found',
  'not registered',
  'access to the specified native messaging host is forbidden',
];

export type BridgeStatus = {
  connected: boolean;
  confirmed: boolean;
  wsPort: number | null;
  hostUpSince: number | null;
  reconnectAttempts: number;
  lastError: string | null;
};

export type MessageHandler = (msg: Record<string, unknown>) => void;

class NativeBridge {
  private port: chrome.runtime.Port | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private confirmed = false;
  private wsPort: number | null = null;
  private hostUpSince: number | null = null;
  private lastError: string | null = null;
  private messageHandlers: Set<MessageHandler> = new Set();
  private pingInterval: ReturnType<typeof setInterval> | null = null;

  connect(): void {
    if (this.port) return;
    this.closed = false;
    this.openPort();
  }

  sendMessage(msg: Record<string, unknown>): void {
    if (!this.port) {
      console.warn(`${LOG} Cannot send - port not open`);
      return;
    }
    try {
      this.port.postMessage(msg);
    } catch (err) {
      console.error(`${LOG} Send failed:`, err);
    }
  }

  close(): void {
    this.closed = true;
    this.clearReconnectTimer();
    this.stopPing();
    this.reconnectAttempts = 0;
    this.confirmed = false;
    this.wsPort = null;
    this.hostUpSince = null;

    if (this.port) {
      try { this.port.disconnect(); } catch { /* already disconnected */ }
      this.port = null;
    }
    console.log(`${LOG} Closed`);
  }

  get isConnected(): boolean {
    return this.port !== null && this.confirmed;
  }

  getStatus(): BridgeStatus {
    return {
      connected: this.isConnected,
      confirmed: this.confirmed,
      wsPort: this.wsPort,
      hostUpSince: this.hostUpSince,
      reconnectAttempts: this.reconnectAttempts,
      lastError: this.lastError,
    };
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  // -- Private --

  private openPort(): void {
    try {
      const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
      this.port = port;
      this.confirmed = false;

      port.onMessage.addListener((msg: Record<string, unknown>) => {
        if (!this.confirmed) {
          this.confirmed = true;
          this.reconnectAttempts = 0;
          this.hostUpSince = Date.now();
          this.lastError = null;
          this.startPing();
          console.log(`${LOG} Connected and confirmed`);
        }
        this.handleMessage(msg);
      });

      port.onDisconnect.addListener(() => {
        const error = chrome.runtime.lastError;
        const errorMsg = error?.message ?? '';
        const wasPermanent = PERMANENT_ERROR_PATTERNS.some(
          (p) => errorMsg.toLowerCase().includes(p)
        );

        this.lastError = errorMsg || 'disconnected';
        if (this.confirmed) {
          console.warn(`${LOG} Disconnected: ${errorMsg || '(no reason)'}`);
        } else if (wasPermanent) {
          console.warn(`${LOG} Host not available: ${errorMsg}`);
        } else {
          console.warn(`${LOG} Connection failed: ${errorMsg || '(unknown)'}`);
        }

        this.port = null;
        this.confirmed = false;
        this.wsPort = null;
        this.hostUpSince = null;
        this.stopPing();
        this.scheduleReconnect(wasPermanent);
      });

      // Send identification
      this.sendMessage({
        type: 'bridge_connected',
        name: 'claude-annotation-bridge',
      });
    } catch (err) {
      console.error(`${LOG} Failed to connect:`, err);
      this.port = null;
      this.scheduleReconnect(false);
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const type = msg['type'] as string;

    switch (type) {
      case 'ready': {
        const wsPort = msg['ws_port'] as number | undefined;
        console.log(`${LOG} Native host ready (ws_port=${wsPort})`);
        if (wsPort) this.wsPort = wsPort;
        break;
      }
      case 'pong':
        // Keep-alive response, nothing to do
        break;
      case 'ping':
        this.sendMessage({ type: 'pong' });
        break;
      default:
        break;
    }

    // Forward all messages to registered handlers
    for (const handler of this.messageHandlers) {
      try {
        handler(msg);
      } catch (err) {
        console.error(`${LOG} Handler error:`, err);
      }
    }
  }

  private startPing(): void {
    this.stopPing();
    this.pingInterval = setInterval(() => {
      if (this.isConnected) {
        this.sendMessage({ type: 'ping' });
      }
    }, 5000);
  }

  private stopPing(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private scheduleReconnect(permanentError: boolean): void {
    if (this.closed) return;
    this.reconnectAttempts += 1;

    if (this.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
      console.error(`${LOG} Max reconnect attempts exceeded`);
      return;
    }

    const baseFactor = permanentError ? 3 : 1;
    const delayMs = Math.min(
      BASE_DELAY_MS * baseFactor * Math.pow(BACKOFF_FACTOR, this.reconnectAttempts - 1),
      MAX_DELAY_MS,
    );

    if (this.reconnectAttempts <= 3 || this.reconnectAttempts % 5 === 0) {
      console.log(
        `${LOG} Reconnecting in ${Math.round(delayMs / 1000)}s (attempt ${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`
      );
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

export const nativeBridge = new NativeBridge();
