/**
 * Core Bridge Protocol Types
 *
 * ONLY contains types that are part of the generic conduit relay protocol.
 * Extension-specific message types (queries, tab groups, chat history, etc.)
 * belong in each extension's own codebase — the bridge forwards them as
 * opaque JSON without parsing.
 */

// -- Registration --

/** Sent by browser extensions on WS connect to identify themselves. */
export interface ExtensionConnectedMessage {
  type: 'extension_connected';
  /** Unique name for routing (e.g. 'webrig', 'annotation') */
  name: string;
  /** Inbound message types this extension handles */
  capabilities: string[];
  /** Tool names this extension provides (for tool-call routing) */
  tools?: string[];
  /** Full tool schemas (Anthropic format) */
  tool_schemas?: ToolSchema[];
}

/** Sent by agent/CLI clients on WS connect to identify themselves. */
export interface AgentConnectedMessage {
  type: 'agent_connected';
  name: string;
}

// -- Tool Execution (core protocol — routed by host) --

/** Host → Extension: execute a tool */
export interface ToolCallMessage {
  type: 'tool_call';
  tool: string;
  args: Record<string, unknown>;
  tool_use_id: string;
  tab_id?: number;
}

/** Extension → Host → Agent: tool execution result */
export interface ToolResultMessage {
  type: 'tool_result';
  tool_use_id: string;
  tool_name?: string;
  content: string | ToolResultContentBlock[];
  is_error: boolean;
}

/** Host → Extension: request tool list */
export interface ListToolsMessage {
  type: 'list_tools';
}

/** Extension → Host → Agent: tool list response */
export interface ToolListMessage {
  type: 'tool_list';
  tools: string[];
  tool_schemas: ToolSchema[];
}

// -- Heartbeat --

export interface PingMessage {
  type: 'ping';
}

export interface PongMessage {
  type: 'pong';
}

// -- Error --

export interface ErrorMessage {
  type: 'error';
  message: string;
  request_id?: string;
}

// -- Supporting Types --

export interface ToolSchema {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ToolResultContentBlock {
  type: 'text' | 'image';
  text?: string;
  source?: { type: 'base64'; media_type: string; data: string };
}

// -- Constants --

export const DEFAULT_WS_PORT = 8084;
export const DEFAULT_WS_URL = `ws://localhost:${DEFAULT_WS_PORT}`;
