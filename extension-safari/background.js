// Default Cloudflare Worker URL (can be changed anytime from the extension Settings popup)
const DEFAULT_WORKER_URL = 'wss://discord-swap-worker.raminecraft60.workers.dev';
const WORKER_URL_STORAGE_KEY = 'dswapWorkerUrl';
const AUTO_ACCEPT_STORAGE_KEY = 'dswapAutoAccept';
const AUTO_ACCEPT_SWAP_STORAGE_KEY = 'dswapAutoAcceptSwap';
const AUTO_ACCEPT_POSSESS_STORAGE_KEY = 'dswapAutoAcceptPossess';
const BLOCKED_REQUEST_USERS_STORAGE_KEY = 'dswapBlockedRequestUsers';
const BLOCKED_INCOMING_USERS_STORAGE_KEY = 'dswapBlockedIncomingUsers';
const AUTO_REJECT_STORAGE_KEY = 'dswapAutoReject';
const SYNC_STORAGE_KEY = 'dswapSyncConfig';
const SYNC_DEVICE_ID_KEY = 'dswapDeviceId';
const POSSESS_OWNER_STORAGE_KEY = 'dswapPossessOwnerSessions';
const POSSESS_MEMBER_STORAGE_KEY = 'dswapPossessMemberSessions';
let currentWorkerUrl = DEFAULT_WORKER_URL;
let autoAcceptEnabled = false;
let autoAcceptSwapEnabled = false;
let autoAcceptPossessEnabled = false;
let blockedRequestUsers = [];
let autoRejectEnabled = false;
let syncConfig = null; // { code, codeHash, ownerUserId, originToken, lastRev }
let syncDeviceId = null;
let syncWs = null;
let syncPingTimer = null;
let syncReconnectTimer = null;
let syncDevices = [];
let possessOwnerSessions = [];
let possessMemberSessions = [];
let possessWs = null;
let pendingPossessPanic = null;
let possessPingTimer = null;
let possessReconnectTimer = null;
let possessConnectionKey = null;
let initializedPossessRooms = new Set();
let possessInitPromises = new Map();
let possessState = { isOwner: false, isParticipant: false, connected: false, count: 0 };
let isApplyingRemoteSync = false;
let lastAppliedSyncEventId = null;
let pendingSyncSnapshot = null;
let syncDelayTimer = null;
let syncDelaySeq = 0;
let scheduledSyncRev = 0;
let workerUrlLoadPromise = null;
let invalidTokenReturnInProgress = false;

function normalizeWorkerUrl(rawUrl) {
  let trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new Error('Worker URL cannot be empty.');
  }
  if (/^https:\/\//i.test(trimmed)) {
    trimmed = 'wss://' + trimmed.slice('https://'.length);
  } else if (/^http:\/\//i.test(trimmed)) {
    trimmed = 'ws://' + trimmed.slice('http://'.length);
  } else if (!/^[a-z]+:\/\//i.test(trimmed)) {
    trimmed = 'wss://' + trimmed;
  }
  trimmed = trimmed.replace(/\/+$/, '');

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    throw new Error('Invalid Worker URL format.');
  }
  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new Error('Worker URL must use wss://, ws://, https://, or http://.');
  }
  if (!parsed.hostname) {
    throw new Error('Worker URL must include a valid hostname.');
  }
  return trimmed;
}

async function ensureWorkerUrlLoaded() {
  if (!workerUrlLoadPromise) {
    workerUrlLoadPromise = (async () => {
      try {
        const data = await chrome.storage.local.get([
          WORKER_URL_STORAGE_KEY,
          AUTO_ACCEPT_STORAGE_KEY,
          AUTO_ACCEPT_SWAP_STORAGE_KEY,
          AUTO_ACCEPT_POSSESS_STORAGE_KEY,
          BLOCKED_REQUEST_USERS_STORAGE_KEY,
          AUTO_REJECT_STORAGE_KEY,
          SYNC_STORAGE_KEY,
          SYNC_DEVICE_ID_KEY,
          POSSESS_OWNER_STORAGE_KEY,
          POSSESS_MEMBER_STORAGE_KEY,
          BLOCKED_INCOMING_USERS_STORAGE_KEY
        ]);
        const saved = data?.[WORKER_URL_STORAGE_KEY];
        if (typeof saved === 'string' && saved.trim()) {
          currentWorkerUrl = normalizeWorkerUrl(saved);
        } else {
          currentWorkerUrl = DEFAULT_WORKER_URL;
        }
        const legacyAutoAccept = Boolean(data?.[AUTO_ACCEPT_STORAGE_KEY]);
        autoAcceptSwapEnabled = typeof data?.[AUTO_ACCEPT_SWAP_STORAGE_KEY] === 'boolean'
          ? data[AUTO_ACCEPT_SWAP_STORAGE_KEY]
          : legacyAutoAccept;
        autoAcceptPossessEnabled = typeof data?.[AUTO_ACCEPT_POSSESS_STORAGE_KEY] === 'boolean'
          ? data[AUTO_ACCEPT_POSSESS_STORAGE_KEY]
          : legacyAutoAccept;
        autoAcceptEnabled = autoAcceptSwapEnabled && autoAcceptPossessEnabled;
        autoRejectEnabled = !autoAcceptSwapEnabled && !autoAcceptPossessEnabled && Boolean(data?.[AUTO_REJECT_STORAGE_KEY]);
        const savedBlockedUsers = Array.isArray(data?.[BLOCKED_REQUEST_USERS_STORAGE_KEY])
          ? data[BLOCKED_REQUEST_USERS_STORAGE_KEY]
          : data?.[BLOCKED_INCOMING_USERS_STORAGE_KEY];
        blockedRequestUsers = Array.isArray(savedBlockedUsers)
          ? savedBlockedUsers.filter(user =>
              user && /^\d{15,22}$/.test(user.userId) && typeof user.name === 'string'
            ).slice(0, 100)
          : [];
        syncConfig = data?.[SYNC_STORAGE_KEY] && typeof data[SYNC_STORAGE_KEY] === 'object' ? data[SYNC_STORAGE_KEY] : null;
        possessOwnerSessions = Array.isArray(data?.[POSSESS_OWNER_STORAGE_KEY])
          ? data[POSSESS_OWNER_STORAGE_KEY].filter((entry) =>
              entry && /^\d{15,22}$/.test(entry.userId) && /^[a-f0-9]{64}$/i.test(entry.roomId) &&
              /^[a-f0-9]{64}$/i.test(entry.ownerSecret) && /^[a-f0-9]{64}$/i.test(entry.participantSecret)
            )
          : [];
        possessMemberSessions = Array.isArray(data?.[POSSESS_MEMBER_STORAGE_KEY])
          ? data[POSSESS_MEMBER_STORAGE_KEY].filter((entry) =>
              entry && /^\d{15,22}$/.test(entry.userId) && /^[a-f0-9]{64}$/i.test(entry.roomId) &&
              /^[a-f0-9]{64}$/i.test(entry.secret)
            )
          : [];
        if (typeof data?.[SYNC_DEVICE_ID_KEY] === 'string' && data[SYNC_DEVICE_ID_KEY]) {
          syncDeviceId = data[SYNC_DEVICE_ID_KEY];
        } else {
          syncDeviceId = `ext_${Math.random().toString(36).slice(2, 10)}`;
          chrome.storage.local.set({ [SYNC_DEVICE_ID_KEY]: syncDeviceId }).catch(() => {});
        }
        if (syncConfig?.codeHash) {
          ensureSyncConnection().catch(() => {});
        }
      } catch (_) {
        currentWorkerUrl = DEFAULT_WORKER_URL;
        autoAcceptEnabled = false;
        autoAcceptSwapEnabled = false;
        autoAcceptPossessEnabled = false;
        blockedRequestUsers = [];
        autoRejectEnabled = false;
      }
      return currentWorkerUrl;
    })();
  }
  return workerUrlLoadPromise;
}
const SWAP_TIMEOUT_MS = 30000;
const MAX_CHANNEL_CACHE = 20;
const INBOX_PING_INTERVAL_MS = 20000;
const MAX_LOCK_MINUTES = 1440;
const LOCKOUT_STORAGE_KEY = 'dswapLockout';
const LOCKOUT_ALARM_NAME = 'dswap-lockout-end';
const SAFARI_KEEPALIVE_ALARM_NAME = 'dswap-safari-keepalive';
const CUSTOM_TOKENS_KEY = 'dswap_tokens';
const CUSTOM_USERS_KEY = 'dswap_users';
const CUSTOM_TOKENS_ORDER_KEY = 'dswap_tokens_order';

function decodeUserIdFromToken(rawToken) {
  const clean = rawToken ? String(rawToken).replace(/^"|"$/g, '') : null;
  if (!clean || !clean.includes('.')) return null;
  try {
    const b64 = clean.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
    return atob(b64);
  } catch (_) {
    return null;
  }
}

const MODE_COPY = {
  swap: {
    noun: 'Swap request',
    sent: (name) => `Swap request sent to ${name}. Waiting for confirmation (30s timeout)...`,
    modalTitle: (name) => `${name} wants to swap`,
    modalBody: 'Click <strong>Accept</strong> to accept and swap your Discord session with this user.',
    acceptedSender: (name) => `${name} accepted! Swapping Discord session...`,
    acceptedReceiver: 'Swap accepted! Waiting for partner session...',
    completedReceiver: 'Swap completed! Reloading into the swapped session...'
  },
  request_possess: {
    noun: 'Possess request',
    sent: (name) => `Possess request sent to ${name}. Waiting for confirmation (30s timeout)...`,
    modalTitle: (name) => `${name} wants to possess your session`,
    modalBody:
      'Click <strong>Accept</strong> to let this user use your Discord session. Your own session will remain unchanged.',
    acceptedSender: (name) => `${name} accepted! Entering ${name}'s Discord session...`,
    acceptedReceiver: 'Possess request accepted! Sharing your Discord session with partner...',
    completedReceiver: null
  },
  invite_possess: {
    noun: 'Possess invite',
    sent: (name) => `Possess invite sent to ${name}. Waiting for confirmation (30s timeout)...`,
    modalTitle: (name) => `${name} invites you to possess their session`,
    modalBody:
      "Click <strong>Accept</strong> to enter this user's Discord session. Your current session will switch to theirs.",
    acceptedSender: (name) => `${name} accepted! Sharing your Discord session...`,
    acceptedReceiver: 'Possess invite accepted! Waiting for partner session...',
    completedReceiver: 'Possess started! Reloading into partner session...'
  }
};

function getModeCopy(mode) {
  return MODE_COPY[mode] || MODE_COPY.swap;
}

function normalizeSwapMode(mode) {
  if (mode === 'request_possess' || mode === 'possess') return 'request_possess';
  if (mode === 'invite_possess' || mode === 'possess_invite') return 'invite_possess';
  return 'swap';
}

function clampLockMinutes(minutes) {
  const num = Number(minutes);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(MAX_LOCK_MINUTES, Math.floor(num));
}

