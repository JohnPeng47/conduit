/**
 * MessageLogger — writes every WS envelope to ~/.conduit/messages.jsonl.
 */

import * as fs from 'fs';
import * as path from 'path';

export class MessageLogger {
  private logPath: string;
  private stream: fs.WriteStream | null = null;

  constructor(logDir: string) {
    this.logPath = path.join(logDir, 'messages.jsonl');
  }

  open(): void {
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    this.stream = fs.createWriteStream(this.logPath, { flags: 'a' });
  }

  close(): void {
    this.stream?.end();
    this.stream = null;
  }

  log(direction: string, envelope: Record<string, unknown>, fromId: string = ''): void {
    if (!this.stream) return;
    const entry: Record<string, unknown> = {
      ts: Date.now(),
      dir: direction,
      ext: envelope.extension ?? '?',
      method: envelope.method ?? '?',
      id: envelope.id ?? '',
      from: fromId,
    };
    if (envelope.error) entry.error = envelope.error;
    try {
      this.stream.write(JSON.stringify(entry) + '\n');
    } catch { /* */ }
  }
}
