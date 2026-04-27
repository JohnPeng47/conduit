/**
 * Conduit Status Popup - displays host status, clients, and message log.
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

interface ClientInfo {
  extensionId: string;
  name: string;
  connectedAt: number;
  lastMessageAt: number;
  lastMessage: string;
  messageCount: number;
}

interface MessageEntry {
  timestamp: number;
  from: string;
  direction: 'client->host' | 'host->client';
  type: string;
  preview: string;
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

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatAgo(ts: number): string {
  const seconds = Math.floor((Date.now() - ts) / 1000);
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

function updateStatus(data: {
  bridge: ConduitStatus;
  clients: ClientInfo[];
  messages: MessageEntry[];
}) {
  const { bridge, clients, messages } = data;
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

  // Clients
  $('clientCount').textContent = String(clients.length);
  const clientList = $('clientList');
  if (clients.length === 0) {
    clientList.innerHTML = '<div class="empty">No clients connected</div>';
  } else {
    clientList.innerHTML = clients.map((c) => `
      <div class="client-item">
        <div>
          <div class="client-name">${escHtml(c.name)}</div>
          <div class="client-meta">${c.messageCount} msgs | last: ${formatAgo(c.lastMessageAt)}</div>
        </div>
        <div class="client-meta">${escHtml(c.lastMessage)}</div>
      </div>
    `).join('');
  }

  // Messages (newest first)
  const msgLog = $('messageLog');
  const sorted = [...messages].sort((a, b) => b.timestamp - a.timestamp);
  if (sorted.length === 0) {
    msgLog.innerHTML = '<div class="empty">No messages yet</div>';
  } else {
    msgLog.innerHTML = sorted.slice(0, 30).map((m) => {
      const dirClass = m.direction === 'client->host' ? 'outgoing' : 'incoming';
      const arrow = m.direction === 'client->host' ? '>' : '<';
      return `
        <div class="msg-item">
          <span class="msg-time">${formatTime(m.timestamp)}</span>
          <span class="msg-direction ${dirClass}">${arrow}</span>
          <span class="msg-type">${escHtml(m.type)}</span>
          <span class="msg-preview">${escHtml(m.from)}</span>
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

// Reconnect button
$('reconnectBtn').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'reconnect' }, () => {
    setTimeout(poll, 500);
  });
});

// Start polling
poll();
pollTimer = setInterval(poll, 2000);

// Stop polling when popup closes
window.addEventListener('unload', () => {
  if (pollTimer) clearInterval(pollTimer);
});
