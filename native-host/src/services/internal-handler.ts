/**
 * InternalHandler — handles conduit-processed messages (category 1).
 *
 * Dispatches warm_pool, query, get_status, set_storage_root,
 * get_chat_history, sw_log. These messages are never forwarded.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ConduitEnvelope } from '../types';
import type { AgentPool } from './agent-pool';
import { getAppDir } from '../util';

const LOG = '[InternalHandler]';

export class InternalHandler {
  agentPool: AgentPool;
  private logDir: string;
  getConnections: () => Array<{ client_id: string; name: string; is_extension: boolean }>;

  constructor(
    agentPool: AgentPool,
    logDir?: string,
    getConnections?: () => Array<{ client_id: string; name: string; is_extension: boolean }>,
  ) {
    this.agentPool = agentPool;
    this.logDir = logDir || getAppDir();
    this.getConnections = getConnections || (() => []);
  }

  async handle(msg: ConduitEnvelope): Promise<Record<string, unknown> | null> {
    const method = msg.method;

    if (method === 'warm_pool') {
      await this.agentPool.warm();
      return this.makeResponse(msg, { status: this.agentPool.getStatus() });
    }

    if (method === 'query') {
      const params = (msg.params ?? {}) as Record<string, string>;
      const agent = this.agentPool.acquire('internal');
      if (!agent) {
        return this.makeError(msg, 503, 'No agents available');
      }
      try {
        const response = await this.agentPool.executeQuery(
          agent,
          params.query || '',
          params.context || '',
          params.chat_id || 'unknown',
        );
        return this.makeResponse(msg, {
          response,
          agent_id: agent.id,
          chat_id: params.chat_id || 'unknown',
        });
      } finally {
        this.agentPool.release(agent.id);
      }
    }

    if (method === 'get_status') {
      const connected = this.getConnections();
      return this.makeResponse(msg, {
        pool: this.agentPool.getStatus(),
        clients: connected.length,
        connected,
      });
    }

    if (method === 'set_storage_root') {
      const p = (msg.params ?? {}) as Record<string, string>;
      if (p.path && path.isAbsolute(p.path)) {
        this.agentPool.storageRoot = p.path;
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
      return null; // fire-and-forget
    }

    console.error(`${LOG} Unhandled internal method: ${method}`);
    return null;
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
    const historyFile = path.join(this.agentPool.storageRoot, chatId, 'history.jsonl');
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