function formatLockDuration(minutes) {
  if (!minutes) return '';
  if (minutes >= 60 && minutes % 60 === 0) {
    const hrs = minutes / 60;
    return `${hrs} ${hrs === 1 ? 'hour' : 'hours'}`;
  }
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

function doesLockApplyToRole(mode, role) {
  if (mode === 'swap' || mode === 'group_swap') return role === 'sender' || role === 'receiver';
  if (mode === 'request_possess') return role === 'sender';
  if (mode === 'invite_possess') return role === 'receiver';
  return false;
}

let inboxWs = null;
let inboxPingTimer = null;
let inboxConnectingPromise = null;
let inboxConnectingUserId = null;
let groupWs = null;
let groupPingTimer = null;
let groupRoomState = { connected: false, roomCode: null, isHost: false, members: [] };
let myUserId = null;
let myName = 'Discord User';
let activeOutgoingRequest = null; // { reqId, mode, lockMinutes, targetUserId, targetName, ws, timerId }
let lastSwapStatus = null; // { status, message, timestamp }
let lockoutCheckPromise = null;
const targetByChannel = new Map();
const resolvedNameByUserId = new Map();
const pendingIncomingByReqId = new Map();

function stopInboxHeartbeat() {
  if (inboxPingTimer) {
    clearInterval(inboxPingTimer);
    inboxPingTimer = null;
  }
}

function startInboxHeartbeat() {
  stopInboxHeartbeat();
  inboxPingTimer = setInterval(() => {
    if (inboxWs?.readyState === WebSocket.OPEN) {
      try {
        inboxWs.send('PING');
      } catch (_) {}
    } else {
      stopInboxHeartbeat();
    }
  }, INBOX_PING_INTERVAL_MS);
}

function extractDmChannelId(url) {
  const match = url?.match(/discord\.com\/channels\/@me\/(\d+)/);
  return match ? match[1] : null;
}

function cacheChannelTarget(channelId, target) {
  if (!channelId || !target?.targetUserId) return;
  if (targetByChannel.has(channelId)) {
    targetByChannel.delete(channelId);
  } else if (targetByChannel.size >= MAX_CHANNEL_CACHE) {
    const oldestKey = targetByChannel.keys().next().value;
    targetByChannel.delete(oldestKey);
  }
  targetByChannel.set(channelId, target);
}

function clearActiveOutgoingRequest() {
  if (!activeOutgoingRequest) return;
  clearTimeout(activeOutgoingRequest.timerId);
  activeOutgoingRequest = null;
}

function stopGroupHeartbeat() {
  if (groupPingTimer) {
    clearInterval(groupPingTimer);
    groupPingTimer = null;
  }
}

function startGroupHeartbeat() {
  stopGroupHeartbeat();
  groupPingTimer = setInterval(() => {
    if (groupWs?.readyState === WebSocket.OPEN) {
      try {
        groupWs.send('PING');
      } catch (_) {}
    } else {
      stopGroupHeartbeat();
    }
  }, INBOX_PING_INTERVAL_MS);
}

function buildPublicGroupState() {
  return {
    connected: Boolean(groupRoomState.connected && groupWs?.readyState === WebSocket.OPEN),
    roomCode: groupRoomState.roomCode,
    isHost: Boolean(groupRoomState.isHost),
    members: Array.isArray(groupRoomState.members) ? groupRoomState.members : []
  };
}

function broadcastGroupState() {
  try {
    Promise.resolve(
      chrome.runtime.sendMessage({
        action: 'GROUP_STATE_CHANGED',
        groupState: buildPublicGroupState()
      })
    ).catch(() => {});
  } catch (_) {}
}

function resetGroupRoomState() {
  stopGroupHeartbeat();
  if (groupWs) {
    try {
      groupWs.close();
    } catch (_) {}
    groupWs = null;
  }
  groupRoomState = { connected: false, roomCode: null, isHost: false, members: [] };
  broadcastGroupState();
}

function resetSessionState() {
  clearActiveOutgoingRequest();
  stopInboxHeartbeat();
  resetGroupRoomState();
  inboxConnectingPromise = null;
  inboxConnectingUserId = null;
  if (inboxWs) {
    try {
      inboxWs.close();
    } catch (_) {}
    inboxWs = null;
  }
  myUserId = null;
  myName = 'Discord User';
  lastSwapStatus = null;
  targetByChannel.clear();
  pendingIncomingByReqId.clear();
  try {
    chrome.alarms.clear(SAFARI_KEEPALIVE_ALARM_NAME);
  } catch (_) {}
}

async function getRawLockoutRecord() {
  const data = await chrome.storage.local.get(LOCKOUT_STORAGE_KEY);
  return data?.[LOCKOUT_STORAGE_KEY] || null;
}

function buildPublicLockState(record) {
  const now = Date.now();
  if (!record || !record.lockoutUntil || record.lockoutUntil <= now) {
    return { active: false, sessionLocked: false, lockoutUntil: 0 };
  }
  return {
    active: true,
    sessionLocked: Boolean(record.sessionLocked),
    lockoutUntil: record.lockoutUntil
  };
}

function broadcastLockState(record) {
  try {
    Promise.resolve(
      chrome.runtime.sendMessage({
        action: 'LOCK_STATE_CHANGED',
        lockState: buildPublicLockState(record)
      })
    ).catch(() => {});
  } catch (_) {}
}

async function startTimedLockout({ lockMinutes, lockedToken, originalToken, mode }) {
  const mins = clampLockMinutes(lockMinutes);
  if (!mins) return null;

  const existing = await getRawLockoutRecord();
  const nextUntil = Math.max(Date.now() + mins * 60 * 1000, existing?.lockoutUntil || 0);
  const record = {
    lockoutUntil: nextUntil,
    sessionLocked: true,
    lockedToken: lockedToken || null,
    originalToken: originalToken || existing?.originalToken || null,
    mode
  };

  await chrome.storage.local.set({ [LOCKOUT_STORAGE_KEY]: record });
  await chrome.alarms.create(LOCKOUT_ALARM_NAME, { when: nextUntil });
  broadcastLockState(record);
  return record;
}

async function clearLockoutRecord() {
  await chrome.storage.local.remove(LOCKOUT_STORAGE_KEY);
  try {
    await chrome.alarms.clear(LOCKOUT_ALARM_NAME);
  } catch (_) {}
  broadcastLockState(null);
}

async function checkAndHandleLockoutExpiry() {
  if (lockoutCheckPromise) return lockoutCheckPromise;

  lockoutCheckPromise = (async () => {
    const record = await getRawLockoutRecord();
    if (!record) return null;
    if (record.lockoutUntil > Date.now()) {
      return record;
    }

    const wasSessionLocked = Boolean(record.sessionLocked);
    const originalToken = record.originalToken;
    await clearLockoutRecord();

    if (wasSessionLocked && originalToken) {
      try {
        const tab = await getDiscordTab();
        await writeTokenInternal(tab.id, originalToken, {
          restoreFromCustom: true,
          targetUserId: decodeUserIdFromToken(originalToken)
        });
        lastSwapStatus = {
          status: 'info',
          message: 'Timed lockout ended. Returned to your original Discord session.',
          timestamp: Date.now()
        };
        if (!isApplyingRemoteSync) {
          publishSyncEvent({
            action: 'lock_expired',
            lockUntil: 0,
            sessionLocked: false
          });
        }
      } catch (_) {}
    } else {
      notifySwapStatus(
        'info',
        'Cooldown timer finished! You can now send swap and possess requests again.',
        false,
        true
      );
    }
    return null;
  })();

  try {
    return await lockoutCheckPromise;
  } finally {
    lockoutCheckPromise = null;
  }
}

async function forceStopLockout() {
  const record = await checkAndHandleLockoutExpiry();
  if (!record?.sessionLocked) {
    throw new Error('No active session lockout to force stop.');
  }

  const originalToken = record.originalToken;
  let updatedRecord = null;
  if (record.lockoutUntil > Date.now()) {
    updatedRecord = {
      lockoutUntil: record.lockoutUntil,
      sessionLocked: false,
      lockedToken: null,
      originalToken: null,
      mode: record.mode
    };
    await chrome.storage.local.set({ [LOCKOUT_STORAGE_KEY]: updatedRecord });
    await chrome.alarms.create(LOCKOUT_ALARM_NAME, { when: record.lockoutUntil });
    broadcastLockState(updatedRecord);
  } else {
    await clearLockoutRecord();
  }

  if (originalToken) {
    const tab = await getDiscordTab();
    await writeTokenInternal(tab.id, originalToken, {
      restoreFromCustom: true,
      targetUserId: decodeUserIdFromToken(originalToken)
    });
  }

  if (!isApplyingRemoteSync) {
    publishSyncEvent({
      action: 'force_stop',
      lockUntil: updatedRecord?.lockoutUntil || 0,
      sessionLocked: false
    });
  }

  lastSwapStatus = {
    status: 'info',
    message:
      'Force stopped. Returned to your normal session; remaining cooldown still prevents outgoing requests.',
    timestamp: Date.now()
  };
  return buildPublicLockState(updatedRecord);
}

async function goBackFromCustomTokens(target = 'previous') {
  const lockRecord = await checkAndHandleLockoutExpiry();
  if (lockRecord?.sessionLocked) {
    throw new Error('Timed lockout is active. Use Force Stop instead.');
  }

  const restoreTarget = target === 'original' ? 'original' : 'previous';
  const tab = await getDiscordTab();
  const res = await writeTokenInternal(tab.id, null, {
    restoreFromCustom: true,
    restoreTarget
  });
  if (!res?.restored) {
    throw new Error('No saved session found in custom storage.');
  }
  if (restoreTarget === 'original' || res.remainingCustomCount === 0) {
    await clearPossessMemberSessions();
  }

  if (!isApplyingRemoteSync) {
    const isAtOriginal = restoreTarget === 'original' || res.remainingCustomCount === 0;
    publishSyncEvent(
      isAtOriginal
        ? { action: 'back_original', lockUntil: 0, sessionLocked: false }
        : {
            action: 'back_previous',
            targetToken: res.finalToken || null,
            targetUserId: decodeUserIdFromToken(res.finalToken),
            lockUntil: 0,
            sessionLocked: false
          }
    );
  }

  lastSwapStatus = {
    status: 'info',
    message:
      restoreTarget === 'original'
        ? 'Returned to your original Discord session.'
        : 'Returned to your previous Discord session.',
    timestamp: Date.now()
  };
  return { ok: true, hasCustomTokens: res.remainingCustomCount > 0 };
}

async function returnToOriginalAfterInvalidToken() {
  if (invalidTokenReturnInProgress) return;
  invalidTokenReturnInProgress = true;
  try {
    await showStatusToast(
      'Discord rejected the swapped token (Gateway 4004). Returning to your original account...',
      'error'
    );
    await goBackFromCustomTokens('original');
  } catch (err) {
    await showStatusToast(`Failed to return to your original account: ${err.message}`, 'error');
  } finally {
    invalidTokenReturnInProgress = false;
  }
}

async function syncSessionFromTab(tabId) {
  const record = await checkAndHandleLockoutExpiry();
  const session = await readSessionInternal(tabId);

  if (record?.sessionLocked && record.lockedToken && session?.rawToken !== record.lockedToken) {
    await writeTokenInternal(tabId, record.lockedToken);
    return session;
  }

  if (!session?.userId) {
    if (myUserId) resetSessionState();
    return session;
  }

  if (myUserId && session.userId !== myUserId) {
    resetSessionState();
  }

  myUserId = session.userId;
  myName = await resolveOwnDisplayName(tabId, myUserId, session.displayName);
  await ensureWorkerUrlLoaded();

  if (
    syncConfig?.codeHash &&
    syncConfig.ownerUserId &&
    !isApplyingRemoteSync &&
    !syncDelayTimer &&
    !session.hasCustomTokens &&
    !record?.sessionLocked &&
    session.userId !== syncConfig.ownerUserId
  ) {
    await disconnectSyncCodeForDevice({ revoke: false });
    await showStatusToast(
      'Account switched via Discord Account Switcher. Multi-Device Sync disconnected.',
      'info'
    );
  } else if (syncConfig && !session.hasCustomTokens && syncConfig.ownerUserId === session.userId && session.rawToken) {
    if (syncConfig.originToken !== session.rawToken) {
      syncConfig = { ...syncConfig, originToken: session.rawToken };
      chrome.storage.local.set({ [SYNC_STORAGE_KEY]: syncConfig }).catch(() => {});
    }
  }
  await ensureInboxConnection(myUserId);
  await ensurePossessConnection(myUserId, session);
  if (syncConfig?.codeHash) {
    ensureSyncConnection().catch(() => {});
    if (pendingSyncSnapshot && !isApplyingRemoteSync) {
      const pending = pendingSyncSnapshot;
      pendingSyncSnapshot = null;
      applyRemoteSyncState(pending.rev, pending.state, pending.originDeviceId, pending.fromSnapshot).catch(() => {});
    }
  }
  return session;
}

async function resolveOwnDisplayName(tabId, userId, fallbackName) {
  const cached = resolvedNameByUserId.get(userId);
  if (cached) return cached;

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async () => {
        const f = document.createElement('iframe');
        f.style.display = 'none';
        (document.body || document.documentElement).appendChild(f);
        const rawToken = f.contentWindow.localStorage.getItem('token');
        f.remove();
        const cleanToken = rawToken ? rawToken.replace(/^"|"$/g, '') : null;
        if (!cleanToken) return null;
        try {
          const res = await fetch('https://discord.com/api/v9/users/@me', {
            headers: { Authorization: cleanToken }
          });
          if (!res.ok) return null;
          const user = await res.json();
          if (!user) return null;
          const g = typeof user.global_name === 'string' ? user.global_name.trim() : '';
          const u = typeof user.username === 'string' ? user.username.trim() : '';
          if (g && u && g !== u) return `${g} (@${u})`;
          return g || u || null;
        } catch (_) {
          return null;
        }
      }
    });
    if (result) {
      resolvedNameByUserId.set(userId, result);
      return result;
    }
  } catch (_) {}

  return fallbackName || 'Discord User';
}

async function closeInboxIfNoDiscordTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://discord.com/*' });
    if (tabs.length === 0) {
      resetSessionState();
    }
  } catch (_) {}
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCKOUT_ALARM_NAME) {
    checkAndHandleLockoutExpiry().catch(() => {});
  } else if (alarm.name === SAFARI_KEEPALIVE_ALARM_NAME) {
    getDiscordTab()
      .then((tab) => syncSessionFromTab(tab.id))
      .catch(() => {});
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port?.name !== 'dswap-safari-keepalive') return;
  const senderTabId = port.sender?.tab?.id;
  if (senderTabId) {
    syncSessionFromTab(senderTabId).catch(() => {});
  }
  port.onMessage.addListener(() => {
    if (senderTabId && (!inboxWs || inboxWs.readyState !== WebSocket.OPEN)) {
      syncSessionFromTab(senderTabId).catch(() => {});
    }
  });
});

// Clear cached DM targets on full page refresh (Ctrl+R) and keep inbox synced with active Discord account
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading' && !changeInfo.url && tab.url?.includes('discord.com')) {
    targetByChannel.clear();
  }
  if (changeInfo.url && !changeInfo.url.includes('discord.com')) {
    closeInboxIfNoDiscordTabs();
  }
  if (changeInfo.status === 'complete' && tab.url?.includes('discord.com')) {
    setTimeout(() => {
      syncSessionFromTab(tabId).catch(() => {});
    }, 1500);
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.url?.includes('discord.com') && tab.status === 'complete') {
      await syncSessionFromTab(tabId);
    }
  } catch (_) {}
});

// Close inbox WebSocket when all Discord tabs are closed so partner sees offline status immediately
chrome.tabs.onRemoved.addListener(() => {
  closeInboxIfNoDiscordTabs();
});

function getWorkerHttpBase() {
  return currentWorkerUrl.replace(/\/+$/, '').replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
}

async function checkTargetOnlineStatus(targetUserId) {
  if (!targetUserId) return null;
  try {
    await ensureWorkerUrlLoaded();
    const res = await fetch(
      `${getWorkerHttpBase()}/status?room=${encodeURIComponent(targetUserId)}`,
      { cache: 'no-store' }
    );
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) return null;
    const data = await res.json();
    return typeof data?.online === 'boolean' ? data.online : null;
  } catch (_) {
    return null;
  }
}

