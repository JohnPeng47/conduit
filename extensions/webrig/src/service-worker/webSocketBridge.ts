/**
 * WebRig WebSocket Bridge
 *
 * Connects to the conduit relay via the shared ConduitExtensionClient.
 * Registers browser automation tools and handles inbound tool calls.
 */

import { ConduitExtensionClient } from '../../../../lib/extension/js/ws-client';
import type { ToolCallMessage } from '../../../../lib/client/js/types';
import { toolRegistry } from '../tools/registry';
import { tabManager } from './tabManager';

const LOG = '[WebRigBridge]';

const client = new ConduitExtensionClient({
  name: 'webrig',
  capabilities: ['tool_call', 'list_tools', 'list_tab_groups'],
  tools: toolRegistry.getAllSchemas(),
});

// -- Handle inbound tool calls --

client.onMessage<ToolCallMessage>('tool_call', async (msg) => {
  const toolName = msg.tool;
  const args = msg.args ?? {};
  const toolUseId = msg.tool_use_id ?? crypto.randomUUID();
  let tabId = msg.tab_id;

  // Auto-detect active tab if none specified
  if (tabId === undefined || tabId === null || tabId === 0) {
    tabId = await resolveActiveTab();
    console.log(`${LOG} Resolved active tab: ${tabId}`);
  }

  console.log(`${LOG} Tool call: ${toolName} (tab=${tabId ?? -1})`, args);

  try {
    const result = await toolRegistry.executeTool({
      toolName,
      args,
      tabId,
      source: 'conduit',
      toolUseId,
    });

    client.send({
      type: 'tool_result',
      tool_use_id: toolUseId,
      tool_name: toolName,
      content: result.content,
      is_error: result.is_error ?? false,
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    client.send({
      type: 'tool_result',
      tool_use_id: toolUseId,
      tool_name: toolName,
      content: errorMessage,
      is_error: true,
    });
  }
});

// -- Handle tab group listing --

client.onMessage('list_tab_groups', async () => {
  try {
    const groups = await tabManager.getAllBrowserGroups();
    client.send({ type: 'tab_groups_list', groups });
  } catch (err) {
    client.send({
      type: 'tab_groups_list',
      groups: [],
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

// -- Tab resolution --

async function resolveActiveTab(): Promise<number | undefined> {
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const tab = tabs.find(
      (t) => t.id !== undefined && t.id !== chrome.tabs.TAB_ID_NONE && !t.url?.startsWith('chrome://'),
    );
    if (tab?.id) return tab.id;
  } catch { /* continue */ }

  try {
    const tabs = await chrome.tabs.query({ active: true });
    const tab = tabs.find(
      (t) => t.id !== undefined && t.id !== chrome.tabs.TAB_ID_NONE && !t.url?.startsWith('chrome://'),
    );
    if (tab?.id) return tab.id;
  } catch { /* continue */ }

  try {
    const tabs = await chrome.tabs.query({});
    const valid = tabs
      .filter((t) => t.id !== undefined && t.id !== chrome.tabs.TAB_ID_NONE && !t.url?.startsWith('chrome://'))
      .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
    if (valid[0]?.id) return valid[0].id;
  } catch { /* give up */ }

  return undefined;
}

// -- Public API --

export const webSocketBridge = client;

export function initWebSocketBridge(): void {
  client.connect();
  console.log(`${LOG} Initialized`);
}

export function reinitWebSocketBridge(): void {
  client.close();
  client.connect();
}

export function closeWebSocketBridge(): void {
  client.close();
}
