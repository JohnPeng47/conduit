/**
 * Bridge Protocol Types
 *
 * Shared message type definitions for the WebSocket relay protocol.
 * Used by both client-side (agents connecting to host) and
 * extension-side (browser extensions connecting to host).
 */

// -- Registration --

export interface ExtensionConnectedMessage {
  type: 'extension_connected';
  name: string;
  capabilities: string[];
  tools?: string[];
  tool_schemas?: ToolSchema[];
}

export interface AgentConnectedMessage {
  type: 'agent_connected';
  name: string;
}

// -- Tool Execution (host → extension) --

export interface ToolCallMessage {
  type: 'tool_call';
  tool: string;
  args: Record<string, unknown>;
  tool_use_id: string;
  tab_id?: number;
}

export interface ListToolsMessage {
  type: 'list_tools';
}

export interface ListTabGroupsMessage {
  type: 'list_tab_groups';
}

// -- Tool Execution (extension → host) --

export interface ToolResultMessage {
  type: 'tool_result';
  tool_use_id: string;
  tool_name?: string;
  content: string | ToolResultContentBlock[];
  is_error: boolean;
}

export interface ToolListMessage {
  type: 'tool_list';
  tools: string[];
  tool_schemas: ToolSchema[];
}

export interface TabGroupsListMessage {
  type: 'tab_groups_list';
  groups: TabGroupInfo[];
  error?: string;
}

// -- Query Execution (extension → host) --

export interface QueryMessage {
  type: 'query';
  query: string;
  context: string;
  chat_id: string;
  request_id?: string;
}

export interface WarmPoolMessage {
  type: 'warm_pool';
  request_id?: string;
}

export interface GetChatHistoryMessage {
  type: 'get_chat_history';
  chat_id: string;
  request_id?: string;
}

export interface SetStorageRootMessage {
  type: 'set_storage_root';
  path: string;
  request_id?: string;
}

// -- Query Execution (host → extension) --

export interface QueryResponseMessage {
  type: 'query_response';
  response: string;
  agent_id: string;
  chat_id: string;
  request_id?: string;
}

export interface PoolWarmedMessage {
  type: 'pool_warmed';
  status: PoolStatus;
  request_id?: string;
}

export interface ChatHistoryMessage {
  type: 'chat_history';
  chat_id: string;
  entries: ChatHistoryEntry[];
  request_id?: string;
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

// -- Status --

export interface GetStatusMessage {
  type: 'get_status';
  request_id?: string;
}

export interface StatusMessage {
  type: 'status';
  pool: PoolStatus;
  clients: number;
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

export interface TabGroupInfo {
  id: number;
  title: string;
  color: string;
  tabCount: number;
}

export interface PoolStatus {
  pool_size: number;
  warmed: boolean;
  storage_root: string;
  agents: Array<{ id: string; busy: boolean; assigned_to: string | null }>;
}

export interface ChatHistoryEntry {
  timestamp: number;
  query: string;
  context_length: number;
  response: string;
}

// -- Union Types --

export type InboundExtensionMessage =
  | ToolCallMessage
  | ListToolsMessage
  | ListTabGroupsMessage
  | QueryResponseMessage
  | PoolWarmedMessage
  | ChatHistoryMessage
  | StatusMessage
  | PingMessage
  | ErrorMessage;

export type OutboundExtensionMessage =
  | ExtensionConnectedMessage
  | ToolResultMessage
  | ToolListMessage
  | TabGroupsListMessage
  | QueryMessage
  | WarmPoolMessage
  | GetChatHistoryMessage
  | SetStorageRootMessage
  | GetStatusMessage
  | PongMessage;

export type InboundAgentMessage =
  | ToolResultMessage
  | ToolListMessage
  | TabGroupsListMessage
  | ErrorMessage
  | PongMessage;

export type OutboundAgentMessage =
  | AgentConnectedMessage
  | ToolCallMessage
  | ListToolsMessage
  | ListTabGroupsMessage
  | PingMessage;

// -- Constants --

export const DEFAULT_WS_PORT = 8084;
export const DEFAULT_WS_URL = `ws://localhost:${DEFAULT_WS_PORT}`;