async function fetchOnlineUsers() {
  await ensureWorkerUrlLoaded();
  const baseUrl = getWorkerHttpBase();
  const endpoint = `${baseUrl}/online`;
  let res;
  try {
    res = await fetch(endpoint, { cache: 'no-store' });
  } catch (err) {
    throw new Error(
      `Cannot reach ${endpoint} (${err?.message || 'Failed to fetch'}). Deploy worker/worker.js with "npx wrangler deploy" or verify Worker URL in Settings.`
    );
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch online users from ${endpoint} (HTTP ${res.status}).`);
  }
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error(
      `Worker at ${baseUrl} does not have /online yet. Please deploy the updated worker/worker.js (npx wrangler deploy).`
    );
  }
  const data = await res.json();
  const users = Array.isArray(data?.users) ? data.users : [];
  return users;
}

async function openDmChannelWithUser(targetUserId, targetName = '') {
  const recipientId = String(targetUserId || '').trim();
  if (!/^\d{15,22}$/.test(recipientId)) {
    throw new Error('Invalid target Discord User ID.');
  }
  if (myUserId && recipientId === myUserId) {
    throw new Error('Cannot open a DM with your own current account.');
  }

  const tab = await getDiscordTab();
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    args: [recipientId],
    func: async (uid) => {
      const f = document.createElement('iframe');
      f.style.display = 'none';
      (document.body || document.documentElement).appendChild(f);
      const rawToken = f.contentWindow.localStorage.getItem('token');
      f.remove();
      const cleanToken = rawToken ? rawToken.replace(/^"|"$/g, '') : null;
      if (!cleanToken) {
        return { ok: false, error: 'Active Discord token not found.' };
      }

      try {
        const res = await fetch('https://discord.com/api/v9/users/@me/channels', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: cleanToken
          },
          body: JSON.stringify({ recipients: [uid] })
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.id) {
          return {
            ok: false,
            error: data?.message || `Failed to create/open DM (HTTP ${res.status}).`
          };
        }

        const recipient = Array.isArray(data.recipients)
          ? data.recipients.find((r) => String(r?.id) === String(uid))
          : null;
        const rg = typeof recipient?.global_name === 'string' ? recipient.global_name.trim() : '';
        const ru = typeof recipient?.username === 'string' ? recipient.username.trim() : '';
        const resolvedName =
          rg && ru && rg !== ru ? `${rg} (@${ru})` : rg || ru || null;

        // Try in-place SPA navigation if DM link is already rendered in sidebar
        const sidebarLink = document.querySelector(`a[href="/channels/@me/${data.id}"]`);
        let navigatedInPlace = false;
        if (sidebarLink instanceof HTMLElement) {
          sidebarLink.click();
          navigatedInPlace = true;
        }

        return {
          ok: true,
          channelId: String(data.id),
          resolvedName,
          navigatedInPlace
        };
      } catch (err) {
        return { ok: false, error: err?.message || 'Network error while opening DM.' };
      }
    }
  });

  if (!result?.ok || !result?.channelId) {
    throw new Error(result?.error || 'Failed to open DM channel.');
  }

  const finalName = result.resolvedName || targetName || 'User';
  cacheChannelTarget(result.channelId, {
    targetUserId: recipientId,
    targetName: finalName
  });

  if (!result.navigatedInPlace) {
    await chrome.tabs.update(tab.id, {
      url: `https://discord.com/channels/@me/${result.channelId}`,
      active: true
    });
  } else {
    await chrome.tabs.update(tab.id, { active: true });
  }

  return {
    ok: true,
    channelId: result.channelId,
    targetUserId: recipientId,
    targetName: finalName
  };
}

async function getDiscordTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.id && active.url?.includes('discord.com')) return active;
  const tabs = await chrome.tabs.query({ url: 'https://discord.com/*' });
  if (!tabs[0]?.id) throw new Error('Discord tab not found.');
  return tabs[0];
}

async function showStatusToast(message, variant = 'info') {
  try {
    const tab = await getDiscordTab();
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [message, variant],
      func: (text, kind) => {
        const existing = document.getElementById('dswap-toast');
        if (existing) existing.remove();

        const borderByVariant = {
          success: '#248046',
          error: '#da373c',
          info: '#5865f2'
        };

        const toast = document.createElement('div');
        toast.id = 'dswap-toast';
        toast.style.cssText = `
          position: fixed; top: 20px; right: 20px; z-index: 999999;
          max-width: 360px; padding: 12px 16px; border-radius: 8px;
          background: #2b2d31; color: #f2f3f5;
          border-left: 4px solid ${borderByVariant[kind] || borderByVariant.info};
          box-shadow: 0 8px 24px rgba(0,0,0,0.45);
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
          font-size: 13px; line-height: 1.4; pointer-events: none;
        `;
        toast.textContent = text;
        (document.body || document.documentElement).appendChild(toast);

        setTimeout(() => {
          toast.remove();
        }, 4500);
      }
    });
  } catch (_) {
    // Ignore if Discord tab is unavailable
  }
}

function notifySwapStatus(status, message, pending, withToast = false) {
  lastSwapStatus = { status, message, timestamp: Date.now() };
  try {
    Promise.resolve(
      chrome.runtime.sendMessage({
        action: 'SWAP_STATUS',
        status,
        message,
        pending
      })
    ).catch(() => {});
  } catch (_) {}

  if (withToast) {
    const variant =
      status === 'accepted'
        ? 'success'
        : status === 'declined' || status === 'timeout' || status === 'error'
          ? 'error'
          : 'info';
    showStatusToast(message, variant);
  }
}

async function readSessionInternal(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const f = document.createElement('iframe');
      f.style.display = 'none';
      (document.body || document.documentElement).appendChild(f);
      const storage = f.contentWindow.localStorage;
      const rawToken = storage.getItem('token');
      const rawUserIdCache = storage.getItem('user_id_cache');
      const rawMultiAccount = storage.getItem('MultiAccountStore');
      const rawCustomTokens = storage.getItem('dswap_tokens');
      f.remove();

      let hasCustomTokens = false;
      if (rawCustomTokens) {
        try {
          const parsedCustom = JSON.parse(rawCustomTokens);
          hasCustomTokens = Boolean(
            parsedCustom && typeof parsedCustom === 'object' && Object.keys(parsedCustom).length > 0
          );
        } catch (_) {}
      }

      const cleanToken = rawToken ? rawToken.replace(/^"|"$/g, '') : null;
      let userId = null;
      if (cleanToken && cleanToken.includes('.')) {
        try {
          userId = atob(cleanToken.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'));
        } catch (_) {}
      }

      let cachedUserId = null;
      if (rawUserIdCache) {
        try {
          const parsedId = JSON.parse(rawUserIdCache);
          cachedUserId = parsedId != null ? String(parsedId) : null;
        } catch (_) {
          cachedUserId = rawUserIdCache.replace(/^"|"$/g, '');
        }
      }

      const lookupId = userId || cachedUserId;
      let username = null;
      if (rawMultiAccount && lookupId) {
        try {
          const store = JSON.parse(rawMultiAccount);
          const users = store?._state?.users;
          if (Array.isArray(users)) {
            const currentUser =
              users.find((u) => String(u?.id) === String(lookupId)) ||
              (cachedUserId ? users.find((u) => String(u?.id) === String(cachedUserId)) : null);
            if (currentUser?.username) {
              username = currentUser.username;
            }
          }
        } catch (_) {}
      }

      const nameEl =
        document.querySelector('[class*="nameTag"] [class*="title"]') ||
        document.querySelector('[aria-label="User Settings"]')?.closest('section')?.querySelector('[class*="text-sm"]');
      const displayName = username || nameEl?.textContent?.trim() || 'Discord User';

      return {
        rawToken,
        userId: userId || cachedUserId,
        displayName,
        hasCustomTokens,
        hookActive: Boolean(window.__dswapHookActive)
      };
    }
  });
  return result;
}

async function detectTargetUserFromChannel(tabId, dmChannelId, selfUserId) {
  if (!dmChannelId) return { targetUserId: null, targetName: null };

  const cached = targetByChannel.get(dmChannelId);
  if (cached?.targetUserId && cached.targetUserId !== selfUserId) {
    // Refresh insertion order for LRU eviction
    cacheChannelTarget(dmChannelId, cached);
    return cached;
  }

  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [dmChannelId, selfUserId],
    func: async (channelId, ownId) => {
      const f = document.createElement('iframe');
      f.style.display = 'none';
      (document.body || document.documentElement).appendChild(f);
      const rawToken = f.contentWindow.localStorage.getItem('token');
      f.remove();

      const cleanToken = rawToken ? rawToken.replace(/^"|"$/g, '') : null;
      if (!cleanToken) return { targetUserId: null, targetName: null };

      try {
        const res = await fetch(`https://discord.com/api/v9/channels/${channelId}`, {
          headers: { Authorization: cleanToken }
        });
        if (!res.ok) return { targetUserId: null, targetName: null };
        const data = await res.json();
        if (data?.type !== 1 || !Array.isArray(data.recipients)) {
          return { targetUserId: null, targetName: null };
        }
        const recipient = data.recipients.find((r) => r?.id && r.id !== ownId);
        if (!recipient) return { targetUserId: null, targetName: null };
        const rg = typeof recipient.global_name === 'string' ? recipient.global_name.trim() : '';
        const ru = typeof recipient.username === 'string' ? recipient.username.trim() : '';
        return {
          targetUserId: recipient.id,
          targetName: rg && ru && rg !== ru ? `${rg} (@${ru})` : rg || ru || 'User'
        };
      } catch (_) {
        return { targetUserId: null, targetName: null };
      }
    }
  });

  if (result?.targetUserId) {
    cacheChannelTarget(dmChannelId, result);
  }
  return result || { targetUserId: null, targetName: null };
}

async function writeTokenInternal(tabId, newToken, tokenOptions = {}) {
  const moveToCustom = Boolean(tokenOptions.moveToCustom);
  const restoreFromCustom = Boolean(tokenOptions.restoreFromCustom);
  const restoreTarget = tokenOptions.restoreTarget === 'original' ? 'original' : 'previous';
  const targetUserId = tokenOptions.targetUserId || null;

  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [
      newToken,
      moveToCustom,
      restoreFromCustom,
      restoreTarget,
      targetUserId,
      CUSTOM_TOKENS_KEY,
      CUSTOM_USERS_KEY,
      CUSTOM_TOKENS_ORDER_KEY
    ],
    func: (
      val,
      shouldMoveToCustom,
      shouldRestoreFromCustom,
      restoreMode,
      preferredId,
      customKey,
      customUsersKey,
      orderKey
    ) => {
      const decodeId = (raw) => {
        const clean = raw ? String(raw).replace(/^"|"$/g, '') : null;
        if (!clean || !clean.includes('.')) return null;
        try {
          const b64 = clean.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
          return atob(b64);
        } catch (_) {
          return null;
        }
      };

      const parseObj = (raw) => {
        try {
          const parsed = JSON.parse(raw || '{}');
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (_) {
          return {};
        }
      };

      const parseOrder = (raw) => {
        try {
          const parsed = JSON.parse(raw || '[]');
          return Array.isArray(parsed) ? parsed.map(String) : [];
        } catch (_) {
          return [];
        }
      };

      const parseMultiStore = (raw) => {
        try {
          const parsed = JSON.parse(raw || 'null');
          if (parsed && typeof parsed === 'object' && Array.isArray(parsed?._state?.users)) {
            return parsed;
          }
        } catch (_) {}
        return null;
      };

      const f = document.createElement('iframe');
      f.style.display = 'none';
      (document.body || document.documentElement).appendChild(f);
      const storage = f.contentWindow.localStorage;

      const oldRawToken = storage.getItem('token');
      const oldCleanToken = oldRawToken ? oldRawToken.replace(/^"|"$/g, '') : null;
      const oldUserId = decodeId(oldRawToken);
      const tokensObj = parseObj(storage.getItem('tokens'));
      const customObj = parseObj(storage.getItem(customKey));
      const customUsersObj = parseObj(storage.getItem(customUsersKey));
      const multiStore = parseMultiStore(storage.getItem('MultiAccountStore'));
      let orderArr = parseOrder(storage.getItem(orderKey));

      const moveUserOutOfMultiStore = (uid) => {
        if (!uid || !multiStore?._state?.users) return;
        const idx = multiStore._state.users.findIndex((u) => String(u?.id) === uid);
        if (idx !== -1) {
          customUsersObj[uid] = multiStore._state.users[idx];
          multiStore._state.users.splice(idx, 1);
        }
      };

      const removeUserFromMultiStore = (uid) => {
        if (!uid || !multiStore?._state?.users) return;
        multiStore._state.users = multiStore._state.users.filter((u) => String(u?.id) !== uid);
      };

      const restoreUserToMultiStore = (uid) => {
        if (!uid || !multiStore?._state?.users) return;
        const savedUser = customUsersObj[uid];
        if (!savedUser) return;
        removeUserFromMultiStore(uid);
        multiStore._state.users.push(savedUser);
        delete customUsersObj[uid];
      };

      let finalTokenToWrite = val;
      let restored = false;

      if (shouldMoveToCustom) {
        const newUserId = decodeId(val);
        if (newUserId && customObj[newUserId]) {
          tokensObj[newUserId] = customObj[newUserId];
          delete customObj[newUserId];
          restoreUserToMultiStore(newUserId);
          orderArr = orderArr.filter((id) => id !== newUserId);
          if (oldUserId && oldUserId !== newUserId) {
            delete tokensObj[oldUserId];
            removeUserFromMultiStore(oldUserId);
          }
        } else if (oldUserId && oldCleanToken && oldUserId !== newUserId) {
          customObj[oldUserId] = tokensObj[oldUserId] || oldCleanToken;
          delete tokensObj[oldUserId];
          moveUserOutOfMultiStore(oldUserId);
          orderArr = orderArr.filter((id) => id !== oldUserId);
          orderArr.push(oldUserId);
        }
      } else if (shouldRestoreFromCustom) {
        const keys = Object.keys(customObj);
        let chosenId = preferredId && customObj[preferredId] ? preferredId : null;
        if (!chosenId && restoreMode === 'original') {
          for (let i = 0; i < orderArr.length; i++) {
            if (customObj[orderArr[i]]) {
              chosenId = orderArr[i];
              break;
            }
          }
          if (!chosenId && keys.length > 0) {
            chosenId = keys[0];
          }
        } else if (!chosenId) {
          for (let i = orderArr.length - 1; i >= 0; i--) {
            if (customObj[orderArr[i]]) {
              chosenId = orderArr[i];
              break;
            }
          }
          if (!chosenId && keys.length > 0) {
            chosenId = keys[keys.length - 1];
          }
        }

        if (chosenId && customObj[chosenId]) {
          const restoredClean = customObj[chosenId];
          tokensObj[chosenId] = restoredClean;
          delete customObj[chosenId];
          restoreUserToMultiStore(chosenId);

          if (restoreMode === 'original') {
            for (const otherId of Object.keys(customObj)) {
              delete customObj[otherId];
              delete customUsersObj[otherId];
              delete tokensObj[otherId];
              removeUserFromMultiStore(otherId);
            }
            orderArr = [];
          } else {
            orderArr = orderArr.filter((id) => id !== chosenId);
          }

          if (oldUserId && oldUserId !== chosenId) {
            delete tokensObj[oldUserId];
            removeUserFromMultiStore(oldUserId);
          }
          if (!finalTokenToWrite) {
            finalTokenToWrite = JSON.stringify(restoredClean);
          }
          restored = true;
        } else if (finalTokenToWrite) {
          const fallbackId = decodeId(finalTokenToWrite);
          if (fallbackId) {
            tokensObj[fallbackId] = String(finalTokenToWrite).replace(/^"|"$/g, '');
            restoreUserToMultiStore(fallbackId);
            if (oldUserId && oldUserId !== fallbackId) {
              delete tokensObj[oldUserId];
              removeUserFromMultiStore(oldUserId);
            }
          }
          restored = true;
        }
      }

      if (shouldMoveToCustom || shouldRestoreFromCustom) {
        storage.setItem('tokens', JSON.stringify(tokensObj));
        if (multiStore) {
          storage.setItem('MultiAccountStore', JSON.stringify(multiStore));
        }

        const remainingKeys = Object.keys(customObj);
        if (remainingKeys.length > 0) {
          storage.setItem(customKey, JSON.stringify(customObj));
          storage.setItem(orderKey, JSON.stringify(orderArr));
        } else {
          storage.removeItem(customKey);
          storage.removeItem(orderKey);
        }

        if (Object.keys(customUsersObj).length > 0) {
          storage.setItem(customUsersKey, JSON.stringify(customUsersObj));
        } else {
          storage.removeItem(customUsersKey);
        }
      }

      if (finalTokenToWrite) {
        const cleanFinal = String(finalTokenToWrite).trim();
        storage.setItem('token', cleanFinal.startsWith('"') ? cleanFinal : JSON.stringify(cleanFinal));
        const finalId = decodeId(cleanFinal);
        if (finalId) {
          storage.setItem('user_id_cache', JSON.stringify(finalId));
        }
      }
      if (shouldMoveToCustom || restored) {
        window.__dswapFreezeStorage = true;
      }
      f.remove();

      return {
        restored,
        remainingCustomCount: Object.keys(customObj).length,
        finalToken: finalTokenToWrite
      };
    }
  });

  if (restoreFromCustom && !result?.restored) {
    return result;
  }

  // Close old WebSocket and clear all in-memory state before reloading
  resetSessionState();
  await chrome.tabs.reload(tabId);
  return result;
}

