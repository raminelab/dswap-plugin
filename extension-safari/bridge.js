function pushLockState(rawState) {
  const active = Boolean(
    rawState?.sessionLocked &&
      typeof rawState?.lockoutUntil === 'number' &&
      rawState.lockoutUntil > Date.now()
  );
  window.dispatchEvent(
    new CustomEvent('dswap-lock-state', {
      detail: active
        ? { sessionLocked: true, lockedToken: rawState.lockedToken || null }
        : { sessionLocked: false, lockedToken: null }
    })
  );
}

try {
  chrome.storage.local.get('dswapLockout', (data) => {
    pushLockState(data?.dswapLockout || null);
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.dswapLockout) {
      pushLockState(changes.dswapLockout.newValue || null);
    }
  });
} catch (_) {}

window.addEventListener('dswap-token-changed', () => {
  try {
    Promise.resolve(chrome.runtime.sendMessage({ action: 'SESSION_CHANGED' })).catch(() => {});
  } catch (_) {}
});

try {
  Promise.resolve(chrome.runtime.sendMessage({ action: 'SESSION_CHANGED' })).catch(() => {});
} catch (_) {}

window.addEventListener('dswap-invalid-token', () => {
  try {
    Promise.resolve(chrome.runtime.sendMessage({ action: 'INVALID_TOKEN_RETURN_ORIGINAL' })).catch(() => {});
  } catch (_) {}
});

let lastLockNoticeAt = 0;
window.addEventListener('dswap-lock-blocked', (ev) => {
  const now = Date.now();
  if (now - lastLockNoticeAt < 1500) return;
  lastLockNoticeAt = now;
  const reason = ev?.detail?.reason === 'swapped' ? 'swapped' : 'locked';
  try {
    Promise.resolve(chrome.runtime.sendMessage({ action: 'LOCK_ACTION_BLOCKED', reason })).catch(() => {});
  } catch (_) {}
});

// Keep Safari's non-persistent background event page awake while a Discord tab is open
(function startSafariKeepAlive() {
  let port = null;
  let pingTimer = null;
  let reconnectTimer = null;

  function clearTimers() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function connect() {
    clearTimers();
    try {
      port = chrome.runtime.connect({ name: 'dswap-safari-keepalive' });
      port.onDisconnect.addListener(() => {
        port = null;
        clearTimers();
        reconnectTimer = setTimeout(connect, 1500);
      });
      pingTimer = setInterval(() => {
        try {
          port?.postMessage({ type: 'PING' });
        } catch (_) {
          clearTimers();
          reconnectTimer = setTimeout(connect, 1500);
        }
      }, 20000);
    } catch (_) {
      reconnectTimer = setTimeout(connect, 3000);
    }
  }

  connect();
})();
