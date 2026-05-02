/**
 * Re-exports core protocol types and defines tool-related helper types used by
 * agent clients.
 */

export {
  type ConduitEnvelope,
  type ConduitManifest,
  DEFAULT_WS_PORT,
  DEFAULT_WS_URL,
} from '../../protocol/types';

// -- Tool-specific param/result shapes (convenience types for agents) --

export interface ToolCallParams {
  tool: string;
  args: Record<string, unknown>;
  tool_use_id: string;
  tab_id?: number;
}

export interface ToolResultData {
  tool_use_id: string;
  tool_name?: string;
  content: string | ToolResultContentBlock[];
  is_error: boolean;
}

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
