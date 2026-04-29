/**
 * Server-side types for the conduit native host.
 * Imports shared types from lib/types.ts and adds server-only types.
 */

export type { ConduitEnvelope, ConduitManifest } from '../../lib/types';
export { CONDUIT_PORT_LIST, DEFAULT_WS_PORT } from '../../lib/types';

// -- Server-only types --

export interface ClientConnection {
  ws: import('ws').WebSocket;
  clientId: string;
  name: string;
  isExtension: boolean;
  agentId: string | null;
}

export interface AgentSession {
  id: string;
  process: import('child_process').ChildProcess | null;
  busy: boolean;
  assignedTo: string | null;
  createdAt: number;
}

// -- Native messaging types (stdio, category 2) --

export interface NativeMessage {
  type: string;
  [key: string]: unknown;
}

// -- Conduit-handled methods (category 1) --

export const CONDUIT_METHODS = new Set([
  'extension_connected',
  'agent_connected',
  'ping',
  'pong',
  'warm_pool',
  'query',
  'get_status',
  'set_storage_root',
  'get_chat_history',
  'sw_log',
]);
