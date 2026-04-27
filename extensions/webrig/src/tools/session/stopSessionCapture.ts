/**
 * stop_session_capture — Stop capturing and return all captured network data.
 *
 * Fetches response bodies for XHR/Fetch requests, then returns the
 * complete capture as JSON.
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

export const stopSessionCaptureTool: ToolDefinition = {
  name: 'stop_session_capture',
  description:
    'Stop the active session capture and return all captured network requests. ' +
    'Returns JSON with all captured requests including headers, bodies, and response data. ' +
    'XHR/Fetch requests include response bodies. ' +
    'Pass force=true to recover from orphaned captures.',
  parameters: {
    force: {
      type: 'boolean',
      description:
        'Force-stop even if no active session is detected. Use to clean up orphaned captures.',
      required: false,
    },
  },

  async execute(
    args: Record<string, unknown>,
    _context: ToolExecutionContext,
  ): Promise<ToolResult> {
    const force = args.force === true || args.force === 'true';

    try {
      if (!force && !sessionCapture.isActive) {
        return errorResult(
          'No active session capture. Call start_session_capture first. ' +
            'Pass force=true to clean up an orphaned capture.',
        );
      }

      const result = await sessionCapture.stop(force);

      // Filter to only XHR/Fetch for the output (API calls)
      const apiRequests = result.requests.filter(
        (r) => r.resourceType === 'XHR' || r.resourceType === 'Fetch',
      );

      const output = {
        sessionTabId: result.sessionTabId,
        startedAt: new Date(result.startedAt).toISOString(),
        stoppedAt: new Date(result.stoppedAt).toISOString(),
        totalRequests: result.requests.length,
        apiRequests: apiRequests.length,
        requests: apiRequests.map((r) => ({
          url: r.url,
          method: r.method,
          resourceType: r.resourceType,
          requestHeaders: r.requestHeaders,
          requestBody: r.requestBody,
          status: r.status,
          statusText: r.statusText,
          responseHeaders: r.responseHeaders,
          responseBody: r.responseBody,
          responseSize: r.responseSize,
          error: r.error,
        })),
      };

      return textResult(JSON.stringify(output, null, 2));
    } catch (err) {
      return errorResult(
        `Failed to stop session capture: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  },

  toAnthropicSchema() {
    return buildAnthropicSchema(this);
  },
};

export default stopSessionCaptureTool;
