/**
 * NativeServer — stdio transport for the conduit extension ↔ host channel.
 *
 * Chrome native messaging uses length-prefixed JSON over stdin/stdout.
 * Mirrors ConduitServer: has handle() for dispatch and start() for the loop.
 */

import type { NativeMessage } from '../types';

const LOG = '[NativeServer]';

// -- Wire protocol --

function nativeRead(): Promise<NativeMessage | null> {
  return new Promise((resolve) => {
    const stdin = process.stdin;

    const onLenData = (lenBuf: Buffer) => {
      if (lenBuf.length < 4) { resolve(null); return; }
      const msgLen = lenBuf.readUInt32LE(0);

      const chunks: Buffer[] = [];
      let received = 0;

      const onMsgData = (chunk: Buffer) => {
        chunks.push(chunk);
        received += chunk.length;
        if (received >= msgLen) {
          stdin.removeListener('data', onMsgData);
          const full = Buffer.concat(chunks).subarray(0, msgLen);
          try {
            resolve(JSON.parse(full.toString('utf-8')));
          } catch {
            resolve(null);
          }
        }
      };
      stdin.on('data', onMsgData);
    };

    // Read exactly 4 bytes for length prefix
    const lenChunks: Buffer[] = [];
    let lenReceived = 0;

    const onData = (chunk: Buffer) => {
      lenChunks.push(chunk);
      lenReceived += chunk.length;
      if (lenReceived >= 4) {
        stdin.removeListener('data', onData);
        const full = Buffer.concat(lenChunks);
        onLenData(full.subarray(0, 4));
        // If we got extra bytes, push them back
        if (full.length > 4) {
          stdin.unshift(full.subarray(4));
        }
      }
    };
    stdin.on('data', onData);
    stdin.once('end', () => resolve(null));
    stdin.once('error', () => resolve(null));
  });
}

function nativeWrite(msg: Record<string, unknown>): void {
  const data = Buffer.from(JSON.stringify(msg), 'utf-8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(data.length, 0);
  process.stdout.write(lenBuf);
  process.stdout.write(data);
}

export function isNativeMessaging(): boolean {
  return !process.stdin.isTTY;
}

// -- Server --

export interface NativeServerConfig {
  wsPort: number;
  getConnections: () => Array<{ client_id: string; name: string; is_extension: boolean }>;
  onConnect?: () => void;
}

export class NativeServer {
  wsPort: number;
  private getConnections: NativeServerConfig['getConnections'];
  private onConnect: (() => void) | undefined;
  private stopped = false;

  constructor(config: NativeServerConfig) {
    this.wsPort = config.wsPort;
    this.getConnections = config.getConnections;
    this.onConnect = config.onConnect;
  }

  handle(msg: NativeMessage): Record<string, unknown> | null {
    switch (msg.type) {
      case 'ping':
        return { type: 'pong', status: 'running' };

      case 'get_status':
        return {
          type: 'status',
          ws_port: this.wsPort,
          status: 'running',
          connections: this.getConnections(),
        };

      case 'conduit_connected':
        console.error(`${LOG} Conduit extension connected: ${msg.name ?? 'unknown'}`);
        this.onConnect?.();
        return { type: 'ready', ws_port: this.wsPort };

      case 'install_skills':
        this.onConnect?.();
        return { type: 'skills_installed', success: true };

      default:
        console.error(`${LOG} Unknown native message: ${msg.type}`);
        return null;
    }
  }

  start(onStop: () => void): void {
    this.run(onStop).catch((err) => {
      console.error(`${LOG} Fatal error:`, err);
      onStop();
    });
  }

  private async run(onStop: () => void): Promise<void> {
    process.stdin.resume();

    while (!this.stopped) {
      const msg = await nativeRead();
      if (msg === null) {
        console.error(`${LOG} Stdin closed, shutting down`);
        break;
      }
      const resp = this.handle(msg);
      if (resp) {
        nativeWrite(resp);
      }
    }
    onStop();
  }

  stop(): void {
    this.stopped = true;
  }
}

/** Write a native message directly (used for port-ready notification). */
export { nativeWrite };
