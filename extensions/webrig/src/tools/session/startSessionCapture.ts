/**
 * start_session_capture — Begin capturing network requests on the active tab.
 *
 * Attaches CDP, reloads the page, and captures all network requests
 * (with full headers and bodies) until stop_session_capture is called.
 */

import { sessionCapture } from './sessionCapture';
import {
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
  type AnthropicToolSchema,
  textResult,
  errorResult,
} from '../registry';

function buildAnthropicSchema(tool: ToolDefinition): AnthropicToolSchema {
  const properties: Record<string, { type: string; description: string; enum?: string[] }> = {};
  const required: string[] = [];
  for (const [key, param] of Object.entries(tool.parameters)) {
    const prop: Record<string, unknown> = {
      type: param.type,
      description: param.description,
    };
    if (param.enum) prop.enum = param.enum;
    properties[key] = prop as { type: string; description: string; enum?: string[] };
    if (param.required) required.push(key);
  }
  return {
    name: tool.name,
    description: tool.description,
    input_schema: { type: 'object', properties, required },
  };
}

export const startSessionCaptureTool: ToolDefinition = {
  name: 'start_session_capture',
  description:
    'Start capturing all network requests on the active tab. Reloads the page to capture initial load requests. All XHR/Fetch requests will have their response bodies captured. Call stop_session_capture to end and retrieve results.',
  parameters: {},

  async execute(
    _args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolResult> {
    if (context.tabId === -1) {
      return errorResult('No active tab found. Open a tab first.');
    }

    try {
      if (sessionCapture.isActive) {
        return errorResult(
          `Session capture already active on tab ${sessionCapture.activeTabId}. ` +
            'Call stop_session_capture first.',
        );
      }

      await sessionCapture.start(context.tabId);

      return textResult(
        `Session capture started on tab ${context.tabId}. ` +
          'Page has been reloaded. All network requests are being captured. ' +
          'Call stop_session_capture when done.',
      );
    } catch (err) {
      return errorResult(
        `Failed to start session capture: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  },

  toAnthropicSchema() {
    return buildAnthropicSchema(this);
  },
};

export default startSessionCaptureTool;
