/**
 * SessionManager — manages persistent PTY sessions keyed by chatId.
 *
 * Replaces AgentPool. Instead of one-shot `claude --print` per query,
 * each annotation chat gets a long-lived interactive PTY session.
 * Terminal output is streamed to subscribers (the browser extension).
 */

import * as path from 'path';
import * as fs from 'fs';
import { PtySession } from './pty-session';
import { type AgentAdapter, defaultAdapter } from './agent-adapter';
import { createTrustWatcher, type TrustWatcher } from './claude-trust';
import { getAppDir } from '../util';

const LOG = '[SessionManager]';
const IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const CLEANUP_INTERVAL_MS = 60 * 1000;  // check every 60s
const MAX_SESSIONS = 10;
const REPLAY_BUFFER_BYTES = 256 * 1024; // 256 KB per session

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
  /** Client IDs subscribed to this session's output */
  subscribers: Set<string>;
  /** Watches PTY output for claude's "trust this folder?" prompt and auto-confirms. */
  trustWatcher: TrustWatcher | null;
  /** Rolling buffer of recent terminal output, replayed to new subscribers. */
  outputBuffer: Buffer;
}

export class SessionManager {
  private sessions = new Map<string, SessionEntry>();
  private adapter: AgentAdapter;
  private storageRoot: string;
  private cleanupTimer: NodeJS.Timeout | null = null;

  /** Called when a session produces terminal output */
  onOutput: OutputListener = () => {};
  /** Called when a session exits */
  onExit: ExitListener = () => {};
  /** Called to replay buffered output to a single newly-subscribed client */
  onReplay: ReplayListener = () => {};

  constructor(adapter?: AgentAdapter, storageRoot?: string) {
    this.adapter = adapter ?? defaultAdapter;
    this.storageRoot = storageRoot ?? path.join(getAppDir(), 'chats');
    this.startCleanupTimer();
  }

  /**
   * Get or create a PTY session for a chat.
   * If the session exists and is still running, returns it.
   * If it exited or doesn't exist, creates a new one.
   */
  getOrCreate(chatId: string, cols = 120, rows = 40): SessionEntry {
    const existing = this.sessions.get(chatId);
    if (existing && existing.state === 'running') {
      existing.lastActive = Date.now();
      return existing;
    }

    // Clean up dead session if present
    if (existing) {
      this.sessions.delete(chatId);
    }

    // Evict oldest idle session if at capacity
    if (this.sessions.size >= MAX_SESSIONS) {
      this.evictOldest();
    }

    const cwd = path.join(this.storageRoot, chatId);
    fs.mkdirSync(cwd, { recursive: true });

    const launch = this.adapter.prepare(chatId, cwd);

    let entry!: SessionEntry;
    const pty = PtySession.spawn({
      binary: launch.binary,
      args: launch.args,
      cwd: cwd,
      env: launch.env,
      cols,
      rows,
      onData: (chunk) => {
        if (entry) {
          entry.lastActive = Date.now();
          entry.trustWatcher?.feed(chunk);
          entry.outputBuffer = appendCapped(entry.outputBuffer, chunk, REPLAY_BUFFER_BYTES);
        }
        this.onOutput(chatId, chunk);
      },
      onExit: (event) => {
        if (entry) {
          entry.state = 'exited';
          entry.exitCode = event.exitCode;
          entry.trustWatcher?.cancel();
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
      trustWatcher: createTrustWatcher((data) => pty.write(data)),
      outputBuffer: Buffer.alloc(0),
    };
    this.sessions.set(chatId, entry);
    console.error(`${LOG} Created session: ${chatId} (pid=${pty.pid})`);
    return entry;
  }

  /** Write terminal input to a session's PTY */
  write(chatId: string, data: string): boolean {
    const entry = this.sessions.get(chatId);
    if (!entry || entry.state !== 'running') return false;
    entry.lastActive = Date.now();
    entry.pty.write(data);
    return true;
  }

  /** Resize a session's PTY */
  resize(chatId: string, cols: number, rows: number): boolean {
    const entry = this.sessions.get(chatId);
    if (!entry || entry.state !== 'running') return false;
    entry.pty.resize(cols, rows);
    return true;
  }

  /** Subscribe a client to a session's output. Replays the rolling output buffer
   *  so the client immediately sees the current terminal state — needed for
   *  resumed sessions where the PTY is idle and won't produce new output.
   *
   *  We always replay (not just for first subscribe) because the SW client ID
   *  persists across page reloads: the same WS client may already be in
   *  subscribers from before the reload, but the content script's xterm is
   *  fresh and needs to redraw. Claude's TUI uses absolute-position escapes,
   *  so a re-replay is idempotent. */
  subscribe(chatId: string, clientId: string): void {
    const entry = this.sessions.get(chatId);
    if (!entry) return;
    entry.subscribers.add(clientId);
    if (entry.outputBuffer.length > 0) {
      this.onReplay(clientId, chatId, entry.outputBuffer);
    }
  }

  /** Unsubscribe a client from a session */
  unsubscribe(chatId: string, clientId: string): void {
    const entry = this.sessions.get(chatId);
    if (entry) entry.subscribers.delete(clientId);
  }

  /** Unsubscribe a client from all sessions (on disconnect) */
  unsubscribeAll(clientId: string): void {
    for (const entry of this.sessions.values()) {
      entry.subscribers.delete(clientId);
    }
  }

  /** Destroy a specific session */
  destroy(chatId: string): void {
    const entry = this.sessions.get(chatId);
    if (!entry) return;
    entry.trustWatcher?.cancel();
    if (entry.state === 'running') {
      entry.pty.stop();
    }
    this.sessions.delete(chatId);
    console.error(`${LOG} Destroyed session: ${chatId}`);
  }

  /** Get status for all sessions */
  getStatus(): Record<string, unknown> {
    return {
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

  /** Shut down all sessions */
  shutdown(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const [chatId, entry] of this.sessions) {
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
