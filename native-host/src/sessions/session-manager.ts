/**
 * SessionManager manages persistent PTY sessions keyed by chatId.
 */

import * as path from 'path';
import * as fs from 'fs';
import { PtySession } from './pty-session';
import { defaultAdapter } from '../adapters/registry';
import type { AgentAdapter, AgentOutputHandler, LegacyQueryInput } from '../adapters/types';
import { getAppDir } from '../util';

const LOG = '[SessionManager]';
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
const MAX_SESSIONS = 10;
const REPLAY_BUFFER_BYTES = 256 * 1024;

export type OutputListener = (chatId: string, data: Buffer) => void;
export type ExitListener = (chatId: string, exitCode: number) => void;
export type ReplayListener = (clientId: string, chatId: string, data: Buffer) => void;

interface SessionEntry {
  chatId: string;
  pty: PtySession;
  state: 'running' | 'exited';
  createdAt: number;
  lastActive: number;
  exitCode: number | null;
  subscribers: Set<string>;
  outputHandlers: AgentOutputHandler[];
  outputBuffer: Buffer;
}

export class SessionManager {
  private sessions = new Map<string, SessionEntry>();
  private adapter: AgentAdapter;
  private storageRoot: string;
  private cleanupTimer: NodeJS.Timeout | null = null;

  onOutput: OutputListener = () => {};
  onExit: ExitListener = () => {};
  onReplay: ReplayListener = () => {};

  constructor(adapter?: AgentAdapter, storageRoot?: string) {
    this.adapter = adapter ?? defaultAdapter;
    this.storageRoot = storageRoot ?? path.join(getAppDir(), 'chats');
    this.startCleanupTimer();
  }

  getOrCreate(chatId: string, cols = 120, rows = 40): SessionEntry {
    const existing = this.sessions.get(chatId);
    if (existing && existing.state === 'running') {
      existing.lastActive = Date.now();
      return existing;
    }

    if (existing) {
      this.disposeOutputHandlers(existing);
      this.sessions.delete(chatId);
    }

    if (this.sessions.size >= MAX_SESSIONS) {
      this.evictOldest();
    }

    const cwd = path.join(this.storageRoot, chatId);
    fs.mkdirSync(cwd, { recursive: true });

    const launch = this.adapter.prepareSession({ chatId, cwd, cols, rows });

    let entry!: SessionEntry;
    const pty = PtySession.spawn({
      binary: launch.binary,
      args: launch.args,
      cwd: launch.cwd ?? cwd,
      env: launch.env,
      cols,
      rows,
      onData: (chunk) => {
        if (entry) {
          entry.lastActive = Date.now();
          for (const handler of entry.outputHandlers) {
            handler.feed(chunk);
          }
          entry.outputBuffer = appendCapped(entry.outputBuffer, chunk, REPLAY_BUFFER_BYTES);
        }
        this.onOutput(chatId, chunk);
      },
      onExit: (event) => {
        if (entry) {
          entry.state = 'exited';
          entry.exitCode = event.exitCode;
          this.disposeOutputHandlers(entry);
        }
        console.error(`${LOG} Session ${chatId} exited (code=${event.exitCode})`);
        this.onExit(chatId, event.exitCode);
      },
    });

    entry = {
      chatId,
      pty,
      state: 'running',
      createdAt: Date.now(),
      lastActive: Date.now(),
      exitCode: null,
      subscribers: new Set(),
      outputHandlers: this.adapter.createOutputHandlers?.({
        chatId,
        cwd,
        write: (data) => pty.write(data),
      }) ?? [],
      outputBuffer: Buffer.alloc(0),
    };
    this.sessions.set(chatId, entry);
    console.error(`${LOG} Created ${this.adapter.id} session: ${chatId} (pid=${pty.pid})`);
    return entry;
  }

  write(chatId: string, data: string): boolean {
    const entry = this.sessions.get(chatId);
    if (!entry || entry.state !== 'running') return false;
    entry.lastActive = Date.now();
    entry.pty.write(data);
    return true;
  }

  resize(chatId: string, cols: number, rows: number): boolean {
    const entry = this.sessions.get(chatId);
    if (!entry || entry.state !== 'running') return false;
    entry.pty.resize(cols, rows);
    return true;
  }

  subscribe(chatId: string, clientId: string): void {
    const entry = this.sessions.get(chatId);
    if (!entry) return;
    entry.subscribers.add(clientId);
    if (entry.outputBuffer.length > 0) {
      this.onReplay(clientId, chatId, entry.outputBuffer);
    }
  }

  unsubscribe(chatId: string, clientId: string): void {
    const entry = this.sessions.get(chatId);
    if (entry) entry.subscribers.delete(clientId);
  }

  unsubscribeAll(clientId: string): void {
    for (const entry of this.sessions.values()) {
      entry.subscribers.delete(clientId);
    }
  }

  getSubscribers(chatId: string): string[] {
    return Array.from(this.sessions.get(chatId)?.subscribers ?? []);
  }

  formatQueryInput(input: LegacyQueryInput): string {
    return this.adapter.formatQueryInput?.(input)
      ?? (input.context ? `${input.context}\n\n${input.query}\n` : `${input.query}\n`);
  }

  destroy(chatId: string): void {
    const entry = this.sessions.get(chatId);
    if (!entry) return;
    this.disposeOutputHandlers(entry);
    if (entry.state === 'running') {
      entry.pty.stop();
    }
    this.sessions.delete(chatId);
    console.error(`${LOG} Destroyed session: ${chatId}`);
  }

  getStatus(): Record<string, unknown> {
    return {
      adapter: {
        id: this.adapter.id,
        display_name: this.adapter.displayName,
      },
      sessions: Array.from(this.sessions.values()).map((e) => ({
        chat_id: e.chatId,
        state: e.state,
        pid: e.state === 'running' ? e.pty.pid : null,
        subscribers: e.subscribers.size,
        last_active: e.lastActive,
        exit_code: e.exitCode,
      })),
      total: this.sessions.size,
      max: MAX_SESSIONS,
    };
  }

  shutdown(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const [, entry] of this.sessions) {
      this.disposeOutputHandlers(entry);
      if (entry.state === 'running') {
        entry.pty.stop();
      }
    }
    this.sessions.clear();
  }

  set storageDir(dir: string) {
    this.storageRoot = dir;
  }

  get storageDir(): string {
    return this.storageRoot;
  }

  private disposeOutputHandlers(entry: SessionEntry): void {
    for (const handler of entry.outputHandlers) {
      handler.dispose();
    }
    entry.outputHandlers = [];
  }

  private evictOldest(): void {
    let oldest: SessionEntry | null = null;
    for (const entry of this.sessions.values()) {
      if (!oldest || entry.lastActive < oldest.lastActive) {
        oldest = entry;
      }
    }
    if (oldest) {
      this.destroy(oldest.chatId);
    }
  }

  private startCleanupTimer(): void {
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [chatId, entry] of this.sessions) {
        if (entry.state === 'exited') {
          this.disposeOutputHandlers(entry);
          this.sessions.delete(chatId);
          continue;
        }
        if (entry.subscribers.size === 0 && now - entry.lastActive > IDLE_TIMEOUT_MS) {
          console.error(`${LOG} Idle timeout: ${chatId}`);
          this.destroy(chatId);
        }
      }
    }, CLEANUP_INTERVAL_MS);
  }
}

function appendCapped(buf: Buffer, chunk: Buffer, cap: number): Buffer {
  if (chunk.length === 0) return buf;
  const combined = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
  if (combined.length <= cap) return combined;
  return combined.slice(combined.length - cap);
}