async function showAcceptanceModal(reqId, fromName, mode = 'swap', lockMinutes = 0) {
  const tab = await getDiscordTab();
  const copy = getModeCopy(mode);
  const titleText = copy.modalTitle(fromName);
  const bodyHtml = copy.modalBody;
  const notificationSoundUrl = chrome.runtime.getURL('discord-notification.mp3');
  const mins = clampLockMinutes(lockMinutes);
  let lockNotice = '';
  if (mins > 0) {
    const label = formatLockDuration(mins);
    lockNotice = doesLockApplyToRole(mode, 'receiver')
      ? `Timed Lockout (${label}): you will be locked from outgoing requests and Discord Switch Accounts until the timer ends or you Force Stop.`
      : `Requester Timed Lockout (${label}): only the requester is locked.`;
  }

  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [
      reqId,
      fromName,
      mode,
      titleText,
      bodyHtml,
      lockNotice,
      Math.floor(SWAP_TIMEOUT_MS / 1000),
      notificationSoundUrl
    ],
    func: (
      id,
      senderName,
      reqMode,
      modalTitleText,
      modalBodyHtml,
      modalLockNotice,
      timeoutSeconds,
      soundUrl
    ) => {
      const existing = document.getElementById('dswap-acceptance-modal');
      if (existing) existing.remove();

      const overlay = document.createElement('div');
      overlay.id = 'dswap-acceptance-modal';
      overlay.dataset.reqId = id;
      overlay.style.cssText = `
        position: fixed; inset: 0; z-index: 999999;
        background: rgba(0, 0, 0, 0.78); backdrop-filter: blur(4px);
        display: flex; align-items: center; justify-content: center;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      `;

      const card = document.createElement('div');
      card.style.cssText = `
        width: 420px; max-width: 90vw; background: #313338; color: #dbdee1;
        border-radius: 12px; box-shadow: 0 16px 48px rgba(0,0,0,0.6);
        overflow: hidden; border: 1px solid #3f4147;
      `;
      card.innerHTML = `
        <div style="padding: 20px 24px 12px; border-bottom: 1px solid #3f4147;">
          <div style="display: flex; align-items: center; justify-content: space-between;">
            <div style="font-size: 11px; text-transform: uppercase; color: #949ba4; font-weight: 700;">
              Discord Swap
            </div>
            <div id="dswap-modal-timer" style="font-size: 11px; color: #f0b232; font-weight: 600;"></div>
          </div>
          <div id="dswap-modal-title" style="font-size: 18px; font-weight: 700; color: #fff; margin-top: 4px;"></div>
        </div>
        <div style="padding: 20px 24px; font-size: 14px; line-height: 1.5; background: #2b2d31;">
          <div id="dswap-modal-body"></div>
          <div id="dswap-modal-lock" style="display: none; margin-top: 12px; padding: 10px 12px; border-radius: 6px; background: #1e1f22; border-left: 3px solid #f0b232; color: #f0b232; font-size: 12px; line-height: 1.4;"></div>
        </div>
        <div style="padding: 16px 24px; display: flex; justify-content: flex-end; gap: 10px; background: #2b2d31; border-top: 1px solid #3f4147;">
          <button id="dswap-decline-btn" style="padding: 10px 18px; border: none; border-radius: 6px; background: #da373c; color: #fff; font-weight: 600; cursor: pointer;">
            Decline
          </button>
          <button id="dswap-accept-btn" style="padding: 10px 18px; border: none; border-radius: 6px; background: #248046; color: #fff; font-weight: 600; cursor: pointer;">
            Accept
          </button>
        </div>
      `;

      card.querySelector('#dswap-modal-title').textContent = modalTitleText;
      card.querySelector('#dswap-modal-body').innerHTML = modalBodyHtml;
      if (modalLockNotice) {
        const lockEl = card.querySelector('#dswap-modal-lock');
        lockEl.textContent = modalLockNotice;
        lockEl.style.display = 'block';
      }

      const timerEl = card.querySelector('#dswap-modal-timer');
      let remaining = timeoutSeconds;
      timerEl.textContent = `Expires in ${remaining}s`;

      overlay.appendChild(card);
      document.body.appendChild(overlay);

      const notificationSound = new Audio(soundUrl);
      notificationSound.volume = 0.7;
      notificationSound.play().catch(() => {
        console.warn('[DiscordSwap] Incoming notification sound was blocked by browser autoplay policy.');
      });

      const countdownId = setInterval(() => {
        if (!document.contains(overlay)) {
          clearInterval(countdownId);
          return;
        }
        remaining -= 1;
        if (remaining <= 0) {
          clearInterval(countdownId);
          overlay.remove();
          chrome.runtime.sendMessage({
            action: 'SWAP_MODAL_EXPIRED',
            reqId: id,
            mode: reqMode,
            fromName: senderName
          });
          return;
        }
        timerEl.textContent = `Expires in ${remaining}s`;
      }, 1000);

      card.querySelector('#dswap-decline-btn').addEventListener('click', () => {
        clearInterval(countdownId);
        overlay.remove();
        chrome.runtime.sendMessage({ action: 'SWAP_DECLINED', reqId: id, mode: reqMode });
      });

      card.querySelector('#dswap-accept-btn').addEventListener('click', () => {
        clearInterval(countdownId);
        overlay.remove();
        chrome.runtime.sendMessage({ action: 'SWAP_ACCEPTED', reqId: id, mode: reqMode });
      });
    }
  });
}

async function closeAcceptanceModal(reqId) {
  try {
    const tab = await getDiscordTab();
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [reqId],
      func: (id) => {
        const modal = document.getElementById('dswap-acceptance-modal');
        if (modal && modal.dataset.reqId === id) {
          modal.remove();
          return true;
        }
        return false;
      }
    });
    return Boolean(result);
  } catch (_) {
    return false;
  }
}

async function ensureInboxConnection(userId) {
  if (!userId) return false;
  await ensureWorkerUrlLoaded();
  if (inboxWs && inboxWs.readyState === WebSocket.OPEN && myUserId === userId) {
    if (myName && myName !== 'Discord User') {
      try {
        inboxWs.send(JSON.stringify({ type: 'PRESENCE_UPDATE', name: myName }));
      } catch (_) {}
    }
    return true;
  }
  if (inboxConnectingPromise && inboxConnectingUserId === userId) {
    return inboxConnectingPromise;
  }

  inboxConnectingUserId = userId;
  inboxConnectingPromise = new Promise((resolve, reject) => {
    stopInboxHeartbeat();
    if (inboxWs) {
      try {
        inboxWs.close();
      } catch (_) {}
      inboxWs = null;
    }

    const base = currentWorkerUrl.replace(/\/+$/, '');
    const safeName = myName || 'Discord User';
    const socket = new WebSocket(
      `${base}/ws?room=${encodeURIComponent(userId)}&role=inbox&name=${encodeURIComponent(safeName)}`
    );

    socket.onopen = () => {
      if (inboxConnectingUserId === userId) {
        inboxConnectingPromise = null;
        inboxConnectingUserId = null;
      }
      inboxWs = socket;
      myUserId = userId;
      startInboxHeartbeat();
      try {
        chrome.alarms.create(SAFARI_KEEPALIVE_ALARM_NAME, { periodInMinutes: 1 });
      } catch (_) {}
      resolve(true);
    };

    socket.onerror = () => {
      if (inboxConnectingUserId === userId) {
        inboxConnectingPromise = null;
        inboxConnectingUserId = null;
      }
      reject(new Error(`Failed to connect to Worker (${base}). Check Worker URL in Settings.`));
    };

    socket.onclose = () => {
      if (inboxConnectingUserId === userId) {
        inboxConnectingPromise = null;
        inboxConnectingUserId = null;
      }
      if (inboxWs === socket) {
        inboxWs = null;
        stopInboxHeartbeat();
      }
    };

    socket.onmessage = async (event) => {
      if (event.data === 'PONG') return;
      try {
        const data = JSON.parse(event.data);
        const mode = normalizeSwapMode(data.mode);
        const copy = getModeCopy(mode);
        const lockMinutes = clampLockMinutes(data.lockMinutes);

        if (data.type === 'SWAP_REQUEST') {
          await ensureWorkerUrlLoaded();
          const senderName = data.fromName || 'Someone';
          const senderId = typeof data.fromUserId === 'string' ? data.fromUserId : '';
          if (blockedRequestUsers.some(user => user.userId === senderId)) {
            pendingIncomingByReqId.delete(data.reqId);
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'SWAP_DECLINE', reqId: data.reqId, mode }));
            }
            await showStatusToast(`Blocked request from ${senderName} was automatically declined.`, 'info');
            return;
          }
          const lockRecord = await checkAndHandleLockoutExpiry();
          if (lockRecord?.sessionLocked) {
            if (autoRejectEnabled && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'SWAP_DECLINE', reqId: data.reqId, mode }));
            }
            return;
          }
          if (autoRejectEnabled) {
            pendingIncomingByReqId.delete(data.reqId);
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'SWAP_DECLINE', reqId: data.reqId, mode }));
            }
            await showStatusToast(`Auto-rejected ${copy.noun.toLowerCase()} from ${senderName}.`, 'info');
            return;
          }

          pendingIncomingByReqId.set(data.reqId, {
            fromName: senderName,
            mode,
            lockMinutes,
            originalToken: null,
            possessSession: normalizePossessSession(data.possessSession)
          });

          const shouldAutoAccept = mode === 'swap'
            ? autoAcceptSwapEnabled
            : autoAcceptPossessEnabled;
          if (shouldAutoAccept) {
            await acceptIncomingSwapRequest(data.reqId, mode, { auto: true, senderName });
            return;
          }

          await showAcceptanceModal(data.reqId, senderName, mode, lockMinutes);
        } else if (data.type === 'SWAP_HANDLED_ELSEWHERE') {
          pendingIncomingByReqId.delete(data.reqId);
          await closeAcceptanceModal(data.reqId);
        } else if (data.type === 'SWAP_CANCEL') {
          const incoming = pendingIncomingByReqId.get(data.reqId);
          pendingIncomingByReqId.delete(data.reqId);
          const closed = await closeAcceptanceModal(data.reqId);
          if (closed || incoming) {
            const reqCopy = getModeCopy(incoming?.mode || mode);
            const senderName = incoming?.fromName || data.fromName || 'Partner';
            const msg =
              data.reason === 'timeout'
                ? `${reqCopy.noun} from ${senderName} timed out (no response within 30s).`
                : `${reqCopy.noun} from ${senderName} was canceled.`;
            await showStatusToast(msg, 'error');
          }
        } else if (data.type === 'SWAP_COUNTER' && data.token) {
          const incoming = pendingIncomingByReqId.get(data.reqId);
          pendingIncomingByReqId.delete(data.reqId);
          const tab = await getDiscordTab();
          const finalMode = incoming?.mode || mode;
          const finalLockMinutes = clampLockMinutes(incoming?.lockMinutes ?? lockMinutes);
          const finalCopy = getModeCopy(finalMode);

          let originalToken = incoming?.originalToken || null;
          if (!originalToken) {
            const currentSession = await readSessionInternal(tab.id);
            originalToken = currentSession?.rawToken || null;
          }

          if (finalLockMinutes > 0 && doesLockApplyToRole(finalMode, 'receiver')) {
            await startTimedLockout({
              lockMinutes: finalLockMinutes,
              lockedToken: data.token,
              originalToken,
              mode: finalMode
            });
          }

          if (finalCopy.completedReceiver) {
            await showStatusToast(finalCopy.completedReceiver, 'success');
          }
          const enteredTargetId = decodeUserIdFromToken(data.token);
          const possessSession = normalizePossessSession(data.possessSession) || incoming?.possessSession;
          if (possessSession && enteredTargetId) {
            await savePossessMemberSession(enteredTargetId, possessSession);
          }
          const lockEnd =
            finalLockMinutes > 0 && doesLockApplyToRole(finalMode, 'receiver')
              ? Date.now() + finalLockMinutes * 60000
              : 0;
          await writeTokenInternal(tab.id, data.token, { moveToCustom: true });
          if (!isApplyingRemoteSync) {
            publishSyncEvent({
              action: 'enter',
              targetToken: data.token,
              targetUserId: enteredTargetId,
              lockUntil: lockEnd,
              sessionLocked: lockEnd > 0,
              swapMode: finalMode
            });
          }
        }
      } catch (err) {
        console.error('[Discord Swap Inbox]', err);
      }
    };
  });

  return inboxConnectingPromise;
}

function normalizeRoomCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

async function joinGroupRoom(rawCode, isHost = false) {
  const lockRecord = await checkAndHandleLockoutExpiry();
  if (lockRecord && lockRecord.lockoutUntil > Date.now()) {
    throw new Error('Timed lockout/cooldown is active. Please wait until the timer expires.');
  }

  const tab = await getDiscordTab();
  const session = await syncSessionFromTab(tab.id);
  if (!session?.userId) {
    throw new Error('Open a logged-in Discord tab first.');
  }

  const roomCode = normalizeRoomCode(rawCode);
  if (roomCode.length < 3) {
    throw new Error('Room code must be at least 3 characters (letters/numbers).');
  }

  resetGroupRoomState();
  await ensureWorkerUrlLoaded();

  return new Promise((resolve, reject) => {
    const base = currentWorkerUrl.replace(/\/+$/, '');
    const socket = new WebSocket(
      `${base}/ws?room=${encodeURIComponent(`group:${roomCode}`)}&role=group`
    );
    let settled = false;

    socket.onopen = () => {
      groupWs = socket;
      groupRoomState = {
        connected: true,
        roomCode,
        isHost: Boolean(isHost),
        members: [{ userId: myUserId, name: myName, isHost: Boolean(isHost) }]
      };
      startGroupHeartbeat();
      socket.send(
        JSON.stringify({
          type: 'GROUP_JOIN',
          userId: myUserId,
          name: myName,
          isHost: Boolean(isHost)
        })
      );
      broadcastGroupState();
      settled = true;
      resolve(buildPublicGroupState());
    };

    socket.onerror = () => {
      if (groupWs === socket) {
        resetGroupRoomState();
      }
      if (!settled) {
        settled = true;
        reject(new Error('Failed to connect to group room.'));
      }
    };

    socket.onclose = () => {
      if (groupWs === socket) {
        groupWs = null;
        stopGroupHeartbeat();
        groupRoomState = { connected: false, roomCode: null, isHost: false, members: [] };
        broadcastGroupState();
      }
    };

    socket.onmessage = async (event) => {
      if (event.data === 'PONG') return;
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'GROUP_STATE' && Array.isArray(data.members)) {
          const self = data.members.find((m) => String(m.userId) === String(myUserId));
          groupRoomState = {
            connected: true,
            roomCode,
            isHost: Boolean(self?.isHost),
            members: data.members
          };
          broadcastGroupState();
        } else if (data.type === 'GROUP_ERROR') {
          const msg = data.message || 'Group swap error.';
          notifySwapStatus('error', msg, false, true);
        } else if (data.type === 'GROUP_COLLECT_TOKENS') {
          try {
            const currentTab = await getDiscordTab();
            const currentSession = await readSessionInternal(currentTab.id);
            if (!currentSession?.rawToken) {
              throw new Error('Could not read the current Discord session.');
            }
            if (!currentSession.userId) {
              throw new Error('Could not identify the current Discord session.');
            }
            const ownerSession = await getOrCreatePossessOwnerSession(currentSession.userId);
            await ensurePossessConnection(currentSession.userId, currentSession);
            if (socket.readyState !== WebSocket.OPEN) return;
            socket.send(
              JSON.stringify({
                type: 'GROUP_SUBMIT_TOKEN',
                roundId: data.roundId,
                token: currentSession.rawToken,
                possessSession: { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
              })
            );
            await showStatusToast(
              `Group swap started by ${data.hostName || 'Host'}! Shuffling sessions...`,
              'info'
            );
          } catch {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(
                JSON.stringify({
                  type: 'GROUP_TOKEN_ERROR',
                  roundId: data.roundId,
                  message: 'A participant could not read their current Discord session.'
                })
              );
            }
          }
        } else if (data.type === 'GROUP_ASSIGNMENT' && data.token) {
          const currentTab = await getDiscordTab();
          const currentSession = await readSessionInternal(currentTab.id);
          const originalToken = currentSession?.rawToken || null;
          const lockMinutes = clampLockMinutes(data.lockMinutes);
          const enteredTargetId = decodeUserIdFromToken(data.token);
          const possessSession = normalizePossessSession(data.possessSession);
          if (possessSession && enteredTargetId) {
            await savePossessMemberSession(enteredTargetId, possessSession);
          }

          if (lockMinutes > 0) {
            await startTimedLockout({
              lockMinutes,
              lockedToken: data.token,
              originalToken,
              mode: 'group_swap'
            });
          }

          const partnerName = data.fromName || 'a group member';
          resetGroupRoomState();
          await showStatusToast(`Group swap! Entering ${partnerName}'s session...`, 'success');
          await writeTokenInternal(currentTab.id, data.token, { moveToCustom: true });
          if (!isApplyingRemoteSync) {
            publishSyncEvent({
              action: 'enter',
              targetToken: data.token,
              targetUserId: enteredTargetId,
              lockUntil: lockMinutes > 0 ? Date.now() + lockMinutes * 60000 : 0,
              sessionLocked: lockMinutes > 0,
              swapMode: 'group_swap'
            });
          }
          lastSwapStatus = {
            status: 'accepted',
            message: `Group swap completed! Entered ${partnerName}'s session.`,
            timestamp: Date.now()
          };
        }
      } catch (err) {
        console.error('[Discord Swap Group]', err);
      }
    };
  });
}

async function startGroupSwap(lockMinutes = 0) {
  const lockRecord = await checkAndHandleLockoutExpiry();
  if (lockRecord && lockRecord.lockoutUntil > Date.now()) {
    throw new Error('Timed lockout/cooldown is active. Please wait until the timer expires.');
  }
  if (!groupWs || groupWs.readyState !== WebSocket.OPEN || !groupRoomState.connected) {
    throw new Error('Not connected to a group room.');
  }
  if (!groupRoomState.isHost) {
    throw new Error('Only the room host can start the random swap.');
  }
  if ((groupRoomState.members || []).length < 2) {
    throw new Error('Need at least 2 members in the room to start.');
  }

  groupWs.send(
    JSON.stringify({
      type: 'GROUP_START_SWAP',
      lockMinutes: clampLockMinutes(lockMinutes)
    })
  );
}

async function sendSwapRequestToTarget(
  targetUserId,
  targetName,
  senderName,
  mode = 'swap',
  lockMinutes = 0
) {
  const safeMode = MODE_COPY[mode] ? mode : 'swap';
  const safeLockMinutes = clampLockMinutes(lockMinutes);
  const copy = getModeCopy(safeMode);

  const lockRecord = await checkAndHandleLockoutExpiry();
  if (lockRecord && lockRecord.lockoutUntil > Date.now()) {
    throw new Error('Timed lockout/cooldown is active. Please wait until the timer expires.');
  }

  if (!targetUserId || targetUserId === myUserId) {
    throw new Error('Cannot send a request to your own account.');
  }
  if (activeOutgoingRequest) {
    throw new Error('A request is already pending. Please wait for a response or timeout.');
  }

  const targetOnline = await checkTargetOnlineStatus(targetUserId);
  if (targetOnline === false) {
    throw new Error(
      `${targetName || 'Partner'} is offline (extension not installed or Discord is not connected).`
    );
  }

  await ensureWorkerUrlLoaded();
  let ownerSession = null;
  if (safeMode === 'swap' || safeMode === 'invite_possess') {
    if (!myUserId) throw new Error('Could not detect the original session owner.');
    ownerSession = await getOrCreatePossessOwnerSession(myUserId);
    await ensurePossessConnection(myUserId);
  }
  return new Promise((resolve, reject) => {
    const base = currentWorkerUrl.replace(/\/+$/, '');
    const targetWs = new WebSocket(`${base}/ws?room=${encodeURIComponent(targetUserId)}`);
    const reqId = Math.random().toString(36).slice(2, 10);
    const partnerLabel = targetName || 'partner';
    let settled = false;

    targetWs.onopen = () => {
      const timerId = setTimeout(() => {
        if (!activeOutgoingRequest || activeOutgoingRequest.reqId !== reqId) return;
        clearActiveOutgoingRequest();
        if (targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: 'SWAP_CANCEL',
              reqId,
              mode: safeMode,
              reason: 'timeout',
              fromName: senderName
            })
          );
          targetWs.close();
        }
        notifySwapStatus(
          'timeout',
          `${copy.noun} to ${partnerLabel} was canceled due to timeout (no response within 30s).`,
          false,
          true
        );
      }, SWAP_TIMEOUT_MS);

      activeOutgoingRequest = {
        reqId,
        mode: safeMode,
        lockMinutes: safeLockMinutes,
        targetUserId,
        targetName: partnerLabel,
        ws: targetWs,
        timerId
      };

      targetWs.send(
        JSON.stringify({
          type: 'SWAP_REQUEST',
          reqId,
          fromUserId: myUserId,
          mode: safeMode,
          lockMinutes: safeLockMinutes,
          fromName: senderName,
          possessSession: safeMode === 'invite_possess' && ownerSession
            ? { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
            : undefined
        })
      );

      notifySwapStatus('pending', copy.sent(partnerLabel), true);
      settled = true;
      resolve();
    };

    targetWs.onerror = () => {
      const wasActive = activeOutgoingRequest?.reqId === reqId;
      if (wasActive) {
        clearActiveOutgoingRequest();
        notifySwapStatus('error', `Failed to send ${copy.noun.toLowerCase()} to ${partnerLabel}.`, false, true);
      }
      if (!settled) {
        settled = true;
        reject(new Error('Failed to send request to the target User ID room.'));
      }
    };

    targetWs.onclose = () => {
      if (activeOutgoingRequest?.reqId === reqId) {
        clearActiveOutgoingRequest();
        notifySwapStatus('error', `Connection closed before ${partnerLabel} responded.`, false, true);
      }
    };

    targetWs.onmessage = async (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'SWAP_ACCEPT' && data.reqId === reqId && activeOutgoingRequest?.reqId === reqId) {
          clearActiveOutgoingRequest();
          notifySwapStatus('accepted', copy.acceptedSender(partnerLabel), false, true);

          const tab = await getDiscordTab();
          const currentSession = await readSessionInternal(tab.id);
          const originalToken = currentSession?.rawToken || null;

          if (safeMode === 'swap' || safeMode === 'invite_possess') {
            if (originalToken && targetWs.readyState === WebSocket.OPEN) {
              const possessOwnerSession =
                safeMode === 'swap' || safeMode === 'invite_possess'
                  ? possessOwnerSessions.find((entry) => entry.userId === myUserId)
                  : null;
              targetWs.send(
                JSON.stringify({
                  type: 'SWAP_COUNTER',
                  reqId,
                  mode: safeMode,
                  lockMinutes: safeLockMinutes,
                  token: originalToken,
                  possessSession: possessOwnerSession
                    ? { roomId: possessOwnerSession.roomId, secret: possessOwnerSession.participantSecret }
                    : undefined
                })
              );
            }
          }

          if ((safeMode === 'swap' || safeMode === 'request_possess') && data.token) {
            const possessSession = normalizePossessSession(data.possessSession);
            const targetUserId = decodeUserIdFromToken(data.token);
            if (possessSession && targetUserId) {
              await savePossessMemberSession(targetUserId, possessSession);
            }
            if (safeLockMinutes > 0 && doesLockApplyToRole(safeMode, 'sender')) {
              await startTimedLockout({
                lockMinutes: safeLockMinutes,
                lockedToken: data.token,
                originalToken,
                mode: safeMode
              });
            }
            await writeTokenInternal(tab.id, data.token, { moveToCustom: true });
            if (!isApplyingRemoteSync) {
              const lockEnd =
                safeLockMinutes > 0 && doesLockApplyToRole(safeMode, 'sender')
                  ? Date.now() + safeLockMinutes * 60000
                  : 0;
              publishSyncEvent({
                action: 'enter',
                targetToken: data.token,
                targetUserId: decodeUserIdFromToken(data.token),
                lockUntil: lockEnd,
                sessionLocked: lockEnd > 0,
                swapMode: safeMode
              });
            }
          }

          targetWs.close();
        } else if (data.type === 'SWAP_DECLINE' && data.reqId === reqId && activeOutgoingRequest?.reqId === reqId) {
          clearActiveOutgoingRequest();
          notifySwapStatus('declined', `${partnerLabel} declined your ${copy.noun.toLowerCase()}.`, false, true);
          targetWs.close();
        }
      } catch (err) {
        console.error('[Discord Swap Outbox]', err);
      }
    };
  });
}

