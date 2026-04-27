/**
 * Conduit Protocol Types
 *
 * Defines the message envelope that wraps ALL messages flowing through
 * the conduit relay. Extensions and agents send/receive these envelopes.
 * The conduit logs every envelope for centralized debugging.
 *
 * This is NOT JSON-RPC — the conduit doesn't validate methods.
 * It's a routing + logging envelope. Extensions define their own methods.
 */

// -- Message Envelope --

/** Every message through conduit is wrapped in this envelope. */
export interface ConduitEnvelope {
  /** Which extension this message is for/from */
  extension: string;
  /** Unique message ID for request/response correlation */
  id: string;
  /** Unix timestamp (ms) */
  ts: number;
  /** RPC method name (e.g. 'tool_call', 'query', 'ping') */
  method: string;
  /** Request parameters (present on requests) */
  params?: Record<string, unknown>;
  /** Response result (present on successful responses) */
  result?: unknown;
  /** Response error (present on failed responses) */
  error?: { code: number; message: string };
}

// -- Extension Manifest (conduit.json) --

export interface ConduitManifest {
  /** Extension name — must match the name used in envelope routing */
  name: string;
  /** Skill markdown files to install into ~/.claude/commands/ */
  skills?: Record<string, string>;
  /** Command scripts to install into ~/.claude/commands/ */
  commands?: Record<string, string>;
}

// -- Built-in Methods (handled by conduit itself) --

/** Conduit handles ping/pong at the relay level, not forwarded to extensions */
export const CONDUIT_BUILT_IN_METHODS = ['ping', 'pong'] as const;

// -- Constants --

export const DEFAULT_WS_PORT = 8084;
export const DEFAULT_WS_URL = `ws://localhost:${DEFAULT_WS_PORT}`;
