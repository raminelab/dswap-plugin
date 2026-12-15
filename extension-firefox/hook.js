(function () {
  if (window.__dswapHookActive) return;
  window.__dswapHookActive = true;

  const origGetItem = Storage.prototype.getItem;
  const origSetItem = Storage.prototype.setItem;
  const origRemoveItem = Storage.prototype.removeItem;
  const origClear = Storage.prototype.clear;

  const SWITCH_ACCOUNTS_SELECTOR =
    '[aria-label*="Switch Accounts" i], [id*="switch-account" i], [role="menuitem"][id*="account-switch" i]';
  const SWITCH_ACCOUNT_CONTAINER_SELECTOR = '[id^="popout_"], [role="menu"], [role="listbox"]';
  const SWITCH_ACCOUNT_ITEM_SELECTOR =
    '[role="menuitem"], [role="button"], button, li, [data-list-item-id], [class*="item_"]';

  const LOGOUT_SELECTOR =
    '[role="menuitem"][id*="logout" i], [data-list-item-id*="logout" i], [data-tab-id*="logout" i], [aria-label*="Log Out" i], [aria-label*="Logout" i]';

  function decodeTokenUserId(rawToken) {
    const clean = rawToken ? String(rawToken).replace(/^"|"$/g, '') : null;
    if (!clean || !clean.includes('.')) return null;
    try {
      const b64 = clean.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
      return atob(b64);
    } catch (_) {
      return null;
    }
  }

  function isAuthenticationCloseCode(code) {
    return code === 4003 || code === 4004;
  }

  let lockState = { sessionLocked: false, lockedToken: null, lockedUserId: null };
  let mainLocalStorage = null;
  let lastToken = null;
  try {
    mainLocalStorage = window.localStorage;
    lastToken = origGetItem.call(mainLocalStorage, 'token');
  } catch (_) {}

  function parseJsonObject(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function getHiddenIds(storage) {
    const hidden = new Set();
    try {
      const activeId = decodeTokenUserId(origGetItem.call(storage, 'token'));
      const customTokens = parseJsonObject(origGetItem.call(storage, 'dswap_tokens'));
      const customUsers = parseJsonObject(origGetItem.call(storage, 'dswap_users'));
      for (const id of Object.keys(customTokens)) {
        if (id && id !== activeId) hidden.add(String(id));
      }
      for (const id of Object.keys(customUsers)) {
        if (id && id !== activeId) hidden.add(String(id));
      }
    } catch (_) {}
    return hidden;
  }

  function filterTokensJson(rawValue, hiddenIds) {
    if (!hiddenIds || hiddenIds.size === 0 || rawValue == null) return rawValue;
    try {
      const parsed = JSON.parse(String(rawValue));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawValue;
      let changed = false;
      for (const id of hiddenIds) {
        if (Object.prototype.hasOwnProperty.call(parsed, id)) {
          delete parsed[id];
          changed = true;
        }
      }
      return changed ? JSON.stringify(parsed) : rawValue;
    } catch (_) {
      return rawValue;
    }
  }

  function filterMultiStoreJson(rawValue, hiddenIds) {
    if (!hiddenIds || hiddenIds.size === 0 || rawValue == null) return rawValue;
    try {
      const parsed = JSON.parse(String(rawValue));
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed?._state?.users)) {
        return rawValue;
      }
      const beforeLen = parsed._state.users.length;
      parsed._state.users = parsed._state.users.filter((u) => !hiddenIds.has(String(u?.id)));
      return parsed._state.users.length !== beforeLen ? JSON.stringify(parsed) : rawValue;
    } catch (_) {
      return rawValue;
    }
  }

  function sanitizeStorageAtBoot() {
    if (!mainLocalStorage) return;
    try {
      const hiddenIds = getHiddenIds(mainLocalStorage);
      if (hiddenIds.size === 0) return;

      const rawTokens = origGetItem.call(mainLocalStorage, 'tokens');
      if (rawTokens != null) {
        const filteredTokens = filterTokensJson(rawTokens, hiddenIds);
        if (filteredTokens !== rawTokens) {
          origSetItem.call(mainLocalStorage, 'tokens', filteredTokens);
        }
      }

      const rawMulti = origGetItem.call(mainLocalStorage, 'MultiAccountStore');
      if (rawMulti != null) {
        const filteredMulti = filterMultiStoreJson(rawMulti, hiddenIds);
        if (filteredMulti !== rawMulti) {
          origSetItem.call(mainLocalStorage, 'MultiAccountStore', filteredMulti);
        }
      }
    } catch (_) {}
  }

  sanitizeStorageAtBoot();

  function hasSwappedSession() {
    if (!mainLocalStorage) return false;
    try {
      const customTokens = parseJsonObject(origGetItem.call(mainLocalStorage, 'dswap_tokens'));
      return Object.keys(customTokens).length > 0;
    } catch (_) {
      return false;
    }
  }

  const invalidTokenCloseHandlers = new WeakMap();
  const origWebSocketAddEventListener = WebSocket.prototype.addEventListener;
  WebSocket.prototype.addEventListener = function (type, listener, options) {
    if (type === 'close' && !invalidTokenCloseHandlers.has(this)) {
      const onClose = (event) => {
        if (isAuthenticationCloseCode(event?.code) && hasSwappedSession()) {
          window.dispatchEvent(new CustomEvent('dswap-invalid-token'));
        }
      };
      invalidTokenCloseHandlers.set(this, onClose);
      origWebSocketAddEventListener.call(this, 'close', onClose);
    }
    return origWebSocketAddEventListener.call(this, type, listener, options);
  };

  function ensureProtectionStyleTag() {
    if (document.getElementById('dswap-lock-style')) return;
    const target = document.head || document.documentElement;
    if (!target) return;
    const style = document.createElement('style');
    style.id = 'dswap-lock-style';
    style.textContent = `
      body.dswap-swapped [id^="popout_"] [aria-label*="Switch Accounts" i],
      body.dswap-swapped [id^="popout_"] [id*="switch-account" i],
      body.dswap-swapped [role="menuitem"][id*="account-switch" i],
      body.dswap-swapped [role="menuitem"][id*="logout" i],
      body.dswap-swapped [data-list-item-id*="logout" i],
      body.dswap-swapped [data-tab-id*="logout" i],
      body.dswap-swapped [aria-label*="Log Out" i],
      body.dswap-swapped [aria-label*="Logout" i],
      body.dswap-locked [id^="popout_"] [aria-label*="Switch Accounts" i],
      body.dswap-locked [id^="popout_"] [id*="switch-account" i],
      body.dswap-locked [role="menuitem"][id*="account-switch" i],
      body.dswap-locked [role="menuitem"][id*="logout" i],
      body.dswap-locked [data-list-item-id*="logout" i],
      body.dswap-locked [data-tab-id*="logout" i],
      body.dswap-locked [aria-label*="Log Out" i],
      body.dswap-locked [aria-label*="Logout" i] {
        display: none !important;
        pointer-events: none !important;
      }
    `;
    target.appendChild(style);
  }

  function syncBodyProtectionClasses() {
    if (!document.body) return;
    document.body.classList.toggle('dswap-locked', Boolean(lockState.sessionLocked));
    document.body.classList.toggle('dswap-swapped', hasSwappedSession());
  }

  function notifyLockBlocked(reason = 'locked') {
    window.dispatchEvent(new CustomEvent('dswap-lock-blocked', { detail: { reason } }));
  }

  function isLogoutUrl(url) {
    return typeof url === 'string' && /\/api\/v\d+\/auth\/logout\b/i.test(url);
  }

  function hideElement(el, kind) {
    if (!(el instanceof HTMLElement)) return;
    el.style.setProperty('display', 'none', 'important');
    el.dataset.dswapHidden = kind;
  }

  function isSwitchAccountsLabel(el) {
    return [el.getAttribute('aria-label'), el.innerText, el.textContent].some((label) =>
      /^switch accounts?$/i.test((label || '').replace(/\s+/g, ' ').trim())
    );
  }

  function findSwitchAccountsElement(target) {
    if (!(target instanceof Element)) return null;
    const explicitMatch = target.closest(SWITCH_ACCOUNTS_SELECTOR);
    if (explicitMatch) return explicitMatch;

    let current = target;
    while (current && current !== document.documentElement) {
      if (current.matches(SWITCH_ACCOUNT_ITEM_SELECTOR) && isSwitchAccountsLabel(current)) {
        return current;
      }
      if (current.matches(SWITCH_ACCOUNT_CONTAINER_SELECTOR)) break;
      current = current.parentElement;
    }
    return null;
  }

  function getSwitchAccountsElements() {
    const elements = new Set(document.querySelectorAll(SWITCH_ACCOUNTS_SELECTOR));
    for (const container of document.querySelectorAll(SWITCH_ACCOUNT_CONTAINER_SELECTOR)) {
      for (const el of container.querySelectorAll(SWITCH_ACCOUNT_ITEM_SELECTOR)) {
        if (isSwitchAccountsLabel(el)) elements.add(el);
      }
    }
    return elements;
  }

  function restoreHiddenItemsByKind(kind) {
    const hidden = document.querySelectorAll(`[data-dswap-hidden="${kind}"]`);
    for (const el of hidden) {
      if (el instanceof HTMLElement) {
        el.style.removeProperty('display');
        delete el.dataset.dswapHidden;
      }
    }
  }

  function applyDomLockVisibility() {
    ensureProtectionStyleTag();
    syncBodyProtectionClasses();

    const switchBlocked = lockState.sessionLocked || hasSwappedSession();
    const logoutBlocked = lockState.sessionLocked || hasSwappedSession();

    if (switchBlocked) {
      for (const el of getSwitchAccountsElements()) {
        hideElement(el, 'switch');
      }
    } else {
      restoreHiddenItemsByKind('switch');
      restoreHiddenItemsByKind('1');
    }

    if (logoutBlocked) {
      for (const el of document.querySelectorAll(LOGOUT_SELECTOR)) {
        hideElement(el, 'logout');
      }
    } else {
      restoreHiddenItemsByKind('logout');
    }
  }

  window.addEventListener('dswap-lock-state', (event) => {
    const detail = event?.detail;
    const lockedToken = detail?.lockedToken || null;
    lockState = {
      sessionLocked: Boolean(detail?.sessionLocked),
      lockedToken,
      lockedUserId: decodeTokenUserId(lockedToken)
    };
    applyDomLockVisibility();
  });

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => applyDomLockVisibility(), { once: true });
    } else {
      applyDomLockVisibility();
    }
  }

  const observer = new MutationObserver(() => {
    if (!lockState.sessionLocked && !hasSwappedSession()) return;
    applyDomLockVisibility();
  });

  observer.observe(document.documentElement || document, {
    childList: true,
    subtree: true
  });

  function isSwitchAccountTarget(target) {
    try {
      return Boolean(findSwitchAccountsElement(target));
    } catch (_) {
      return false;
    }
  }

  function isLogoutTarget(target) {
    if (!(target instanceof Element)) return false;
    try {
      return Boolean(target.closest(LOGOUT_SELECTOR));
    } catch (_) {
      return false;
    }
  }

  function interceptAccountUiEvent(event) {
    const switchBlocked = lockState.sessionLocked || hasSwappedSession();
    const logoutBlocked = lockState.sessionLocked || hasSwappedSession();
    if (!switchBlocked && !logoutBlocked) return;

    const hitSwitch = switchBlocked && isSwitchAccountTarget(event.target);
    const hitLogout = logoutBlocked && isLogoutTarget(event.target);

    if (hitSwitch || hitLogout) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.type === 'click') {
        notifyLockBlocked(lockState.sessionLocked ? 'locked' : 'swapped');
      }
    }
  }

  document.addEventListener('pointerdown', interceptAccountUiEvent, true);
  document.addEventListener('mousedown', interceptAccountUiEvent, true);
  document.addEventListener('click', interceptAccountUiEvent, true);

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      if (lockState.sessionLocked || hasSwappedSession()) {
        const url = typeof input === 'string' ? input : input?.url;
        if (isLogoutUrl(url)) {
          notifyLockBlocked(lockState.sessionLocked ? 'locked' : 'swapped');
          return Promise.reject(new Error('Blocked by Discord Swap protection.'));
        }
      }
      return origFetch.apply(this, arguments);
    };
  }

  const origXhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (_method, url) {
    this.__dswapUrl = url;
    return origXhrOpen.apply(this, arguments);
  };

  const origXhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    if ((lockState.sessionLocked || hasSwappedSession()) && isLogoutUrl(this.__dswapUrl)) {
      notifyLockBlocked(lockState.sessionLocked ? 'locked' : 'swapped');
      throw new Error('Blocked by Discord Swap protection.');
    }
    return origXhrSend.apply(this, arguments);
  };

  Storage.prototype.setItem = function (key, value) {
    const isMainLocal = !mainLocalStorage || this === mainLocalStorage;
    if (isMainLocal && window.__dswapFreezeStorage) {
      if (
        key === 'token' ||
        key === 'tokens' ||
        key === 'MultiAccountStore' ||
        key === 'user_id_cache'
      ) {
        return;
      }
    }

    if ((lockState.sessionLocked || hasSwappedSession()) && key === 'token') {
      const cleanStr = value != null ? String(value).replace(/^"|"$/g, '').trim() : '';
      if (!cleanStr || cleanStr === 'null' || cleanStr === 'undefined') {
        return;
      }
    }
    if (lockState.sessionLocked) {
      if (key === 'token') {
        const nextVal = value != null ? String(value) : null;
        if (lockState.lockedToken && nextVal !== lockState.lockedToken) {
          notifyLockBlocked();
          return;
        }
      }
      if (key === 'user_id_cache') {
        const nextId = value != null ? String(value).replace(/^"|"$/g, '') : null;
        if (lockState.lockedUserId && nextId !== lockState.lockedUserId) {
          return;
        }
      }
    }

    let nextValue = value;
    if (isMainLocal && (key === 'tokens' || key === 'MultiAccountStore')) {
      const hiddenIds = getHiddenIds(this);
      if (hiddenIds.size > 0) {
        nextValue =
          key === 'tokens'
            ? filterTokensJson(value, hiddenIds)
            : filterMultiStoreJson(value, hiddenIds);
      }
    }

    const result = origSetItem.call(this, key, nextValue);
    if (key === 'dswap_tokens') {
      applyDomLockVisibility();
    }
    if (key === 'token') {
      const nextToken = nextValue != null ? String(nextValue) : null;
      if (nextToken !== lastToken) {
        lastToken = nextToken;
        window.dispatchEvent(new CustomEvent('dswap-token-changed'));
      }
    }
    return result;
  };

  // Block Discord from removing the auth token from localStorage
  Storage.prototype.removeItem = function (key) {
    if (key === 'token') {
      return;
    }
    return origRemoveItem.apply(this, arguments);
  };

  // Preserve the auth token and custom backup keys if storage.clear() is called
  Storage.prototype.clear = function () {
    const savedToken = origGetItem.call(this, 'token');
    const savedCustomTokens = origGetItem.call(this, 'dswap_tokens');
    const savedCustomUsers = origGetItem.call(this, 'dswap_users');
    const savedCustomOrder = origGetItem.call(this, 'dswap_tokens_order');
    origClear.apply(this, arguments);
    if (savedToken !== null) {
      origSetItem.call(this, 'token', savedToken);
    }
    if (savedCustomTokens !== null) {
      origSetItem.call(this, 'dswap_tokens', savedCustomTokens);
    }
    if (savedCustomUsers !== null) {
      origSetItem.call(this, 'dswap_users', savedCustomUsers);
    }
    if (savedCustomOrder !== null) {
      origSetItem.call(this, 'dswap_tokens_order', savedCustomOrder);
    }
  };
})();
