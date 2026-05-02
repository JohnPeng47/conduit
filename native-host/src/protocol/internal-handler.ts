/**
 * InternalHandler handles conduit-processed messages.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ConduitEnvelope } from '../types';
import type { SessionManager } from '../sessions/session-manager';
import { getAppDir } from '../util';

const LOG = '[InternalHandler]';

export class InternalHandler {
  sessionManager: SessionManager;
  private logDir: string;
  getConnections: () => Array<{ client_id: string; name: string; is_extension: boolean }>;

  sendTo: (clientId: string, envelope: Record<string, unknown>) => void = () => {};

  constructor(
    sessionManager: SessionManager,
    logDir?: string,
    getConnections?: () => Array<{ client_id: string; name: string; is_extension: boolean }>,
  ) {
    this.sessionManager = sessionManager;
    this.logDir = logDir || getAppDir();
    this.getConnections = getConnections || (() => []);

    sessionManager.onOutput = (chatId, data) => {
      this.broadcastTerminalOutput(chatId, data);
    };
    sessionManager.onExit = (chatId, exitCode) => {
      this.broadcastTerminalExit(chatId, exitCode);
    };
    sessionManager.onReplay = (clientId, chatId, data) => {
      this.sendTerminalOutputTo(clientId, chatId, data);
    };
  }

  async handle(msg: ConduitEnvelope, clientId?: string): Promise<Record<string, unknown> | null> {
    const method = msg.method;

    if (method === 'terminal_create') {
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const chatId = (p.chat_id as string) || '';
      const cols = (p.cols as number) || 120;
      const rows = (p.rows as number) || 40;
      if (!chatId) return this.makeError(msg, 400, 'chat_id is required');

      this.sessionManager.getOrCreate(chatId, cols, rows);
      if (clientId) {
        this.sessionManager.subscribe(chatId, clientId);
      }
      return this.makeResponse(msg, { chat_id: chatId, status: 'created' });
    }

    if (method === 'terminal_input') {
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const chatId = (p.chat_id as string) || '';
      const data = (p.data as string) || '';
      if (!chatId) return this.makeError(msg, 400, 'chat_id is required');

      const ok = this.sessionManager.write(chatId, data);
      if (!ok) return this.makeError(msg, 404, 'Session not found or exited');
      return null;
    }

    if (method === 'terminal_resize') {
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const chatId = (p.chat_id as string) || '';
      const cols = (p.cols as number) || 120;
      const rows = (p.rows as number) || 40;
      if (!chatId) return this.makeError(msg, 400, 'chat_id is required');

      this.sessionManager.resize(chatId, cols, rows);
      return null;
    }

    if (method === 'terminal_destroy') {
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const chatId = (p.chat_id as string) || '';
      if (!chatId) return this.makeError(msg, 400, 'chat_id is required');

      this.sessionManager.destroy(chatId);
      return this.makeResponse(msg, { chat_id: chatId, status: 'destroyed' });
    }

    if (method === 'terminal_subscribe') {
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const chatId = (p.chat_id as string) || '';
      if (!chatId || !clientId) return this.makeError(msg, 400, 'chat_id is required');

      this.sessionManager.subscribe(chatId, clientId);
      return this.makeResponse(msg, { chat_id: chatId, status: 'subscribed' });
    }

    if (method === 'warm_pool') {
      return this.makeResponse(msg, { status: this.sessionManager.getStatus() });
    }

    if (method === 'query') {
      const p = (msg.params ?? {}) as Record<string, string>;
      const chatId = p.chat_id || 'unknown';
      const query = p.query || '';
      const context = p.context || '';

      this.sessionManager.getOrCreate(chatId);
      if (clientId) {
        this.sessionManager.subscribe(chatId, clientId);
      }

      this.sessionManager.write(chatId, this.sessionManager.formatQueryInput({ query, context }));

      return this.makeResponse(msg, {
        chat_id: chatId,
        status: 'streaming',
        message: 'Response will arrive via terminal_output events',
      });
    }

    if (method === 'get_status') {
      const connected = this.getConnections();
      return this.makeResponse(msg, {
        sessions: this.sessionManager.getStatus(),
        clients: connected.length,
        connected,
      });
    }

    if (method === 'set_storage_root') {
      const p = (msg.params ?? {}) as Record<string, string>;
      if (p.path && path.isAbsolute(p.path)) {
        this.sessionManager.storageDir = p.path;
        fs.mkdirSync(p.path, { recursive: true });
        return this.makeResponse(msg, { path: p.path });
      }
      return this.makeError(msg, 400, 'Invalid path: must be absolute');
    }

    if (method === 'get_chat_history') {
      const chatId = ((msg.params ?? {}) as Record<string, string>).chat_id || '';
      const entries = this.loadChatHistory(chatId);
      return this.makeResponse(msg, { chat_id: chatId, entries });
    }

    if (method === 'sw_log') {
      const params = (msg.params ?? {}) as { entries?: Array<{ level: string; args: string[]; timestamp: number }> };
      this.writeSwLogs(msg.extension, params.entries ?? []);
      return null;
    }

    console.error(`${LOG} Unhandled internal method: ${method}`);
    return null;
  }

  onClientDisconnect(clientId: string): void {
    this.sessionManager.unsubscribeAll(clientId);
  }

  private broadcastTerminalOutput(chatId: string, data: Buffer): void {
    const envelope = {
      extension: '_conduit',
      id: `out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      method: 'terminal_output',
      params: { chat_id: chatId, data: data.toString('base64') },
    };

    for (const clientId of this.sessionManager.getSubscribers(chatId)) {
      this.sendTo(clientId, envelope);
    }
  }

  private sendTerminalOutputTo(clientId: string, chatId: string, data: Buffer): void {
    this.sendTo(clientId, {
      extension: '_conduit',
      id: `replay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      method: 'terminal_output',
      params: { chat_id: chatId, data: data.toString('base64') },
    });
  }

  private broadcastTerminalExit(chatId: string, exitCode: number): void {
    const envelope = {
      extension: '_conduit',
      id: `exit-${Date.now()}`,
      ts: Date.now(),
      method: 'terminal_exit',
      params: { chat_id: chatId, exit_code: exitCode },
    };

    for (const clientId of this.sessionManager.getSubscribers(chatId)) {
      this.sendTo(clientId, envelope);
    }
  }

  private makeResponse(msg: ConduitEnvelope, result: unknown): Record<string, unknown> {
    return { extension: msg.extension, id: msg.id, ts: Date.now(), method: msg.method, result };
  }

  private makeError(msg: ConduitEnvelope, code: number, message: string): Record<string, unknown> {
    return { extension: msg.extension, id: msg.id, ts: Date.now(), method: msg.method, error: { code, message } };
  }

  private writeSwLogs(extension: string, entries: Array<{ level: string; args: string[]; timestamp: number }>): void {
    const logsDir = path.join(this.logDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, `${extension}.log`);
    try {
      const lines = entries.map((e) => {
        const d = new Date(e.timestamp);
        const ts = d.toTimeString().slice(0, 8);
        const ms = String(e.timestamp % 1000).padStart(3, '0');
        return `[${ts}.${ms}] [${e.level.toUpperCase()}] ${e.args.join(' ')}`;
      });
      fs.appendFileSync(logFile, lines.join('\n') + '\n');
    } catch (e) {
      console.error(`${LOG} Failed to write SW logs for ${extension}:`, e);
    }
  }

  private loadChatHistory(chatId: string): Array<Record<string, unknown>> {
    const historyFile = path.join(this.sessionManager.storageDir, chatId, 'history.jsonl');
    try {
      return fs.readFileSync(historyFile, 'utf-8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }
}