async function updateAutoPolicy({ autoAcceptSwap, autoAcceptPossess, autoAccept, autoReject, blockedUsers } = {}) {
  await ensureWorkerUrlLoaded();
  let nextSwap = typeof autoAcceptSwap === 'boolean'
    ? autoAcceptSwap
    : typeof autoAccept === 'boolean'
      ? autoAccept
      : autoAcceptSwapEnabled;
  let nextPossess = typeof autoAcceptPossess === 'boolean'
    ? autoAcceptPossess
    : typeof autoAccept === 'boolean'
      ? autoAccept
      : autoAcceptPossessEnabled;
  let nextReject = typeof autoReject === 'boolean' ? autoReject : autoRejectEnabled;

  if (nextSwap || nextPossess) {
    nextReject = false;
  } else if (typeof autoReject === 'boolean' && autoReject) {
    nextSwap = false;
    nextPossess = false;
  }

  autoAcceptSwapEnabled = Boolean(nextSwap);
  autoAcceptPossessEnabled = Boolean(nextPossess);
  autoAcceptEnabled = autoAcceptSwapEnabled && autoAcceptPossessEnabled;
  autoRejectEnabled = !autoAcceptSwapEnabled && !autoAcceptPossessEnabled && Boolean(nextReject);
  if (Array.isArray(blockedUsers)) {
    blockedRequestUsers = blockedUsers
      .filter(user => user && typeof user.userId === 'string' && /^\d{15,22}$/.test(user.userId))
      .slice(0, 100)
      .map(user => ({ userId: user.userId, name: typeof user.name === 'string' && user.name.trim() ? user.name.trim() : user.userId }))
      .filter(user => user.userId !== myUserId);
  }

  await chrome.storage.local.set({
    [AUTO_ACCEPT_SWAP_STORAGE_KEY]: autoAcceptSwapEnabled,
    [AUTO_ACCEPT_POSSESS_STORAGE_KEY]: autoAcceptPossessEnabled,
    [AUTO_ACCEPT_STORAGE_KEY]: autoAcceptEnabled,
    [AUTO_REJECT_STORAGE_KEY]: autoRejectEnabled,
    [BLOCKED_REQUEST_USERS_STORAGE_KEY]: blockedRequestUsers
  });

  return {
    ok: true,
    autoAcceptSwap: autoAcceptSwapEnabled,
    autoAcceptPossess: autoAcceptPossessEnabled,
    autoAccept: autoAcceptEnabled,
    autoReject: autoRejectEnabled,
    blockedUsers: blockedRequestUsers
  };
}

