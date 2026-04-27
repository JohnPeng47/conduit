/**
 * Options Page — configure storage path and pool size.
 */

const $ = (id: string) => document.getElementById(id) as HTMLInputElement;

function loadSettings(): void {
  chrome.storage.sync.get(['storagePath', 'poolSize'], (result) => {
    if (result.storagePath) $('storagePath').value = result.storagePath;
    if (result.poolSize) $('poolSize').value = String(result.poolSize);
    checkConnection();
  });
}

function saveSettings(): void {
  const storagePath = $('storagePath').value.trim();
  const poolSize = parseInt($('poolSize').value, 10) || 3;

  chrome.storage.sync.set({ storagePath, poolSize }, () => {
    const status = $('saveStatus');
    status.classList.add('visible');
    setTimeout(() => status.classList.remove('visible'), 2000);

    if (storagePath) {
      chrome.runtime.sendMessage(
        { type: 'set_storage_root', path: storagePath },
        () => { if (chrome.runtime.lastError) { /* ignore */ } }
      );
    }
  });
}

function checkConnection(): void {
  const dot = $('connDot');
  const label = $('connLabel');

  chrome.runtime.sendMessage({ type: 'get_conduit_status' }, (response) => {
    if (chrome.runtime.lastError || !response) {
      dot.className = 'dot err';
      label.textContent = 'Service worker unavailable';
      return;
    }
    if (response.connected) {
      dot.className = 'dot ok';
      label.textContent = `Connected (ws://localhost:${response.port || 8084})`;
    } else {
      dot.className = 'dot err';
      label.textContent = 'Disconnected from relay';
    }
  });
}

$('saveBtn').addEventListener('click', saveSettings);
loadSettings();
