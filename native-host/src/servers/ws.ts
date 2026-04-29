/**
 * ConduitServer — WebSocket relay between extensions and agents.
 *
 * Routes ConduitEnvelope messages by extension name.
 * Handles registration, ping/pong, and delegates internal methods
 * to the InternalHandler service.
 */

import { WebSocketServer, WebSocket } from 'ws';
import type { ConduitEnvelope } from '../types';
import { CONDUIT_PORT_LIST, CONDUIT_METHODS } from '../types';
import type { MessageLogger } from '../services/logger';
import type { InternalHandler } from '../services/internal-handler';

const LOG = '[ConduitServer]';

interface ClientConnection {
  ws: WebSocket;
  clientId: string;
  name: string;
  isExtension: boolean;
  agentId: string | null;
}

export class ConduitServer {
  private host: string;
  private port: number;
  private internal: InternalHandler;
  private msgLogger: MessageLogger;
  private clients = new Map<string, ClientConnection>();
  private extensions = new Map<string, string>();       // extension name → clientId
  private agents = new Set<string>();                    // agent clientIds
  private pendingRequests = new Map<string, string>();   // envelope id → requester clientId

  constructor(host: string, port: number, internal: InternalHandler, msgLogger: MessageLogger) {
    this.host = host;
    this.port = port;
    this.internal = internal;
    this.msgLogger = msgLogger;
  }

  getConnectionsSnapshot(): Array<{ client_id: string; name: string; is_extension: boolean }> {
    return Array.from(this.clients.values()).map((c) => ({
      client_id: c.clientId,
      name: c.name || 'unnamed',
      is_extension: c.isExtension,
    }));
  }

  start(onPortReady?: (port: number) => void): Promise<void> {
    return this.run(onPortReady);
  }

  private async run(onPortReady?: (port: number) => void): Promise<void> {
    let wss: WebSocketServer | null = null;

    for (const attemptPort of CONDUIT_PORT_LIST) {
      try {
        wss = await new Promise<WebSocketServer>((resolve, reject) => {
          const server = new WebSocketServer({
            host: this.host,
            port: attemptPort,
          });
          server.on('listening', () => resolve(server));
          server.on('error', reject);
        });
        this.port = attemptPort;
        break;
      } catch (e: any) {
        console.error(`${LOG} Port ${attemptPort} unavailable (${e.code ?? e.message}), trying next`);
      }
    }

    if (!wss) {
      throw new Error(`All conduit ports unavailable: ${CONDUIT_PORT_LIST}`);
    }

    console.error(`${LOG} Listening on ws://${this.host}:${this.port}`);
    onPortReady?.(this.port);

    // Wire internal handler's sendTo so it can push to clients
    this.internal.sendTo = (cid, env) => this.sendTo(cid, env);

    wss.on('connection', (ws, req) => {
      const remote = req.socket.remoteAddress;
      if (remote && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
        console.error(`${LOG} Rejected non-localhost connection from ${remote}`);
        ws.close(4003, 'Only localhost connections allowed');
        return;
      }

      const clientId = String(Date.now()) + String(Math.random()).slice(2, 8);
      this.clients.set(clientId, { ws, clientId, name: '', isExtension: false, agentId: null });
      console.error(`${LOG} Client connected: ${clientId}`);

      ws.on('message', (data) => {
        let raw: Record<string, unknown>;
        try {
          raw = JSON.parse(data.toString());
        } catch {
          return;
        }
        this.route(clientId, raw as unknown as ConduitEnvelope, raw).catch((err) => {
          console.error(`${LOG} Route error:`, err);
        });
      });

      ws.on('close', () => {
        this.internal.onClientDisconnect(clientId);
        this.cleanup(clientId);
      });
      ws.on('error', () => {
        this.internal.onClientDisconnect(clientId);
        this.cleanup(clientId);
      });

      // WS-level ping to detect dead connections
      const pingInterval = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }, 30_000);
      ws.on('close', () => clearInterval(pingInterval));
    });

    // Keep alive until process exits
    await new Promise<void>(() => {});
  }

  private async route(clientId: string, msg: ConduitEnvelope, raw: Record<string, unknown>): Promise<void> {
    this.msgLogger.log('in', raw, clientId);

    // -- Registration --
    if (msg.method === 'extension_connected') {
      const name = (msg.params as any)?.name ?? '';
      const client = this.clients.get(clientId);
      if (client && name) {
        client.name = name;
        client.isExtension = true;
        this.extensions.set(name, clientId);
        console.error(`${LOG} Extension registered: ${name} (client=${clientId})`);
      }
      return;
    }

    if (msg.method === 'agent_connected') {
      const name = (msg.params as any)?.name ?? '';
      const client = this.clients.get(clientId);
      if (client) {
        client.name = name || `agent-${clientId.slice(0, 8)}`;
      }
      this.agents.add(clientId);
      console.error(`${LOG} Agent registered: ${client?.name ?? clientId}`);
      return;
    }

    // -- Ping/pong --
    if (msg.method === 'ping') {
      this.sendTo(clientId, { extension: msg.extension, id: msg.id, ts: Date.now(), method: 'pong' });
      return;
    }
    if (msg.method === 'pong') return;

    // -- Response routing --
    if (msg.result !== undefined || msg.error !== undefined) {
      const requesterId = this.pendingRequests.get(msg.id);
      if (requesterId) {
        this.pendingRequests.delete(msg.id);
        this.msgLogger.log('out', raw, clientId);
        this.sendTo(requesterId, raw);
      }
      return;
    }

    // -- Request routing --
    const isConduitMethod = CONDUIT_METHODS.has(msg.method);

    // Non-conduit methods from agents → forward to named extension
    if (!isConduitMethod && this.agents.has(clientId)) {
      const targetClientId = this.extensions.get(msg.extension);
      if (targetClientId) {
        this.pendingRequests.set(msg.id, clientId);
        this.msgLogger.log('fwd', raw, clientId);
        this.sendTo(targetClientId, raw);
        return;
      }
    }

    // Conduit methods (from any sender) → internal handling
    // Also handles non-conduit methods that couldn't be forwarded
    const response = await this.internal.handle(msg, clientId);
    if (response) {
      this.msgLogger.log('out', response, 'conduit');
      this.sendTo(clientId, response);
    }
  }

  private sendTo(clientId: string, envelope: Record<string, unknown>): void {
    const client = this.clients.get(clientId);
    if (!client) return;
    try {
      client.ws.send(JSON.stringify(envelope));
    } catch { /* */ }
  }

  private cleanup(clientId: string): void {
    const client = this.clients.get(clientId);
    if (!client) return;
    this.clients.delete(clientId);
    this.agents.delete(clientId);

    for (const [name, cid] of this.extensions) {
      if (cid === clientId) {
        this.extensions.delete(name);
        console.error(`${LOG} Extension unregistered: ${name}`);
      }
    }
    for (const [eid, cid] of this.pendingRequests) {
      if (cid === clientId) this.pendingRequests.delete(eid);
    }
    console.error(`${LOG} Client disconnected: ${clientId} (${client.name || 'unnamed'})`);
  }
}
