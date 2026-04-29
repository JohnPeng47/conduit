/**
 * Service Worker Log Capture (Conduit Framework)
 *
 * Monkey-patches the global `console` methods to capture all service worker
 * log output into a ring buffer. Optionally forwards logs to conduit.py.
 *
 * Part of the conduit framework — shared by all conduit extensions.
 * Must be activated before any other module logs anything.
 */

export interface CapturedLog {
  level: 'log' | 'warn' | 'error' | 'info' | 'debug';
  args: string[];
  timestamp: number;
}

const MAX_ENTRIES = 500;

/** Ring buffer of captured log entries. */
export const capturedLogs: CapturedLog[] = [];

/** Snapshot of the original console methods. */
const originalConsole = {
  log: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  info: console.info.bind(console),
  debug: console.debug.bind(console),
};

/** Pending logs waiting to be flushed to conduit. */
let pendingFlush: CapturedLog[] = [];
let flushCallback: ((entries: CapturedLog[]) => void) | null = null;
let flushTimer: ReturnType<typeof setInterval> | null = null;

const FLUSH_INTERVAL_MS = 5_000;
const FLUSH_BATCH_SIZE = 50;

function stringify(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function intercept(level: CapturedLog['level']) {
  return (...args: unknown[]) => {
    const entry: CapturedLog = {
      level,
      args: args.map(stringify),
      timestamp: Date.now(),
    };

    // Ring buffer
    capturedLogs.push(entry);
    while (capturedLogs.length > MAX_ENTRIES) {
      capturedLogs.shift();
    }

    // Queue for conduit forwarding
    if (flushCallback) {
      pendingFlush.push(entry);
      if (pendingFlush.length >= FLUSH_BATCH_SIZE) {
        flush();
      }
    }

    // Still print to the real console
    originalConsole[level](...args);
  };
}

function flush(): void {
  if (!flushCallback || pendingFlush.length === 0) return;
  const batch = pendingFlush;
  pendingFlush = [];
  flushCallback(batch);
}

let activated = false;

/** Activate console patching. Call once, as early as possible. */
export function activate(): void {
  if (activated) return;
  activated = true;
  console.log = intercept('log');
  console.warn = intercept('warn');
  console.error = intercept('error');
  console.info = intercept('info');
  console.debug = intercept('debug');
}

/** Start forwarding captured logs to conduit via the provided callback. */
export function startForwarding(callback: (entries: CapturedLog[]) => void): void {
  flushCallback = callback;
  if (!flushTimer) {
    flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
  }
}

/** Stop forwarding logs to conduit. */
export function stopForwarding(): void {
  flushCallback = null;
  pendingFlush = [];
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
}
