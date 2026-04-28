/**
 * Conduit Status Popup - displays host status and connected WS clients.
 * Polls the service worker every 2 seconds for updates.
 */

interface ConduitStatus {
  connected: boolean;
  confirmed: boolean;
  wsPort: number | null;
  hostUpSince: number | null;
  reconnectAttempts: number;
  lastError: string | null;
}

interface ConnectionInfo {
  client_id: string;
  name: string;
  is_extension: boolean;
}

const $ = (id: string) => document.getElementById(id)!;

let pollTimer: ReturnType<typeof setInterval> | null = null;

function formatUptime(since: number | null): string {
  if (!since) return '--';
  const seconds = Math.floor((Date.now() - since) / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${m}m`;
}

function updateStatus(data: {
  bridge: ConduitStatus;
  connections?: ConnectionInfo[];
}) {
  const { bridge } = data;
  const connections = data.connections || [];
  const indicator = $('statusIndicator');
  const label = $('statusLabel');

  if (bridge.connected) {
    indicator.className = 'status-indicator connected';
    label.textContent = 'Connected';
  } else if (bridge.reconnectAttempts > 0) {
    indicator.className = 'status-indicator connecting';
    label.textContent = 'Reconnecting...';
  } else {
    indicator.className = 'status-indicator disconnected';
    label.textContent = 'Disconnected';
  }

  $('hostStatus').textContent = bridge.connected ? 'Running' : (bridge.lastError || 'Offline');
  $('hostUptime').textContent = formatUptime(bridge.hostUpSince);
  $('wsPort').textContent = bridge.wsPort ? String(bridge.wsPort) : '--';
  $('reconnectAttempts').textContent = String(bridge.reconnectAttempts);

  // Connections from conduit.py
  $('clientCount').textContent = String(connections.length);
  const clientList = $('clientList');
  if (connections.length === 0) {
    clientList.innerHTML = '<div class="empty">No clients connected</div>';
  } else {
    clientList.innerHTML = connections.map((c) => {
      const typeLabel = c.is_extension ? 'extension' : 'agent';
      return `
        <div class="client-item">
          <div class="client-name">${escHtml(c.name)}</div>
          <div class="client-meta">${typeLabel}</div>
        </div>
      `;
    }).join('');
  }
}

function escHtml(s: string): string {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

function poll() {
  chrome.runtime.sendMessage({ type: 'get_status' }, (response) => {
    if (chrome.runtime.lastError) {
      console.warn('Poll error:', chrome.runtime.lastError.message);
      return;
    }
    if (response) {
      updateStatus(response);
    }
  });
}

$('reconnectBtn').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'reconnect' }, () => {
    setTimeout(poll, 500);
  });
});

poll();
pollTimer = setInterval(poll, 2000);

window.addEventListener('unload', () => {
  if (pollTimer) clearInterval(pollTimer);
});
