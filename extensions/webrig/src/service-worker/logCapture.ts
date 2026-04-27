/**
 * Service Worker Log Capture
 *
 * Monkey-patches the global `console` methods to capture all service worker
 * log output into a ring buffer.  The captured logs can be read by the
 * `read_service_worker_logs` tool, giving agents visibility into the
 * extension's own internal logging without needing chrome://serviceworker-internals.
 *
 * MUST be imported at the very top of the service worker entry point,
 * before any other module logs anything.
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
    capturedLogs.push({
      level,
      args: args.map(stringify),
      timestamp: Date.now(),
    });
    while (capturedLogs.length > MAX_ENTRIES) {
      capturedLogs.shift();
    }

    // Still print to the real console so chrome://serviceworker-internals works
    originalConsole[level](...args);
  };
}

// Patch once on import
console.log = intercept('log');
console.warn = intercept('warn');
console.error = intercept('error');
console.info = intercept('info');
console.debug = intercept('debug');