async function acceptIncomingSwapRequest(reqId, modeHint, { auto = false, senderName = null } = {}) {
  try {
    const incoming = pendingIncomingByReqId.get(reqId);
    const mode = MODE_COPY[modeHint] ? modeHint : incoming?.mode || 'swap';
    const copy = getModeCopy(mode);

    const lockRecord = await checkAndHandleLockoutExpiry();
    if (lockRecord?.sessionLocked) {
      pendingIncomingByReqId.delete(reqId);
      await showStatusToast('Cannot accept while an active Timed Lockout is running.', 'error');
      return false;
    }

    if (inboxWs?.readyState !== WebSocket.OPEN) {
      pendingIncomingByReqId.delete(reqId);
      await showStatusToast('Failed to accept: Worker connection unavailable.', 'error');
      return false;
    }

    const tab = await getDiscordTab();
    const session = await readSessionInternal(tab.id);
    const acceptPrefix = auto ? `Auto-accepted (${senderName || incoming?.fromName || 'Partner'}): ` : '';

    if (mode === 'invite_possess') {
      pendingIncomingByReqId.set(reqId, {
        fromName: incoming?.fromName || senderName || 'Partner',
        mode,
        lockMinutes: incoming?.lockMinutes || 0,
        originalToken: session?.rawToken || null,
        possessSession: incoming?.possessSession || null
      });
      inboxWs.send(
        JSON.stringify({
          type: 'SWAP_ACCEPT',
          reqId,
          mode
        })
      );
      await showStatusToast(`${acceptPrefix}${copy.acceptedReceiver}`, 'success');
      return true;
    }

    if (mode === 'swap') {
      pendingIncomingByReqId.set(reqId, {
        fromName: incoming?.fromName || senderName || 'Partner',
        mode,
        lockMinutes: incoming?.lockMinutes || 0,
        originalToken: session?.rawToken || null
      });
    } else {
      pendingIncomingByReqId.delete(reqId);
    }

    if (session?.rawToken) {
      const ownerSession =
        (mode === 'swap' || mode === 'request_possess') && session.userId
          ? await getOrCreatePossessOwnerSession(session.userId)
          : null;
      if (ownerSession) await ensurePossessConnection(session.userId, session);
      inboxWs.send(
        JSON.stringify({
          type: 'SWAP_ACCEPT',
          reqId,
          mode,
          token: session.rawToken,
          possessSession: ownerSession
            ? { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
            : undefined
        })
      );
      await showStatusToast(`${acceptPrefix}${copy.acceptedReceiver}`, 'success');
      return true;
    }

    pendingIncomingByReqId.delete(reqId);
    await showStatusToast('Failed to accept: active session token unavailable.', 'error');
    return false;
  } catch (err) {
    console.error(err);
    return false;
  }
}

async function updateWorkerUrl(rawUrl, { reset = false } = {}) {
  await ensureWorkerUrlLoaded();
  const nextUrl = reset ? DEFAULT_WORKER_URL : normalizeWorkerUrl(rawUrl);
  const changed = nextUrl !== currentWorkerUrl;

  if (nextUrl === DEFAULT_WORKER_URL) {
    await chrome.storage.local.remove(WORKER_URL_STORAGE_KEY);
  } else {
    await chrome.storage.local.set({ [WORKER_URL_STORAGE_KEY]: nextUrl });
  }

  currentWorkerUrl = nextUrl;
  workerUrlLoadPromise = Promise.resolve(currentWorkerUrl);

  if (changed) {
    resetGroupRoomState();
    clearActiveOutgoingRequest();
    disconnectSyncSocket();
  }

  stopInboxHeartbeat();
  inboxConnectingPromise = null;
  inboxConnectingUserId = null;
  if (inboxWs) {
    try {
      inboxWs.close();
    } catch (_) {}
    inboxWs = null;
  }

  let targetUserId = myUserId;
  if (!targetUserId) {
    try {
      const tab = await getDiscordTab();
      const session = await syncSessionFromTab(tab.id);
      targetUserId = session?.userId || null;
    } catch (_) {
      targetUserId = null;
    }
  }

  let listening = false;
  let warning = null;
  if (targetUserId) {
    try {
      await ensureInboxConnection(targetUserId);
      listening = Boolean(inboxWs && inboxWs.readyState === WebSocket.OPEN);
    } catch (err) {
      warning = err.message;
    }
  }

  if (syncConfig?.codeHash) {
    ensureSyncConnection().catch(() => {});
  }

  return {
    ok: true,
    workerUrl: currentWorkerUrl,
    defaultWorkerUrl: DEFAULT_WORKER_URL,
    listening,
    warning
  };
}

function stopSyncHeartbeat() {
  if (syncPingTimer) {
    clearInterval(syncPingTimer);
    syncPingTimer = null;
  }
}

function startSyncHeartbeat() {
  stopSyncHeartbeat();
  syncPingTimer = setInterval(() => {
    if (syncWs?.readyState === WebSocket.OPEN) {
      try {
        syncWs.send('PING');
      } catch (_) {}
    }
  }, INBOX_PING_INTERVAL_MS);
}

function disconnectSyncSocket() {
  stopSyncHeartbeat();
  if (syncReconnectTimer) {
    clearTimeout(syncReconnectTimer);
    syncReconnectTimer = null;
  }
  syncDevices = [];
  if (syncWs) {
    try {
      syncWs.close();
    } catch (_) {}
    syncWs = null;
  }
}

function buildPublicSyncState() {
  if (!syncConfig?.codeHash) {
    return {
      paired: false,
      code: null,
      ownerUserId: null,
      connected: false,
      deviceCount: 0,
      devices: []
    };
  }
  const connected = Boolean(syncWs && syncWs.readyState === WebSocket.OPEN);
  return {
    paired: true,
    code: syncConfig.code,
    ownerUserId: syncConfig.ownerUserId || null,
    connected,
    deviceCount: connected ? syncDevices.length : 0,
    devices: connected ? syncDevices : []
  };
}

function broadcastSyncUiUpdate() {
  try {
    Promise.resolve(
      chrome.runtime.sendMessage({
        action: 'SYNC_STATE_UPDATED',
        syncState: buildPublicSyncState()
      })
    ).catch(() => {});
  } catch (_) {}
}

function buildPublicPossessState() {
  return { ...possessState };
}

function broadcastPossessUiUpdate() {
  try {
    Promise.resolve(
      chrome.runtime.sendMessage({
        action: 'POSSESS_STATE_UPDATED',
        possessState: buildPublicPossessState()
      })
    ).catch(() => {});
  } catch (_) {}
}

function createPossessSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function getOrCreatePossessOwnerSession(userId) {
  let session = possessOwnerSessions.find((entry) => entry.userId === userId);
  if (!session) {
    session = {
      userId,
      roomId: createPossessSecret(),
      ownerSecret: createPossessSecret(),
      participantSecret: createPossessSecret()
    };
    possessOwnerSessions = [...possessOwnerSessions, session].slice(-20);
    await chrome.storage.local.set({ [POSSESS_OWNER_STORAGE_KEY]: possessOwnerSessions });
  }

  if (!initializedPossessRooms.has(session.roomId)) {
    let pending = possessInitPromises.get(session.roomId);
    if (!pending) {
      pending = fetch(`${getWorkerHttpBase()}/possess/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(session)
      }).then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) {
          throw new Error(data?.error || `Failed to initialize possess session (HTTP ${res.status}).`);
        }
        initializedPossessRooms.add(session.roomId);
      });
      possessInitPromises.set(session.roomId, pending);
    }
    try {
      await pending;
    } finally {
      possessInitPromises.delete(session.roomId);
    }
  }
  return session;
}

function clearPossessTimers() {
  if (possessPingTimer) {
    clearInterval(possessPingTimer);
    possessPingTimer = null;
  }
  if (possessReconnectTimer) {
    clearTimeout(possessReconnectTimer);
    possessReconnectTimer = null;
  }
}

function disconnectPossessSocket() {
  clearPossessTimers();
  if (possessWs) {
    try {
      possessWs.close();
    } catch (_) {}
    possessWs = null;
  }
  possessConnectionKey = null;
  possessState = { isOwner: false, isParticipant: false, connected: false, count: 0 };
  broadcastPossessUiUpdate();
}

async function ensurePossessConnection(userId, currentSession = null) {
  if (!userId) {
    disconnectPossessSocket();
    return;
  }
  await ensureWorkerUrlLoaded();
  let session = currentSession;
  if (!session) {
    const tab = await getDiscordTab().catch(() => null);
    if (!tab?.id) {
      disconnectPossessSocket();
      return;
    }
    session = await readSessionInternal(tab.id);
  }
  if (!session?.userId || session.userId !== userId) return;

  const isParticipant = Boolean(session.hasCustomTokens);
  const memberSession = isParticipant
    ? possessMemberSessions.find((entry) => entry.userId === userId)
    : null;
  if (isParticipant && !memberSession) {
    disconnectPossessSocket();
    return;
  }

  const ownerSession = isParticipant ? null : possessOwnerSessions.find((entry) => entry.userId === userId);
  if (!isParticipant && !ownerSession) {
    disconnectPossessSocket();
    return;
  }
  const roomId = memberSession?.roomId || ownerSession?.roomId;
  const secret = memberSession?.secret || ownerSession?.ownerSecret;
  if (!roomId || !secret) return;
  const connectionKey = `${isParticipant ? 'participant' : 'owner'}:${userId}:${roomId}`;

  if (
    possessConnectionKey === connectionKey &&
    possessWs &&
    (possessWs.readyState === WebSocket.CONNECTING || possessWs.readyState === WebSocket.OPEN)
  ) {
    return;
  }

  disconnectPossessSocket();
  possessConnectionKey = connectionKey;
  possessState = { isOwner: !isParticipant, isParticipant, connected: false, count: 0 };
  broadcastPossessUiUpdate();

  const base = currentWorkerUrl.replace(/\/+$/, '');
  const socket = new WebSocket(`${base}/ws?room=${encodeURIComponent(`possess:${roomId}`)}&role=possess`);
  possessWs = socket;

  socket.onopen = () => {
    if (possessWs !== socket) return;
    socket.send(
      JSON.stringify({
        type: isParticipant ? 'POSSESS_PARTICIPANT_AUTH' : 'POSSESS_OWNER_AUTH',
        secret
      })
    );
    possessPingTimer = setInterval(() => {
      if (possessWs === socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.send('PING');
        } catch (_) {}
      }
    }, 20000);
  };

  socket.onmessage = (event) => {
    if (possessWs !== socket || event.data === 'PING' || event.data === 'PONG') return;
    try {
      const data = JSON.parse(event.data);
      if (data.type === 'POSSESS_READY') {
        possessState = { ...possessState, connected: true, count: Number(data.count) || 0 };
        broadcastPossessUiUpdate();
      } else if (data.type === 'POSSESS_COUNT' && possessState.isOwner) {
        possessState = { ...possessState, count: Number(data.count) || 0 };
        broadcastPossessUiUpdate();
      } else if (data.type === 'POSSESS_BACK_ORIGINAL' && possessState.isParticipant) {
        void applyPossessPanicReturn().catch((err) => {
          console.warn('[Discord Swap] Panic return deferred until Discord is available:', err);
          if (possessWs === socket && socket.readyState === WebSocket.OPEN) {
            socket.close(4000, 'PANIC_RETURN_RETRY');
          }
        });
      } else if (data.type === 'POSSESS_SESSION_REVOKED' && possessState.isOwner && myUserId) {
        void rotatePossessOwnerSession(myUserId).catch((err) => {
          showStatusToast(`Failed to refresh the revoked possess session: ${err.message}`, 'error');
        });
      } else if (data.type === 'POSSESS_PANIC_ACK' && possessState.isOwner && pendingPossessPanic) {
        const resolve = pendingPossessPanic;
        pendingPossessPanic = null;
        resolve();
      } else if (data.type === 'POSSESS_ERROR') {
        showStatusToast(data.error || 'Possess session connection failed.', 'error');
        socket.close();
      }
    } catch (err) {
      console.error('[Discord Swap Possess]', err);
    }
  };

  socket.onerror = () => {
    if (possessWs !== socket) return;
    possessState = { ...possessState, connected: false };
    broadcastPossessUiUpdate();
  };

  socket.onclose = () => {
    if (possessWs !== socket) return;
    clearPossessTimers();
    possessWs = null;
    possessConnectionKey = null;
    possessState = { ...possessState, connected: false, count: 0 };
    broadcastPossessUiUpdate();
    possessReconnectTimer = setTimeout(() => {
      ensurePossessConnection(myUserId).catch((err) => console.warn('[Discord Swap] Possess reconnect failed:', err));
    }, 5000);
  };
}

async function applyPossessPanicReturn() {
  const tab = await getDiscordTab();
  await clearLockoutRecord();
  const result = await writeTokenInternal(tab.id, null, { restoreFromCustom: true, restoreTarget: 'original' });
  if (!result?.restored) {
    throw new Error('The saved original session token was not found.');
  }
  possessMemberSessions = [];
  await chrome.storage.local.set({ [POSSESS_MEMBER_STORAGE_KEY]: possessMemberSessions });
  await showStatusToast('The original session owner returned you to your original account.', 'error');
  disconnectPossessSocket();
}

async function rotatePossessOwnerSession(userId) {
  const rotatedSession = {
    userId,
    roomId: createPossessSecret(),
    ownerSecret: createPossessSecret(),
    participantSecret: createPossessSecret()
  };
  possessOwnerSessions = [...possessOwnerSessions.filter((entry) => entry.userId !== userId), rotatedSession].slice(-20);
  await chrome.storage.local.set({ [POSSESS_OWNER_STORAGE_KEY]: possessOwnerSessions });
  await getOrCreatePossessOwnerSession(userId);
  await ensurePossessConnection(userId);
}

async function panicPossessors() {
  if (!possessState.isOwner || !possessState.connected || possessWs?.readyState !== WebSocket.OPEN) {
    throw new Error('Possess control is not connected.');
  }
  if (pendingPossessPanic) throw new Error('A panic request is already in progress.');
  const userId = myUserId;
  if (!userId) throw new Error('Could not identify the original session owner.');
  const socket = possessWs;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (pendingPossessPanic === onAck) pendingPossessPanic = null;
      reject(new Error('Worker did not confirm the panic signal.'));
    }, 10000);
    const onAck = () => {
      clearTimeout(timeout);
      resolve();
    };
    pendingPossessPanic = onAck;
    try {
      socket.send(JSON.stringify({ type: 'POSSESS_PANIC' }));
    } catch (error) {
      clearTimeout(timeout);
      pendingPossessPanic = null;
      reject(error);
    }
  });

  await rotatePossessOwnerSession(userId);
}

function normalizePossessSession(raw) {
  if (
    !raw ||
    typeof raw.roomId !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(raw.roomId) ||
    typeof raw.secret !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(raw.secret)
  ) {
    return null;
  }
  return { roomId: raw.roomId, secret: raw.secret };
}

async function savePossessMemberSession(userId, possessSession) {
  if (!userId || !possessSession) return;
  possessMemberSessions = [
    ...possessMemberSessions.filter((entry) => entry.userId !== userId),
    { userId, ...possessSession }
  ].slice(-20);
  await chrome.storage.local.set({ [POSSESS_MEMBER_STORAGE_KEY]: possessMemberSessions });
}

async function clearPossessMemberSessions() {
  possessMemberSessions = [];
  await chrome.storage.local.set({ [POSSESS_MEMBER_STORAGE_KEY]: possessMemberSessions });
}

function cancelDelayedSync() {
  syncDelaySeq += 1;
  scheduledSyncRev = 0;
  if (syncDelayTimer) {
    clearTimeout(syncDelayTimer);
    syncDelayTimer = null;
  }
}

function computeSyncDelayMs(state, fromSnapshot) {
  const baseDelay = 4500;
  const jitter = Math.floor(Math.random() * 1500);
  if (!fromSnapshot) return baseDelay + jitter;
  const minimumSnapshotDelay = 2500;
  const updatedAt = typeof state?.updatedAt === 'number' ? state.updatedAt : 0;
  if (updatedAt > 0) {
    const age = Date.now() - updatedAt;
    if (age >= 0 && age < baseDelay) {
      return Math.max(minimumSnapshotDelay, baseDelay - age + jitter);
    }
  }
  return minimumSnapshotDelay + jitter;
}

function publishSyncEvent(statePayload) {
  if (!syncConfig?.codeHash || isApplyingRemoteSync) return;
  cancelDelayedSync();
  if (!syncWs || syncWs.readyState !== WebSocket.OPEN) return;

  const eventId = `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  lastAppliedSyncEventId = eventId;
  try {
    syncWs.send(
      JSON.stringify({
        type: 'SYNC_PUBLISH',
        state: {
          ...statePayload,
          eventId
        }
      })
    );
  } catch (_) {}
}

async function applyRemoteSyncState(rev, state, originDeviceId, fromSnapshot = false) {
  if (!state || typeof state !== 'object') return;
  if (originDeviceId && originDeviceId === syncDeviceId) return;
  if (state.eventId && state.eventId === lastAppliedSyncEventId) return;
  const latestSeenRev = Math.max(syncConfig?.lastRev || 0, scheduledSyncRev);
  if (typeof rev === 'number' && syncConfig && rev <= latestSeenRev) return;

  const action = state.action;
  if (!action || action === 'idle') {
    if (syncConfig && typeof rev === 'number') {
      syncConfig = { ...syncConfig, lastRev: rev };
      await chrome.storage.local.set({ [SYNC_STORAGE_KEY]: syncConfig }).catch(() => {});
    }
    if (state.eventId) lastAppliedSyncEventId = state.eventId;
    return;
  }

  const tab = await getDiscordTab().catch(() => null);
  const session = tab?.id ? await readSessionInternal(tab.id).catch(() => null) : null;
  const activeUserId = session?.userId || null;

  if (!tab?.id || !activeUserId) {
    pendingSyncSnapshot = { rev, state, originDeviceId, fromSnapshot };
    return;
  }

  pendingSyncSnapshot = null;
  if (state.eventId) lastAppliedSyncEventId = state.eventId;

  const delayMs = computeSyncDelayMs(state, fromSnapshot);
  if (delayMs > 0) {
    cancelDelayedSync();
    scheduledSyncRev = typeof rev === 'number' ? rev : 0;
    const seq = syncDelaySeq;
    const secs = Math.max(1, Math.ceil(delayMs / 1000));
    const msg =
      action === 'enter'
        ? `Synced swap — switching in ${secs}s...`
        : action === 'back_previous'
          ? `Synced Back (Previous) — switching in ${secs}s...`
          : `Synced return to original — switching in ${secs}s...`;
    await showStatusToast(msg, 'info');
    syncDelayTimer = setTimeout(() => {
      if (syncDelaySeq !== seq) return;
      syncDelayTimer = null;
      scheduledSyncRev = 0;
      executeRemoteSyncState(rev, state).catch(() => {});
    }, delayMs);
    return;
  }

  cancelDelayedSync();
  await executeRemoteSyncState(rev, state);
}

async function executeRemoteSyncState(rev, state) {
  if (!syncConfig?.codeHash) return;
  if (typeof rev === 'number' && rev <= (syncConfig.lastRev || 0)) return;
  const action = state?.action;
  if (!action || action === 'idle') return;

  isApplyingRemoteSync = true;
  try {
    const tab = await getDiscordTab().catch(() => null);
    const session = tab?.id ? await readSessionInternal(tab.id).catch(() => null) : null;
    const activeUserId = session?.userId || null;

    if (!tab?.id || !activeUserId) {
      pendingSyncSnapshot = { rev, state, originDeviceId: null, fromSnapshot: true };
      return;
    }

    pendingSyncSnapshot = null;
    if (syncConfig && typeof rev === 'number') {
      syncConfig = { ...syncConfig, lastRev: rev };
      await chrome.storage.local.set({ [SYNC_STORAGE_KEY]: syncConfig }).catch(() => {});
    }

    if (action === 'enter') {
      if (state.sessionLocked && state.lockUntil && state.lockUntil <= Date.now()) {
        // Timed swap already expired while this device was offline -> return to origin if swapped
        if (syncConfig?.originToken && activeUserId && activeUserId !== syncConfig.ownerUserId) {
          await clearLockoutRecord();
          await writeTokenInternal(tab.id, syncConfig.originToken, {
            restoreFromCustom: true,
            restoreTarget: 'original',
            targetUserId: syncConfig.ownerUserId
          });
        }
        return;
      }

      const targetId = state.targetUserId || decodeUserIdFromToken(state.targetToken);
      if (state.sessionLocked && state.lockUntil > Date.now() && state.targetToken) {
        const lockMinutes = Math.max(1, Math.ceil((state.lockUntil - Date.now()) / 60000));
        const lockRecord = {
          lockoutUntil: state.lockUntil,
          sessionLocked: true,
          lockMinutes,
          originalToken: syncConfig?.originToken || session?.rawToken || null,
          lockedToken: state.targetToken,
          mode: state.swapMode || 'swap'
        };
        await chrome.storage.local.set({ [LOCKOUT_STORAGE_KEY]: lockRecord });
        await chrome.alarms.create(LOCKOUT_ALARM_NAME, { when: state.lockUntil });
        broadcastLockState(lockRecord);
      }

      if (targetId && activeUserId === targetId) {
        return;
      }

      if (state.targetToken) {
        await showStatusToast('Synced swap from another device! Switching session...', 'info');
        await writeTokenInternal(tab.id, state.targetToken, { moveToCustom: true });
      }
      return;
    }

    if (action === 'back_previous') {
      const targetId = state.targetUserId || decodeUserIdFromToken(state.targetToken);
      if (targetId && activeUserId === targetId) return;

      await showStatusToast('Synced Back (Previous) from another device...', 'info');
      await writeTokenInternal(tab.id, state.targetToken || null, {
        restoreFromCustom: true,
        restoreTarget: 'previous',
        targetUserId: targetId || null
      });
      return;
    }

    if (action === 'back_original' || action === 'force_stop' || action === 'lock_expired') {
      if (action === 'force_stop' && state.lockUntil > Date.now()) {
        const cooldownRecord = {
          lockoutUntil: state.lockUntil,
          sessionLocked: false,
          lockedToken: null,
          originalToken: null,
          mode: state.swapMode || 'swap'
        };
        await chrome.storage.local.set({ [LOCKOUT_STORAGE_KEY]: cooldownRecord });
        await chrome.alarms.create(LOCKOUT_ALARM_NAME, { when: state.lockUntil });
        broadcastLockState(cooldownRecord);
      } else {
        await clearLockoutRecord();
      }

      const ownId = syncConfig?.ownerUserId || null;
      if (ownId && activeUserId === ownId && !session?.hasCustomTokens) {
        return;
      }

      const returnToken = syncConfig?.originToken || null;
      if (returnToken || session?.hasCustomTokens) {
        await showStatusToast('Synced return to your original account...', 'info');
        await writeTokenInternal(tab.id, returnToken, {
          restoreFromCustom: true,
          restoreTarget: 'original',
          targetUserId: ownId
        });
      }
    }
  } catch (err) {
    console.warn('[Discord Swap Sync]', err);
  } finally {
    isApplyingRemoteSync = false;
  }
}

async function ensureSyncConnection() {
  await ensureWorkerUrlLoaded();
  if (!syncConfig?.codeHash) return false;
  if (syncWs && syncWs.readyState === WebSocket.OPEN) return true;

  disconnectSyncSocket();
  const base = currentWorkerUrl.replace(/\/+$/, '');
  const deviceLabel = navigator.userAgent?.includes('Firefox')
    ? 'Firefox'
    : navigator.userAgent?.includes('Safari') && !navigator.userAgent?.includes('Chrome')
      ? 'Safari'
      : 'Browser';
  const url = `${base}/ws?room=${encodeURIComponent(`sync:${syncConfig.codeHash}`)}&role=sync&deviceId=${encodeURIComponent(syncDeviceId || 'ext')}&deviceLabel=${encodeURIComponent(deviceLabel)}`;

  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    let settled = false;

    socket.onopen = () => {
      syncWs = socket;
      startSyncHeartbeat();
      broadcastSyncUiUpdate();
      if (!settled) {
        settled = true;
        resolve(true);
      }
    };

    socket.onmessage = async (event) => {
      if (event.data === 'PONG') return;
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'SYNC_SNAPSHOT') {
          if (Array.isArray(data.devices)) syncDevices = data.devices;
          broadcastSyncUiUpdate();
          await applyRemoteSyncState(data.rev, data.state, null, true);
        } else if (data.type === 'SYNC_STATE') {
          await applyRemoteSyncState(data.rev, data.state, data.originDeviceId, false);
        } else if (data.type === 'SYNC_DEVICES') {
          if (Array.isArray(data.devices)) syncDevices = data.devices;
          broadcastSyncUiUpdate();
        } else if (data.type === 'SYNC_REVOKED') {
          cancelDelayedSync();
          syncConfig = null;
          pendingSyncSnapshot = null;
          await chrome.storage.local.remove(SYNC_STORAGE_KEY);
          disconnectSyncSocket();
          broadcastSyncUiUpdate();
          await showStatusToast('Sync Code was revoked from another device.', 'error');
        }
      } catch (_) {}
    };

    socket.onerror = () => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    };

    socket.onclose = async (event) => {
      const revokedByClose = event?.code === 4001 || event?.reason === 'SYNC_REVOKED';
      if (syncWs === socket) {
        syncWs = null;
        stopSyncHeartbeat();
        if (revokedByClose && syncConfig) {
          cancelDelayedSync();
          syncConfig = null;
          pendingSyncSnapshot = null;
          await chrome.storage.local.remove(SYNC_STORAGE_KEY).catch(() => {});
          broadcastSyncUiUpdate();
          await showStatusToast('Sync Code was revoked from another device.', 'error');
        } else {
          broadcastSyncUiUpdate();
          if (syncConfig?.codeHash) {
            syncReconnectTimer = setTimeout(() => {
              ensureSyncConnection().catch(() => {});
            }, 5000);
          }
        }
      }
      if (!settled) {
        settled = true;
        resolve(false);
      }
    };
  });
}

