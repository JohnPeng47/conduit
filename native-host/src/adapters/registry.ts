import type { AgentAdapter } from './types';
import { ClaudeAdapter } from './claude';

export const defaultAdapter: AgentAdapter = new ClaudeAdapter();

const adapters = new Map<string, AgentAdapter>([
  [defaultAdapter.id, defaultAdapter],
]);

export function getAgentAdapter(id = defaultAdapter.id): AgentAdapter {
  const adapter = adapters.get(id);
  if (!adapter) {
    throw new Error(`Unknown agent adapter: ${id}`);
  }
  return adapter;
}
