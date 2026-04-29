/**
 * PtySession — wraps node-pty to spawn a real pseudo-terminal.
 *
 * Gives the child process a real TTY so it produces colored output,
 * handles interactive prompts, and behaves like a normal terminal.
 * Adapted from kanban's pty-session.ts.
 */

import * as pty from 'node-pty';

export interface PtyExitEvent {
  exitCode: number;
  signal?: number;
}

export interface SpawnPtySessionRequest {
  binary: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  cols: number;
  rows: number;
  onData?: (chunk: Buffer) => void;
  onExit?: (event: PtyExitEvent) => void;
}

function normalizeChunk(data: string | Buffer | Uint8Array): Buffer {
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

export class PtySession {
  private readonly ptyProcess: pty.IPty;
  private exited = false;
  private interrupted = false;

  private constructor(
    ptyProcess: pty.IPty,
    private readonly onDataCallback?: (chunk: Buffer) => void,
    private readonly onExitCallback?: (event: PtyExitEvent) => void,
  ) {
    this.ptyProcess = ptyProcess;
    (this.ptyProcess.onData as any)((data: string | Buffer | Uint8Array) => {
      this.onDataCallback?.(normalizeChunk(data));
    });
    this.ptyProcess.onExit((event) => {
      this.exited = true;
      this.onExitCallback?.(event);
    });
  }

  static spawn(request: SpawnPtySessionRequest): PtySession {
    const args = request.args ?? [];
    const env = request.env ? { ...process.env, ...request.env } : process.env;
    const ptyProcess = pty.spawn(request.binary, args, {
      name: 'xterm-256color',
      cwd: request.cwd,
      env: env as Record<string, string>,
      cols: request.cols,
      rows: request.rows,
      encoding: null as any,
    });
    return new PtySession(ptyProcess, request.onData, request.onExit);
  }

  get pid(): number {
    return this.ptyProcess.pid;
  }

  write(data: string | Buffer): void {
    try {
      this.ptyProcess.write(typeof data === 'string' ? data : data.toString('utf8'));
    } catch (e: any) {
      if (e.code === 'EIO' || e.code === 'EBADF') return;
      throw e;
    }
  }

  resize(cols: number, rows: number): void {
    if (this.exited) return;
    try {
      this.ptyProcess.resize(cols, rows);
    } catch (e: any) {
      if (e.code === 'EIO' || e.code === 'EBADF' || e.message?.includes('already exited')) return;
      throw e;
    }
  }

  stop(): void {
    this.ptyProcess.kill();
    // Also try to kill the process group on unix
    if (process.platform !== 'win32' && this.ptyProcess.pid > 0) {
      try { process.kill(-this.ptyProcess.pid, 'SIGTERM'); } catch { /* */ }
    }
  }

  interrupt(): void {
    this.interrupted = true;
    this.stop();
  }

  wasInterrupted(): boolean {
    return this.interrupted;
  }

  hasExited(): boolean {
    return this.exited;
  }
}
