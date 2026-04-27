/**
 * Options Page - configure bridge extension ID, storage path, pool size.
 */

const $ = (id: string) => document.getElementById(id) as HTMLInputElement;

function loadSettings(): void {
  chrome.storage.sync.get(
    ['bridgeExtensionId', 'storagePath', 'poolSize'],
    (result) => {
      if (result.bridgeExtensionId) {
        $('bridgeId').value = result.bridgeExtensionId;
      }
      if (result.storagePath) {
        $('storagePath').value = result.storagePath;
      }
      if (result.poolSize) {
        $('poolSize').value = String(result.poolSize);
      }

      checkConnection();
    }
  );
}

function saveSettings(): void {
  const bridgeExtensionId = $('bridgeId').value.trim();
  const storagePath = $('storagePath').value.trim();
  const poolSize = parseInt($('poolSize').value, 10) || 3;

  chrome.storage.sync.set(
    { bridgeExtensionId, storagePath, poolSize },
    () => {
      const status = $('saveStatus');
      status.classList.add('visible');
      setTimeout(() => status.classList.remove('visible'), 2000);

      // If storage path changed, update the native host
      if (storagePath) {
        chrome.runtime.sendMessage(
          { type: 'set_storage_root', path: storagePath },
          () => {
            if (chrome.runtime.lastError) {
              console.warn('Failed to update storage root:', chrome.runtime.lastError.message);
            }
          }
        );
      }

      setTimeout(checkConnection, 500);
    }
  );
}

function checkConnection(): void {
  const dot = $('connDot');
  const label = $('connLabel');
  const bridgeId = $('bridgeId').value.trim();

  if (!bridgeId) {
    dot.className = 'dot';
    label.textContent = 'Not configured';
    return;
  }

  chrome.runtime.sendMessage(
    { type: 'get_bridge_status' },
    (response) => {
      if (chrome.runtime.lastError || !response || response.type === 'error') {
        dot.className = 'dot err';
        label.textContent = response?.message || chrome.runtime.lastError?.message || 'Connection failed';
        return;
      }

      const bridge = response.bridge;
      if (bridge?.connected) {
        dot.className = 'dot ok';
        label.textContent = `Connected (WS port: ${bridge.wsPort || '--'})`;
      } else {
        dot.className = 'dot err';
        label.textContent = bridge?.lastError || 'Disconnected';
      }
    }
  );
}

$('saveBtn').addEventListener('click', saveSettings);
loadSettings();