async function createSyncCodeForDevice() {
  await ensureWorkerUrlLoaded();
  const tab = await getDiscordTab();
  const session = await syncSessionFromTab(tab.id);
  if (!session?.userId || !session?.rawToken) {
    throw new Error('Open a logged-in Discord tab first.');
  }
  if (session.hasCustomTokens) {
    throw new Error('Return to your original Discord account before generating a Sync Code.');
  }

  const endpoint = `${getWorkerHttpBase()}/sync/create`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerUserId: session.userId })
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.code) {
    throw new Error(data?.error || `Failed to create Sync Code (HTTP ${res.status}).`);
  }

  syncConfig = {
    code: data.code,
    codeHash: data.codeHash,
    ownerUserId: session.userId,
    originToken: session.rawToken,
    lastRev: Number(data.rev) || 0
  };
  await chrome.storage.local.set({ [SYNC_STORAGE_KEY]: syncConfig });
  await ensureSyncConnection();
  return { ok: true, syncState: buildPublicSyncState() };
}

async function joinSyncCodeForDevice(rawCode) {
  await ensureWorkerUrlLoaded();
  const tab = await getDiscordTab();
  const session = await syncSessionFromTab(tab.id);
  if (!session?.userId || !session?.rawToken) {
    throw new Error('Open a logged-in Discord tab first.');
  }
  if (session.hasCustomTokens) {
    throw new Error('Return to your original Discord account before joining a Sync Code.');
  }

  const endpoint = `${getWorkerHttpBase()}/sync/join`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: rawCode, userId: session.userId })
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.codeHash) {
    throw new Error(data?.error || `Failed to join Sync Code (HTTP ${res.status}).`);
  }

  syncConfig = {
    code: data.code,
    codeHash: data.codeHash,
    ownerUserId: data.ownerUserId || session.userId,
    originToken: session.rawToken,
    lastRev: 0
  };
  await chrome.storage.local.set({ [SYNC_STORAGE_KEY]: syncConfig });
  await ensureSyncConnection();
  return { ok: true, syncState: buildPublicSyncState() };
}

async function disconnectSyncCodeForDevice({ revoke = false } = {}) {
  await ensureWorkerUrlLoaded();
  cancelDelayedSync();
  const oldCode = syncConfig?.code;
  const oldHash = syncConfig?.codeHash;
  syncConfig = null;
  pendingSyncSnapshot = null;
  await chrome.storage.local.remove(SYNC_STORAGE_KEY);
  disconnectSyncSocket();
  broadcastSyncUiUpdate();

  if (revoke && (oldCode || oldHash)) {
    try {
      await fetch(`${getWorkerHttpBase()}/sync/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: oldCode, codeHash: oldHash })
      });
    } catch (_) {}
  }

  return { ok: true, syncState: buildPublicSyncState() };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'SESSION_CHANGED') {
    const tabId = sender?.tab?.id;
    if (tabId) {
      setTimeout(() => {
        syncSessionFromTab(tabId).catch(() => {});
      }, 300);
    }
    return false;
  }

  if (msg.action === 'INVALID_TOKEN_RETURN_ORIGINAL') {
    void returnToOriginalAfterInvalidToken();
    return false;
  }

  if (msg.action === 'LOCK_ACTION_BLOCKED') {
    const toastMsg =
      msg.reason === 'swapped'
        ? 'Switch Accounts and Log Out are disabled while Swap/Possess is active. Return to your original account first.'
        : 'Switch Accounts and Log Out are locked while Timed Lockout is active. Wait for the timer or use Force Stop.';
    showStatusToast(toastMsg, 'error');
    return false;
  }

  if (msg.action === 'FORCE_STOP_LOCKOUT') {
    forceStopLockout()
      .then((lockState) => sendResponse({ ok: true, lockState }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'GO_BACK') {
    goBackFromCustomTokens(msg.target)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'PANIC_POSSESSORS') {
    panicPossessors()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'CREATE_GROUP_ROOM') {
    joinGroupRoom(generateRoomCode(), true)
      .then((groupState) => sendResponse({ ok: true, groupState }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'JOIN_GROUP_ROOM') {
    joinGroupRoom(msg.roomCode, false)
      .then((groupState) => sendResponse({ ok: true, groupState }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'LEAVE_GROUP_ROOM') {
    resetGroupRoomState();
    sendResponse({ ok: true, groupState: buildPublicGroupState() });
    return false;
  }

  if (msg.action === 'START_GROUP_SWAP') {
    startGroupSwap(msg.lockMinutes || 0)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'GET_ONLINE_USERS') {
    fetchOnlineUsers()
      .then((users) => sendResponse({ ok: true, users, myUserId }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'OPEN_DM_CHANNEL') {
    openDmChannelWithUser(msg.targetUserId, msg.targetName)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'CREATE_SYNC_CODE') {
    createSyncCodeForDevice()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'JOIN_SYNC_CODE') {
    joinSyncCodeForDevice(msg.code)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'DISCONNECT_SYNC_CODE') {
    disconnectSyncCodeForDevice({ revoke: Boolean(msg.revoke) })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'GET_SETTINGS') {
    ensureWorkerUrlLoaded()
      .then((workerUrl) =>
        sendResponse({
          ok: true,
          workerUrl,
          defaultWorkerUrl: DEFAULT_WORKER_URL,
          autoAccept: autoAcceptEnabled,
          autoAcceptSwap: autoAcceptSwapEnabled,
          autoAcceptPossess: autoAcceptPossessEnabled,
          autoReject: autoRejectEnabled,
          blockedUsers: blockedRequestUsers,
          syncState: buildPublicSyncState()
        })
      )
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'SET_AUTO_POLICY') {
    updateAutoPolicy({ autoAcceptSwap: msg.autoAcceptSwap, autoAcceptPossess: msg.autoAcceptPossess, autoAccept: msg.autoAccept, autoReject: msg.autoReject, blockedUsers: msg.blockedUsers })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'SET_BLOCKED_USERS') {
    updateAutoPolicy({ blockedUsers: msg.blockedUsers })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'SET_WORKER_URL') {
    updateWorkerUrl(msg.workerUrl, { reset: Boolean(msg.reset) })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'INIT_POPUP') {
    (async () => {
      try {
        await ensureWorkerUrlLoaded();
        const lockRecord = await checkAndHandleLockoutExpiry();
        const tab = await getDiscordTab();
        const session = await syncSessionFromTab(tab.id);

        if (!session?.userId) {
          sendResponse({
            listening: false,
            myUserId: null,
            hasCustomTokens: Boolean(session?.hasCustomTokens),
            lockState: buildPublicLockState(lockRecord),
            groupState: buildPublicGroupState(),
            workerUrl: currentWorkerUrl,
            defaultWorkerUrl: DEFAULT_WORKER_URL,
            autoAccept: autoAcceptEnabled,
            autoAcceptSwap: autoAcceptSwapEnabled,
            autoAcceptPossess: autoAcceptPossessEnabled,
            autoReject: autoRejectEnabled,
            syncState: buildPublicSyncState(),
            possessState: buildPublicPossessState(),
            error:
              session && !session.hookActive
                ? 'Hook is not active on this Discord tab yet. Please refresh the Discord tab once.'
                : undefined
          });
          return;
        }

        const listening = Boolean(inboxWs && inboxWs.readyState === WebSocket.OPEN);
        const dmChannelId = extractDmChannelId(tab.url);
        const target = await detectTargetUserFromChannel(tab.id, dmChannelId, myUserId);
        const targetOnline = target.targetUserId
          ? await checkTargetOnlineStatus(target.targetUserId)
          : null;

        const recentStatus =
          activeOutgoingRequest || (lastSwapStatus && Date.now() - lastSwapStatus.timestamp < 60000)
            ? lastSwapStatus
            : null;

        sendResponse({
          listening,
          myUserId,
          myName,
          targetUserId: target.targetUserId,
          targetName: target.targetName,
          targetOnline,
          hasCustomTokens: Boolean(session.hasCustomTokens),
          lockState: buildPublicLockState(lockRecord),
          groupState: buildPublicGroupState(),
          workerUrl: currentWorkerUrl,
          defaultWorkerUrl: DEFAULT_WORKER_URL,
          autoAccept: autoAcceptEnabled,
          autoReject: autoRejectEnabled,
          syncState: buildPublicSyncState(),
          possessState: buildPublicPossessState(),
          pendingRequest: Boolean(activeOutgoingRequest),
          lastSwapStatus: recentStatus
        });
      } catch (err) {
        const lockRecord = await getRawLockoutRecord().catch(() => null);
        sendResponse({
          listening: false,
          myUserId,
          lockState: buildPublicLockState(lockRecord),
          groupState: buildPublicGroupState(),
          workerUrl: currentWorkerUrl,
          defaultWorkerUrl: DEFAULT_WORKER_URL,
          autoAccept: autoAcceptEnabled,
          autoReject: autoRejectEnabled,
          syncState: buildPublicSyncState(),
          possessState: buildPublicPossessState(),
          error: err.message
        });
      }
    })();
    return true;
  }

  if (msg.action === 'SEND_SWAP_REQUEST') {
    (async () => {
      try {
        if (!myName || myName === 'Discord User') {
          const tab = await getDiscordTab();
          const session = await readSessionInternal(tab.id);
          if (session?.displayName) myName = session.displayName;
        }
        await sendSwapRequestToTarget(
          msg.targetUserId,
          msg.targetName,
          myName,
          msg.mode || 'swap',
          msg.lockMinutes || 0
        );
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.action === 'SWAP_ACCEPTED') {
    acceptIncomingSwapRequest(msg.reqId, msg.mode, { auto: false });
    return false;
  }

  if (msg.action === 'SWAP_DECLINED') {
    const incoming = pendingIncomingByReqId.get(msg.reqId);
    pendingIncomingByReqId.delete(msg.reqId);
    const mode = MODE_COPY[msg.mode] ? msg.mode : incoming?.mode || 'swap';
    const copy = getModeCopy(mode);
    if (inboxWs?.readyState === WebSocket.OPEN) {
      inboxWs.send(JSON.stringify({ type: 'SWAP_DECLINE', reqId: msg.reqId, mode }));
    }
    showStatusToast(`${copy.noun} declined.`, 'info');
    return false;
  }

  if (msg.action === 'SWAP_MODAL_EXPIRED') {
    const incoming = pendingIncomingByReqId.get(msg.reqId);
    if (incoming) {
      pendingIncomingByReqId.delete(msg.reqId);
      const mode = MODE_COPY[msg.mode] ? msg.mode : incoming.mode || 'swap';
      const copy = getModeCopy(mode);
      const senderName = msg.fromName || incoming.fromName || 'Partner';
      showStatusToast(`${copy.noun} from ${senderName} timed out (no response within 30s).`, 'error');
    }
    return false;
  }

  return false;
});

chrome.runtime.onStartup.addListener(() => {
  ensureWorkerUrlLoaded().catch(() => {});
  checkAndHandleLockoutExpiry().catch(() => {});
});

ensureWorkerUrlLoaded().catch(() => {});
checkAndHandleLockoutExpiry().catch(() => {});
