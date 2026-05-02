/**
 * WebRig WebSocket Bridge
 *
 * Connects to conduit via ConduitExtensionClient.
 * Registers browser automation tools and handles inbound tool calls.
 * All messages use ConduitEnvelope format.
 */

import { ConduitExtensionClient } from '../../../../lib/clients/extension/js/ws-client';
import type { ConduitEnvelope } from '../../../../lib/protocol/types';
import { toolRegistry } from '../tools/registry';
import { tabManager } from './tabManager';

const LOG = '[WebRigBridge]';

const client = new ConduitExtensionClient({
  name: 'webrig',
  forwardLogs: true,
});

// -- Handle inbound tool calls --

client.onMethod('tool_call', async (envelope: ConduitEnvelope) => {
  const params = (envelope.params || {}) as Record<string, unknown>;
  const toolName = (params.tool ?? params.toolName ?? params.tool_name) as string;
  const args = (params.args ?? params.input ?? {}) as Record<string, unknown>;
  const toolUseId = (params.tool_use_id ?? envelope.id) as string;
  let tabId = params.tab_id as number | undefined;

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

    client.respond(envelope, {
      tool_use_id: toolUseId,
      tool_name: toolName,
      content: result.content,
      is_error: result.is_error ?? false,
    });
  } catch (err) {
    client.respondError(envelope, 500, err instanceof Error ? err.message : String(err));
  }
});

// -- Handle tool listing --

client.onMethod('list_tools', (envelope: ConduitEnvelope) => {
  client.respond(envelope, {
    tools: toolRegistry.getAll().map((t) => t.name),
    tool_schemas: toolRegistry.getAllSchemas(),
  });
});

// -- Handle tab group listing --

client.onMethod('list_tab_groups', async (envelope: ConduitEnvelope) => {
  try {
    const groups = await tabManager.getAllBrowserGroups();
    client.respond(envelope, { groups });
  } catch (err) {
    client.respondError(envelope, 500, err instanceof Error ? err.message : String(err));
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
