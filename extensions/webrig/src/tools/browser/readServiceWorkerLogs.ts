/**
 * read_service_worker_logs — Read the extension's own service worker console output.
 *
 * Returns log entries captured by the logCapture monkey-patch.
 * Unlike read_console_messages (which reads a page tab's console via CDP),
 * this reads the extension service worker's internal logs.
 */

import { capturedLogs } from '../../../../../lib/clients/extension/js/log-capture';
import {
  type ToolDefinition,
  type ToolResult,
  type ToolExecutionContext,
  type AnthropicToolSchema,
  textResult,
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

export const readServiceWorkerLogsTool: ToolDefinition = {
  name: 'read_service_worker_logs',
  description:
    'Read the extension service worker\'s own console output (log, warn, error, info, debug). Useful for debugging the extension itself — connection issues, tool errors, lifecycle events. Unlike read_console_messages which reads a page tab\'s console, this reads the extension\'s internal logs.',
  parameters: {
    level: {
      type: 'string',
      description: 'Filter by log level. If omitted, returns all levels.',
      required: false,
      enum: ['log', 'warn', 'error', 'info', 'debug'],
    },
    limit: {
      type: 'number',
      description: 'Maximum number of entries to return (most recent first). Default: 50.',
      required: false,
    },
    clear: {
      type: 'string',
      description: 'Set to "true" to clear the log buffer after reading.',
      required: false,
    },
  },

  async execute(
    args: Record<string, unknown>,
    _context: ToolExecutionContext,
  ): Promise<ToolResult> {
    const level = args.level as string | undefined;
    const limit = Math.max(1, Math.min((args.limit as number) || 50, 500));
    const shouldClear = args.clear === 'true' || args.clear === true;

    let entries = level
      ? capturedLogs.filter((e) => e.level === level)
      : [...capturedLogs];

    // Most recent first, capped at limit
    entries = entries.slice(-limit).reverse();

    if (shouldClear) {
      capturedLogs.length = 0;
    }

    if (entries.length === 0) {
      return textResult(
        level
          ? `No service worker logs at level "${level}".`
          : 'No service worker logs captured yet.',
      );
    }

    const formatted = entries.map((e) => {
      const ts = new Date(e.timestamp).toISOString().slice(11, 23); // HH:mm:ss.SSS
      return `[${ts}] [${e.level.toUpperCase()}] ${e.args.join(' ')}`;
    });

    return textResult(
      `Service worker logs (${entries.length}${level ? `, level=${level}` : ''}):\n${formatted.join('\n')}`,
    );
  },

  toAnthropicSchema() {
    return buildAnthropicSchema(this);
  },
};

export default readServiceWorkerLogsTool;
