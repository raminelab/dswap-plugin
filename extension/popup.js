const tabOneOnOne = document.getElementById('tabOneOnOne');
const tabOnlineUsers = document.getElementById('tabOnlineUsers');
const tabGroupSwap = document.getElementById('tabGroupSwap');
const panelOneOnOne = document.getElementById('panelOneOnOne');
const panelOnlineUsers = document.getElementById('panelOnlineUsers');
const panelGroupSwap = document.getElementById('panelGroupSwap');
const onlineFilterInput = document.getElementById('onlineFilterInput');
const refreshOnlineBtn = document.getElementById('refreshOnlineBtn');
const onlineUsersList = document.getElementById('onlineUsersList');
const onlineSelfNote = document.getElementById('onlineSelfNote');

const swapBtn = document.getElementById('swapBtn');
const requestPossessBtn = document.getElementById('requestPossessBtn');
const invitePossessBtn = document.getElementById('invitePossessBtn');
const wsBadge = document.getElementById('wsBadge');
const settingsBtn = document.getElementById('settingsBtn');
const settingsModal = document.getElementById('settingsModal');
const workerUrlInput = document.getElementById('workerUrlInput');
const settingsHint = document.getElementById('settingsHint');
const settingsError = document.getElementById('settingsError');
const autoAcceptSwapToggle = document.getElementById('autoAcceptSwapToggle');
const autoAcceptPossessToggle = document.getElementById('autoAcceptPossessToggle');
const autoRejectToggle = document.getElementById('autoRejectToggle');
const autoPolicyBadge = document.getElementById('autoPolicyBadge');
const blockUserBtn = document.getElementById('blockUserBtn');
const blockedUsersList = document.getElementById('blockedUsersList');
const syncStatusBadge = document.getElementById('syncStatusBadge');
const syncUnpairedBox = document.getElementById('syncUnpairedBox');
const syncPairedBox = document.getElementById('syncPairedBox');
const generateSyncCodeBtn = document.getElementById('generateSyncCodeBtn');
const syncCodeInput = document.getElementById('syncCodeInput');
const joinSyncCodeBtn = document.getElementById('joinSyncCodeBtn');
const syncCodeDisplay = document.getElementById('syncCodeDisplay');
const copySyncCodeBtn = document.getElementById('copySyncCodeBtn');
const syncDevicesInfo = document.getElementById('syncDevicesInfo');
const disconnectSyncBtn = document.getElementById('disconnectSyncBtn');
const revokeSyncBtn = document.getElementById('revokeSyncBtn');
const resetWorkerUrlBtn = document.getElementById('resetWorkerUrlBtn');
const cancelSettingsBtn = document.getElementById('cancelSettingsBtn');
const saveSettingsBtn = document.getElementById('saveSettingsBtn');
const targetInfo = document.getElementById('targetInfo');
const statusMsg = document.getElementById('statusMsg');
const lockBanner = document.getElementById('lockBanner');
const lockTitle = document.getElementById('lockTitle');
const lockDesc = document.getElementById('lockDesc');
const forceStopBtn = document.getElementById('forceStopBtn');
const goBackRow = document.getElementById('goBackRow');
const goBackBtn = document.getElementById('goBackBtn');
const goOriginalBtn = document.getElementById('goOriginalBtn');
const possessControlPanel = document.getElementById('possessControlPanel');
const possessCount = document.getElementById('possessCount');
const possessPanicBtn = document.getElementById('possessPanicBtn');
const timerSection = document.getElementById('timerSection');
const lockTimerSelect = document.getElementById('lockTimerSelect');
const customTimerRow = document.getElementById('customTimerRow');
const customMinutesInput = document.getElementById('customMinutesInput');

const groupLobbyOut = document.getElementById('groupLobbyOut');
const groupLobbyIn = document.getElementById('groupLobbyIn');
const createGroupBtn = document.getElementById('createGroupBtn');
const groupCodeInput = document.getElementById('groupCodeInput');
const joinGroupBtn = document.getElementById('joinGroupBtn');
const groupRoomCodeText = document.getElementById('groupRoomCodeText');
const copyGroupCodeBtn = document.getElementById('copyGroupCodeBtn');
const groupMembersTitle = document.getElementById('groupMembersTitle');
const groupMembersList = document.getElementById('groupMembersList');
const startGroupBtn = document.getElementById('startGroupBtn');
const groupWaitNote = document.getElementById('groupWaitNote');
const leaveGroupBtn = document.getElementById('leaveGroupBtn');

const confirmModal = document.getElementById('confirmModal');
const confirmTitle = document.getElementById('confirmTitle');
const confirmDesc = document.getElementById('confirmDesc');
const cancelSwapBtn = document.getElementById('cancelSwapBtn');
const confirmSwapBtn = document.getElementById('confirmSwapBtn');

const ACTION_BUTTONS = [swapBtn, requestPossessBtn, invitePossessBtn];

const MODE_PROMPTS = {
  swap: {
    title: 'Confirm Swap Request',
    desc: (name, id, timerText) =>
      `Send swap request to ${name} (${id})? Both sessions will be exchanged.${timerText}`,
    sent: (name) => `Swap request sent to ${name}. Waiting for partner response (30s timeout)...`
  },
  request_possess: {
    title: 'Confirm Request Possess',
    desc: (name, id, timerText) =>
      `Request to use ${name}'s (${id}) Discord session?${timerText}`,
    sent: (name) => `Possess request sent to ${name}. Waiting for partner response (30s timeout)...`
  },
  invite_possess: {
    title: 'Confirm Invite Possess',
    desc: (name, id, timerText) =>
      `Invite ${name} (${id}) to use your Discord session?${timerText}`,
    sent: (name) => `Possess invite sent to ${name}. Waiting for partner response (30s timeout)...`
  }
};

let activeTab = 'one'; // 'one' | 'online' | 'group'
let myUserId = null;
let myName = null;
let onlineUsers = [];
let onlineLoaded = false;
let detectedTargetId = null;
let detectedTargetName = null;
let isListening = false;
let isPendingRequest = false;
let isTargetOnline = null; // true | false | null (unknown)
let lockState = { active: false, sessionLocked: false, lockoutUntil: 0 };
let groupState = { connected: false, roomCode: null, isHost: false, members: [] };
let hasCustomTokens = false;
let lockCountdownTimer = null;
let confirmKind = 'request'; // 'request' | 'force_stop' | 'group_start' | 'enable_auto_accept'
let pendingActionMode = 'swap';
let currentWorkerUrl = '';
let defaultWorkerUrl = '';
let autoAcceptSwapEnabled = false;
let autoAcceptPossessEnabled = false;
let autoRejectEnabled = false;
let blockedUsers = [];
let syncState = { paired: false, code: null, connected: false, deviceCount: 0, devices: [] };
let possessState = { isOwner: false, isParticipant: false, connected: false, count: 0 };

function setConfirmModalOpen(open) {
  confirmModal.classList.toggle('open', Boolean(open));
  document.body.classList.toggle('confirm-open', Boolean(open));
}

function setSettingsModalOpen(open) {
  settingsModal.classList.toggle('open', Boolean(open));
  document.body.classList.toggle('settings-open', Boolean(open));
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return [hrs, mins, secs].map((n) => String(n).padStart(2, '0')).join(':');
}

function getSelectedLockMinutes() {
  if (lockTimerSelect.value === 'custom') {
    const val = Number.parseInt(customMinutesInput.value, 10);
    if (!Number.isFinite(val) || val < 1) return 1;
    return Math.min(1440, val);
  }
  const preset = Number.parseInt(lockTimerSelect.value, 10);
  return Number.isFinite(preset) && preset > 0 ? Math.min(1440, preset) : 0;
}

function formatMinutesLabel(minutes) {
  if (!minutes) return '';
  if (minutes >= 60 && minutes % 60 === 0) {
    const hrs = minutes / 60;
    return ` (Timed Lockout: ${hrs} ${hrs === 1 ? 'hour' : 'hours'})`;
  }
  return ` (Timed Lockout: ${minutes} ${minutes === 1 ? 'minute' : 'minutes'})`;
}

function showStatus(text, variant = 'info') {
  const colorByVariant = {
    info: '#dbdee1',
    success: '#57f287',
    error: '#ff7b7f'
  };
  statusMsg.style.display = 'block';
  statusMsg.style.color = colorByVariant[variant] || colorByVariant.info;
  statusMsg.textContent = text;
}

function getStatusVariant(status) {
  if (status === 'accepted') return 'success';
  if (status === 'declined' || status === 'timeout' || status === 'error') return 'error';
  return 'info';
}

function isLockActive() {
  return Boolean(lockState?.lockoutUntil && lockState.lockoutUntil > Date.now());
}

function updateTimerSectionVisibility() {
  if (isLockActive()) {
    timerSection.style.display = 'none';
    return;
  }
  if (activeTab === 'one') {
    timerSection.style.display = 'block';
  } else if (activeTab === 'group') {
    timerSection.style.display = groupState.connected && groupState.isHost ? 'block' : 'none';
  } else {
    timerSection.style.display = 'none';
  }
}

function setActiveTab(tab) {
  activeTab = tab === 'group' ? 'group' : tab === 'online' ? 'online' : 'one';
  tabOneOnOne.classList.toggle('active', activeTab === 'one');
  tabOnlineUsers.classList.toggle('active', activeTab === 'online');
  tabGroupSwap.classList.toggle('active', activeTab === 'group');
  panelOneOnOne.style.display = activeTab === 'one' ? 'block' : 'none';
  panelOnlineUsers.style.display = activeTab === 'online' ? 'block' : 'none';
  panelGroupSwap.style.display = activeTab === 'group' ? 'block' : 'none';
  if (activeTab === 'group' && statusMsg.textContent.includes('currently offline')) {
    statusMsg.style.display = 'none';
  }
  if (activeTab === 'online') {
    void loadOnlineUsers({ silent: false });
  }
  updateTimerSectionVisibility();
}

function renderOnlineUsersList() {
  const query = onlineFilterInput.value.trim().toLowerCase();
  const others = onlineUsers.filter((u) => !myUserId || String(u.userId) !== String(myUserId));
  tabOnlineUsers.textContent = onlineLoaded ? `Online (${others.length})` : 'Online';

  const selfEntry = onlineUsers.find((u) => myUserId && String(u.userId) === String(myUserId));
  if (myUserId && isListening) {
    onlineSelfNote.textContent = `You are visible online as ${selfEntry?.name || myName || myUserId}.`;
  } else if (myUserId) {
    onlineSelfNote.textContent = 'Inbox disconnected. Check connection or Worker URL.';
  } else {
    onlineSelfNote.textContent = 'Open a logged-in Discord tab to appear in the online list.';
  }

  const filtered = query
    ? others.filter(
        (u) =>
          String(u.name || '').toLowerCase().includes(query) ||
          String(u.userId || '').toLowerCase().includes(query)
      )
    : others;

  onlineUsersList.innerHTML = '';

  if (!onlineLoaded) {
    const empty = document.createElement('div');
    empty.className = 'online-empty';
    empty.textContent = 'Loading online users...';
    onlineUsersList.appendChild(empty);
    return;
  }

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'online-empty';
    empty.textContent =
      others.length === 0
        ? 'No other users are online right now.'
        : 'No online users match your search.';
    onlineUsersList.appendChild(empty);
    return;
  }

  for (const user of filtered) {
    const item = document.createElement('div');
    item.className = 'online-item';

    const meta = document.createElement('div');
    meta.className = 'online-user-meta';

    const nameRow = document.createElement('div');
    nameRow.className = 'online-user-name';
    const dot = document.createElement('span');
    dot.className = 'online-dot';
    const nameText = document.createElement('span');
    nameText.textContent = user.name || 'Discord User';
    nameRow.append(dot, nameText);

    const idRow = document.createElement('div');
    idRow.className = 'online-user-id';
    idRow.textContent = String(user.userId);

    meta.append(nameRow, idRow);

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn btn-primary btn-compact';
    openBtn.textContent = 'Open DM';
    openBtn.addEventListener('click', () => void handleOpenDmWithUser(user, openBtn));

    item.append(meta, openBtn);
    onlineUsersList.appendChild(item);
  }
}

async function loadOnlineUsers({ silent = false } = {}) {
  refreshOnlineBtn.disabled = true;
  if (!onlineLoaded && !silent) {
    renderOnlineUsersList();
  }
  try {
    const res = await chrome.runtime.sendMessage({ action: 'GET_ONLINE_USERS' });
    if (!res?.ok) throw new Error(res?.error || 'Failed to load online users.');
    onlineUsers = Array.isArray(res.users) ? res.users : [];
    if (res.myUserId) myUserId = res.myUserId;
    onlineLoaded = true;
    renderOnlineUsersList();
  } catch (err) {
    if (!silent) {
      onlineUsersList.innerHTML = '';
      const empty = document.createElement('div');
      empty.className = 'online-empty';
      empty.textContent = err.message;
      onlineUsersList.appendChild(empty);
    }
  } finally {
    refreshOnlineBtn.disabled = false;
  }
}

async function handleOpenDmWithUser(user, buttonEl) {
  const originalLabel = buttonEl.textContent;
  buttonEl.disabled = true;
  buttonEl.textContent = 'Opening...';

  try {
    const res = await chrome.runtime.sendMessage({
      action: 'OPEN_DM_CHANNEL',
      targetUserId: user.userId,
      targetName: user.name
    });
    if (!res?.ok) {
      throw new Error(res?.error || 'Failed to open DM.');
    }

    detectedTargetId = res.targetUserId || user.userId;
    detectedTargetName = res.targetName || user.name || 'User';
    isTargetOnline = true;
    targetInfo.textContent = `Target: ${detectedTargetName} (${detectedTargetId}) • Online`;
    setActiveTab('one');
    updateActionButtonsState();
    showStatus(`Opened DM with ${detectedTargetName}. Ready to Swap or Possess.`, 'success');
  } catch (err) {
    showStatus(`Error: ${err.message}`, 'error');
  } finally {
    buttonEl.disabled = false;
    buttonEl.textContent = originalLabel;
  }
}

function renderGoBackButton() {
  if (hasCustomTokens && !lockState?.sessionLocked) {
    goBackRow.style.display = 'flex';
    goBackBtn.disabled = false;
    goOriginalBtn.disabled = false;
  } else {
    goBackRow.style.display = 'none';
  }
}

function renderPossessControl() {
  possessControlPanel.style.display = possessState.isOwner ? 'block' : 'none';
  possessCount.textContent = possessState.connected ? String(possessState.count) : '…';
  possessPanicBtn.disabled =
    !possessState.connected || possessState.count === 0;
}

function updateActionButtonsState() {
  const locked = isLockActive();
  const disabled =
    locked || !detectedTargetId || !isListening || isPendingRequest || isTargetOnline === false;
  for (const btn of ACTION_BUTTONS) {
    btn.disabled = disabled;
  }

  createGroupBtn.disabled = locked || !myUserId;
  joinGroupBtn.disabled = locked || !myUserId;
  if (groupState.connected && groupState.isHost) {
    const memberCount = (groupState.members || []).length;
    startGroupBtn.disabled = locked || memberCount < 2;
  }
}

function renderGroupView() {
  if (!groupState?.connected) {
    groupLobbyOut.style.display = 'block';
    groupLobbyIn.style.display = 'none';
    updateTimerSectionVisibility();
    updateActionButtonsState();
    return;
  }

  groupLobbyOut.style.display = 'none';
  groupLobbyIn.style.display = 'block';
  groupRoomCodeText.textContent = groupState.roomCode || '';

  const members = Array.isArray(groupState.members) ? groupState.members : [];
  groupMembersTitle.textContent = `Members (${members.length})`;
  groupMembersList.innerHTML = '';

  for (const member of members) {
    const row = document.createElement('div');
    row.className = 'group-member-item';

    const nameSpan = document.createElement('span');
    nameSpan.textContent = member.name || 'Discord User';

    const tags = [];
    if (member.isHost) tags.push('Host');
    if (myUserId && String(member.userId) === String(myUserId)) tags.push('You');

    const tagSpan = document.createElement('span');
    tagSpan.className = 'group-member-tag';
    tagSpan.textContent = tags.join(' • ');

    row.appendChild(nameSpan);
    row.appendChild(tagSpan);
    groupMembersList.appendChild(row);
  }

  if (groupState.isHost) {
    startGroupBtn.style.display = 'block';
    groupWaitNote.style.display = 'none';
  } else {
    startGroupBtn.style.display = 'none';
    groupWaitNote.style.display = 'block';
  }

  updateTimerSectionVisibility();
  updateActionButtonsState();
}

function renderLockBanner() {
  if (lockCountdownTimer) {
    clearInterval(lockCountdownTimer);
    lockCountdownTimer = null;
  }

  const update = () => {
    const remaining = (lockState?.lockoutUntil || 0) - Date.now();
    if (remaining <= 0) {
      lockState = { active: false, sessionLocked: false, lockoutUntil: 0 };
      lockBanner.classList.remove('open', 'locked');
      forceStopBtn.style.display = 'none';
      if (lockCountdownTimer) {
        clearInterval(lockCountdownTimer);
        lockCountdownTimer = null;
      }
      updateTimerSectionVisibility();
      updateActionButtonsState();
      return false;
    }

    updateTimerSectionVisibility();
    lockBanner.classList.add('open');

    if (lockState.sessionLocked) {
      lockBanner.classList.add('locked');
      lockTitle.textContent = `Timed Lockout Active — ${formatDuration(remaining)}`;
      lockDesc.textContent =
        'Outgoing requests and Discord Switch Accounts are locked until the timer ends or you Force Stop.';
      forceStopBtn.style.display = 'block';
      forceStopBtn.disabled = false;
    } else {
      lockBanner.classList.remove('locked');
      lockTitle.textContent = `Cooldown Active — ${formatDuration(remaining)}`;
      lockDesc.textContent =
        'Returned to your normal session. Outgoing requests stay disabled until the timer ends (you can still Accept/Decline incoming requests).';
      forceStopBtn.style.display = 'none';
    }

    updateActionButtonsState();
    return true;
  };

  if (update()) {
    lockCountdownTimer = setInterval(() => {
      if (!update()) {
        init();
      }
    }, 1000);
  }
}

function openRequestConfirmModal(mode) {
  if (isLockActive() || !detectedTargetId || isPendingRequest || isTargetOnline === false) return;
  confirmKind = 'request';
  pendingActionMode = mode;
  const mins = getSelectedLockMinutes();
  const prompt = MODE_PROMPTS[mode] || MODE_PROMPTS.swap;
  confirmTitle.textContent = prompt.title;
  confirmDesc.textContent = prompt.desc(
    detectedTargetName,
    detectedTargetId,
    formatMinutesLabel(mins)
  );
  confirmSwapBtn.textContent = 'Confirm';
  confirmSwapBtn.className = 'btn btn-primary';
  setConfirmModalOpen(true);
}

function openForceStopModal() {
  if (!lockState?.sessionLocked) return;
  confirmKind = 'force_stop';
  confirmTitle.textContent = 'Force Stop Timed Lockout?';
  confirmDesc.textContent =
    'You will return to your original Discord session immediately, but the remaining timer will still prevent sending Request Swap, Request Possess, Invite Possess, and Group Swap until it expires.';
  confirmSwapBtn.textContent = 'Force Stop';
  confirmSwapBtn.className = 'btn btn-danger';
  setConfirmModalOpen(true);
}

function openGroupStartModal() {
  const members = groupState.members || [];
  if (isLockActive() || !groupState.connected || !groupState.isHost || members.length < 2) return;
  confirmKind = 'group_start';
  const mins = getSelectedLockMinutes();
  confirmTitle.textContent = 'Start Random Group Swap?';
  confirmDesc.textContent = `Randomly swap Discord sessions among all ${members.length} members in room ${groupState.roomCode}?${formatMinutesLabel(mins)}`;
  confirmSwapBtn.textContent = 'Start Swap';
  confirmSwapBtn.className = 'btn btn-primary';
  setConfirmModalOpen(true);
}

function openPossessPanicModal() {
  if (!possessState.isOwner || !possessState.connected || possessState.count < 1) return;
  confirmKind = 'possess_panic';
  confirmTitle.textContent = 'Return all possess users?';
  confirmDesc.textContent =
    `This will force ${possessState.count} active user${possessState.count === 1 ? '' : 's'} of your session back to their original Discord account.`;
  confirmSwapBtn.textContent = 'Panic: Back all';
  confirmSwapBtn.className = 'btn btn-danger';
  setConfirmModalOpen(true);
}

tabOneOnOne.addEventListener('click', () => setActiveTab('one'));
tabOnlineUsers.addEventListener('click', () => setActiveTab('online'));
tabGroupSwap.addEventListener('click', () => setActiveTab('group'));
refreshOnlineBtn.addEventListener('click', () => void loadOnlineUsers({ silent: false }));
onlineFilterInput.addEventListener('input', renderOnlineUsersList);

lockTimerSelect.addEventListener('change', () => {
  customTimerRow.style.display = lockTimerSelect.value === 'custom' ? 'flex' : 'none';
});

customMinutesInput.addEventListener('change', () => {
  const val = getSelectedLockMinutes();
  customMinutesInput.value = String(val);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'SWAP_STATUS') {
    isPendingRequest = Boolean(msg.pending);
    updateActionButtonsState();
    showStatus(msg.message, getStatusVariant(msg.status));
  } else if (msg.action === 'LOCK_STATE_CHANGED') {
    lockState = msg.lockState || { active: false, sessionLocked: false, lockoutUntil: 0 };
    renderLockBanner();
    renderGoBackButton();
  } else if (msg.action === 'GROUP_STATE_CHANGED') {
    groupState = msg.groupState || { connected: false, roomCode: null, isHost: false, members: [] };
    renderGroupView();
  } else if (msg.action === 'SYNC_STATE_UPDATED') {
    syncState = msg.syncState || { paired: false, code: null, connected: false, deviceCount: 0, devices: [] };
    renderSyncSettingsUI();
  } else if (msg.action === 'POSSESS_STATE_UPDATED') {
    possessState = msg.possessState || { isOwner: false, isParticipant: false, connected: false, count: 0 };
    renderPossessControl();
  }
});

async function init() {
  try {
    const res = await chrome.runtime.sendMessage({ action: 'INIT_POPUP' });
    const settingsRes = await chrome.runtime.sendMessage({ action: 'GET_SETTINGS' });
    if (!settingsRes?.ok) {
      throw new Error(settingsRes?.error || 'Failed to load blocked request users.');
    }
    blockedUsers = Array.isArray(settingsRes.blockedUsers) ? settingsRes.blockedUsers : [];
    myUserId = res?.myUserId || null;
    myName = res?.myName || null;
    if (res?.workerUrl) currentWorkerUrl = res.workerUrl;
    if (res?.defaultWorkerUrl) defaultWorkerUrl = res.defaultWorkerUrl;
    autoAcceptSwapEnabled = Boolean(res?.autoAcceptSwap);
    autoAcceptPossessEnabled = Boolean(res?.autoAcceptPossess);
    autoRejectEnabled = Boolean(res?.autoReject);
    if (res?.syncState) syncState = res.syncState;
    if (res?.possessState) possessState = res.possessState;
    isListening = Boolean(res?.listening);
    isPendingRequest = Boolean(res?.pendingRequest);
    isTargetOnline = typeof res?.targetOnline === 'boolean' ? res.targetOnline : null;
    lockState = res?.lockState || { active: false, sessionLocked: false, lockoutUntil: 0 };
    groupState = res?.groupState || { connected: false, roomCode: null, isHost: false, members: [] };
    hasCustomTokens = Boolean(res?.hasCustomTokens);

    wsBadge.textContent = isListening ? 'Connected' : 'Offline';
    wsBadge.className = isListening ? 'badge connected' : 'badge';

    detectedTargetId = res?.targetUserId || null;
    detectedTargetName = res?.targetName || 'User';

    if (detectedTargetId) {
      const presenceLabel =
        isTargetOnline === true ? ' • Online' : isTargetOnline === false ? ' • Offline' : '';
      targetInfo.textContent = `Target: ${detectedTargetName} (${detectedTargetId})${presenceLabel}`;
    } else if (res?.myUserId) {
      targetInfo.textContent = `Listening (ID: ${res.myUserId}). Open a DM to start.`;
    } else {
      targetInfo.textContent = 'Open a logged-in Discord tab.';
    }
    renderTargetBlockButton();

    if (groupState.connected) {
      setActiveTab('group');
    }

    renderLockBanner();
    renderGoBackButton();
    renderPossessControl();
    renderGroupView();
    renderAutoPolicyUI();
    renderSyncSettingsUI();
    updateActionButtonsState();
    void loadOnlineUsers({ silent: true });

    if (res?.error) {
      showStatus(res.error, 'error');
    } else if (
      activeTab === 'one' &&
      isTargetOnline === false &&
      detectedTargetId &&
      !isLockActive()
    ) {
      showStatus(
        `${detectedTargetName} is currently offline (extension not installed or Discord tab not connected). Requests cannot be sent.`,
        'error'
      );
    } else if (res?.lastSwapStatus?.message) {
      showStatus(res.lastSwapStatus.message, getStatusVariant(res.lastSwapStatus.status));
    }
  } catch (err) {
    showStatus(`Error: ${err.message}`, 'error');
  }
}

swapBtn.addEventListener('click', () => openRequestConfirmModal('swap'));
requestPossessBtn.addEventListener('click', () => openRequestConfirmModal('request_possess'));
invitePossessBtn.addEventListener('click', () => openRequestConfirmModal('invite_possess'));
forceStopBtn.addEventListener('click', openForceStopModal);
possessPanicBtn.addEventListener('click', openPossessPanicModal);

createGroupBtn.addEventListener('click', async () => {
  createGroupBtn.disabled = true;
  joinGroupBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ action: 'CREATE_GROUP_ROOM' });
    if (!res?.ok) throw new Error(res?.error || 'Failed to create group room.');
    groupState = res.groupState;
    renderGroupView();
    showStatus(`Created group room ${groupState.roomCode}. Share the code with partners!`, 'success');
  } catch (err) {
    updateActionButtonsState();
    showStatus(`Error: ${err.message}`, 'error');
  }
});

joinGroupBtn.addEventListener('click', async () => {
  const code = groupCodeInput.value.trim();
  if (!code) {
    showStatus('Enter a room code to join.', 'error');
    return;
  }
  createGroupBtn.disabled = true;
  joinGroupBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ action: 'JOIN_GROUP_ROOM', roomCode: code });
    if (!res?.ok) throw new Error(res?.error || 'Failed to join group room.');
    groupState = res.groupState;
    groupCodeInput.value = '';
    renderGroupView();
    showStatus(`Joined group room ${groupState.roomCode}.`, 'success');
  } catch (err) {
    updateActionButtonsState();
    showStatus(`Error: ${err.message}`, 'error');
  }
});

copyGroupCodeBtn.addEventListener('click', async () => {
  if (!groupState.roomCode) return;
  try {
    await navigator.clipboard.writeText(groupState.roomCode);
    showStatus(`Copied room code ${groupState.roomCode}.`, 'success');
  } catch (_) {
    showStatus(`Room code: ${groupState.roomCode}`, 'info');
  }
});

startGroupBtn.addEventListener('click', openGroupStartModal);

leaveGroupBtn.addEventListener('click', async () => {
  try {
    const res = await chrome.runtime.sendMessage({ action: 'LEAVE_GROUP_ROOM' });
    groupState = res?.groupState || { connected: false, roomCode: null, isHost: false, members: [] };
    renderGroupView();
    showStatus('Left the group room.', 'info');
  } catch (err) {
    showStatus(`Error: ${err.message}`, 'error');
  }
});

async function handleGoBack(target) {
  goBackBtn.disabled = true;
  goOriginalBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ action: 'GO_BACK', target });
    if (!res?.ok) throw new Error(res?.error || 'Failed to return to session.');
    hasCustomTokens = Boolean(res.hasCustomTokens);
    renderGoBackButton();
    showStatus(
      target === 'original'
        ? 'Restoring your original session...'
        : 'Restoring your previous session...',
      'info'
    );
  } catch (err) {
    goBackBtn.disabled = false;
    goOriginalBtn.disabled = false;
    showStatus(`Error: ${err.message}`, 'error');
  }
}

goBackBtn.addEventListener('click', () => handleGoBack('previous'));
goOriginalBtn.addEventListener('click', () => handleGoBack('original'));

cancelSwapBtn.addEventListener('click', () => {
  setConfirmModalOpen(false);
});

confirmSwapBtn.addEventListener('click', async () => {
  setConfirmModalOpen(false);

  if (confirmKind === 'force_stop') {
    forceStopBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ action: 'FORCE_STOP_LOCKOUT' });
      if (!res?.ok) throw new Error(res?.error || 'Failed to force stop lockout.');
      lockState = res.lockState || { active: false, sessionLocked: false, lockoutUntil: 0 };
      renderLockBanner();
      showStatus(
        'Force stopped. Returned to your normal session; remaining cooldown still prevents outgoing requests.',
        'info'
      );
    } catch (err) {
      forceStopBtn.disabled = false;
      showStatus(`Error: ${err.message}`, 'error');
    }
    return;
  }

  if (confirmKind === 'possess_panic') {
    try {
      const res = await chrome.runtime.sendMessage({ action: 'PANIC_POSSESSORS' });
      if (!res?.ok) throw new Error(res?.error || 'Failed to return possess users.');
      showStatus('Panic signal sent. Possess users are returning to their original sessions.', 'info');
    } catch (err) {
      showStatus(`Error: ${err.message}`, 'error');
    }
    return;
  }

  if (confirmKind === 'enable_auto_accept_swap') {
    await applyAutoPolicy({ autoAcceptSwap: true, autoReject: false });
    return;
  }
  if (confirmKind === 'enable_auto_accept_possess') {
    await applyAutoPolicy({ autoAcceptPossess: true, autoReject: false });
    return;
  }

  if (confirmKind === 'group_start') {
    startGroupBtn.disabled = true;
    try {
      const lockMinutes = getSelectedLockMinutes();
      const res = await chrome.runtime.sendMessage({ action: 'START_GROUP_SWAP', lockMinutes });
      if (!res?.ok) throw new Error(res?.error || 'Failed to start group swap.');
      showStatus("Waiting for the room to collect everyone's sessions...", 'info');
    } catch (err) {
      updateActionButtonsState();
      showStatus(`Error: ${err.message}`, 'error');
    }
    return;
  }

  isPendingRequest = true;
  updateActionButtonsState();

  try {
    const mode = pendingActionMode;
    const lockMinutes = getSelectedLockMinutes();
    const res = await chrome.runtime.sendMessage({
      action: 'SEND_SWAP_REQUEST',
      mode,
      lockMinutes,
      targetUserId: detectedTargetId,
      targetName: detectedTargetName
    });
    if (!res?.ok) throw new Error(res?.error || 'Failed to send request.');
    const prompt = MODE_PROMPTS[mode] || MODE_PROMPTS.swap;
    showStatus(prompt.sent(detectedTargetName), 'info');
  } catch (err) {
    isPendingRequest = false;
    updateActionButtonsState();
    showStatus(`Error: ${err.message}`, 'error');
  }
});

function renderSyncSettingsUI() {
  if (!syncState?.paired) {
    syncUnpairedBox.style.display = 'block';
    syncPairedBox.style.display = 'none';
    syncStatusBadge.textContent = 'Not Linked';
    syncStatusBadge.className = 'badge';
    return;
  }

  syncUnpairedBox.style.display = 'none';
  syncPairedBox.style.display = 'block';
  syncCodeDisplay.textContent = syncState.code || '';
  if (syncState.connected) {
    syncStatusBadge.textContent = `Synced (${syncState.deviceCount || 1})`;
    syncStatusBadge.className = 'badge connected';
    const names = Array.isArray(syncState.devices)
      ? syncState.devices.map((d) => d.deviceLabel || 'Device').join(', ')
      : '';
    syncDevicesInfo.textContent = names
      ? `Connected devices: ${names}`
      : 'Connected to Multi-Device Sync room.';
  } else {
    syncStatusBadge.textContent = 'Reconnecting...';
    syncStatusBadge.className = 'badge';
    syncDevicesInfo.textContent = 'Waiting for Sync room connection...';
  }
}

async function handleGenerateSyncCode() {
  settingsError.style.display = 'none';
  settingsError.textContent = '';
  generateSyncCodeBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ action: 'CREATE_SYNC_CODE' });
    if (!res?.ok) throw new Error(res?.error || 'Failed to generate Sync Code.');
    syncState = res.syncState;
    renderSyncSettingsUI();
    try {
      await navigator.clipboard.writeText(syncState.code || '');
      showStatus(`Sync Code generated & copied: ${syncState.code}`, 'success');
    } catch (_) {
      showStatus(`Sync Code generated: ${syncState.code}`, 'success');
    }
  } catch (err) {
    settingsError.textContent = err.message;
    settingsError.style.display = 'block';
  } finally {
    generateSyncCodeBtn.disabled = false;
  }
}

async function handleJoinSyncCode() {
  settingsError.style.display = 'none';
  settingsError.textContent = '';
  const code = syncCodeInput.value.trim();
  if (!code) {
    settingsError.textContent = 'Enter a Sync Code to join.';
    settingsError.style.display = 'block';
    return;
  }
  joinSyncCodeBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ action: 'JOIN_SYNC_CODE', code });
    if (!res?.ok) throw new Error(res?.error || 'Failed to join Sync Code.');
    syncState = res.syncState;
    syncCodeInput.value = '';
    renderSyncSettingsUI();
    showStatus(`Synced with code ${syncState.code}.`, 'success');
  } catch (err) {
    settingsError.textContent = err.message;
    settingsError.style.display = 'block';
  } finally {
    joinSyncCodeBtn.disabled = false;
  }
}

async function handleDisconnectSync(revoke = false) {
  settingsError.style.display = 'none';
  disconnectSyncBtn.disabled = true;
  revokeSyncBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ action: 'DISCONNECT_SYNC_CODE', revoke });
    syncState = res?.syncState || { paired: false, code: null, connected: false, deviceCount: 0, devices: [] };
    renderSyncSettingsUI();
    showStatus(revoke ? 'Sync Code revoked for all devices.' : 'Disconnected from Sync room.', 'info');
  } catch (err) {
    settingsError.textContent = err.message;
    settingsError.style.display = 'block';
  } finally {
    disconnectSyncBtn.disabled = false;
    revokeSyncBtn.disabled = false;
  }
}

async function applyBlockedUsers(nextUsers) {
  settingsError.style.display = 'none';
  settingsError.textContent = '';
  blockUserBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ action: 'SET_BLOCKED_USERS', blockedUsers: nextUsers });
    if (!res?.ok) throw new Error(res?.error || 'Failed to update blocked users.');
    blockedUsers = Array.isArray(res.blockedUsers) ? res.blockedUsers : [];
    renderBlockedUsers();
    renderTargetBlockButton();
    showStatus('Blocked request users updated.', 'info');
  } catch (err) {
    settingsError.textContent = err.message;
    settingsError.style.display = 'block';
    showStatus(err.message || 'Failed to update blocked users.', 'error');
  } finally {
    renderTargetBlockButton();
  }
}

function renderBlockedUsers() {
  blockedUsersList.replaceChildren();
  if (!blockedUsers.length) {
    const empty = document.createElement('div');
    empty.className = 'online-empty';
    empty.textContent = 'No users blocked.';
    blockedUsersList.appendChild(empty);
    return;
  }
  blockedUsers.forEach(user => {
    const row = document.createElement('div');
    row.className = 'online-item';
    const meta = document.createElement('div');
    meta.className = 'online-user-meta';
    const name = document.createElement('div');
    name.className = 'online-user-name';
    name.textContent = user.name;
    const id = document.createElement('div');
    id.className = 'online-user-id';
    id.textContent = user.userId;
    meta.append(name, id);
    const unblock = document.createElement('button');
    unblock.type = 'button';
    unblock.className = 'btn btn-secondary btn-compact';
    unblock.textContent = 'Unblock';
    unblock.addEventListener('click', () => {
      void applyBlockedUsers(blockedUsers.filter(entry => entry.userId !== user.userId));
    });
    row.append(meta, unblock);
    blockedUsersList.appendChild(row);
  });
}

function renderTargetBlockButton() {
  const isBlocked = Boolean(detectedTargetId && blockedUsers.some(user => user.userId === detectedTargetId));
  blockUserBtn.textContent = isBlocked ? 'Blocked' : 'Block Request';
  blockUserBtn.disabled = !detectedTargetId || detectedTargetId === myUserId || isBlocked;
}

function renderAutoPolicyUI() {
  autoAcceptSwapToggle.checked = Boolean(autoAcceptSwapEnabled);
  autoAcceptPossessToggle.checked = Boolean(autoAcceptPossessEnabled);
  autoRejectToggle.checked = Boolean(autoRejectEnabled);

  if (autoAcceptSwapEnabled && autoAcceptPossessEnabled) {
    autoPolicyBadge.style.display = 'block';
    autoPolicyBadge.className = 'policy-banner';
    autoPolicyBadge.textContent = 'Auto-Accept is ON for Swap and Possess (Click to change)';
  } else if (autoAcceptSwapEnabled) {
    autoPolicyBadge.style.display = 'block';
    autoPolicyBadge.className = 'policy-banner';
    autoPolicyBadge.textContent = 'Auto-Accept Swap is ON (Click to change)';
  } else if (autoAcceptPossessEnabled) {
    autoPolicyBadge.style.display = 'block';
    autoPolicyBadge.className = 'policy-banner';
    autoPolicyBadge.textContent = 'Auto-Accept Possess is ON (Click to change)';
  } else if (autoRejectEnabled) {
    autoPolicyBadge.style.display = 'block';
    autoPolicyBadge.className = 'policy-banner reject';
    autoPolicyBadge.textContent = 'Auto-Reject is ON — Incoming requests decline automatically (Click to change)';
  } else {
    autoPolicyBadge.style.display = 'none';
  }
}

async function applyAutoPolicy(payload) {
  settingsError.style.display = 'none';
  settingsError.textContent = '';
  autoAcceptSwapToggle.disabled = true;
  autoAcceptPossessToggle.disabled = true;
  autoRejectToggle.disabled = true;

  try {
    const res = await chrome.runtime.sendMessage({
      action: 'SET_AUTO_POLICY',
      ...payload
    });
    if (!res?.ok) {
      throw new Error(res?.error || 'Failed to update incoming request policy.');
    }
    autoAcceptSwapEnabled = Boolean(res.autoAcceptSwap);
    autoAcceptPossessEnabled = Boolean(res.autoAcceptPossess);
    autoRejectEnabled = Boolean(res.autoReject);
    renderAutoPolicyUI();

    if (autoAcceptSwapEnabled && autoAcceptPossessEnabled) {
      showStatus('Auto-Accept enabled for Swap and Possess requests.', 'info');
    } else if (autoAcceptSwapEnabled) {
      showStatus('Auto-Accept Swap enabled.', 'info');
    } else if (autoAcceptPossessEnabled) {
      showStatus('Auto-Accept Possess enabled.', 'info');
    } else if (autoRejectEnabled) {
      showStatus('Auto-Reject enabled. Incoming requests will be declined automatically.', 'info');
    } else {
      showStatus('Auto-Accept / Auto-Reject disabled. Requests will prompt normally.', 'info');
    }
  } catch (err) {
    renderAutoPolicyUI();
    settingsError.textContent = err.message;
    settingsError.style.display = 'block';
  } finally {
    autoAcceptSwapToggle.disabled = false;
    autoAcceptPossessToggle.disabled = false;
    autoRejectToggle.disabled = false;
  }
}

function openEnableAutoAcceptConfirm(kind) {
  confirmKind = kind === 'swap' ? 'enable_auto_accept_swap' : 'enable_auto_accept_possess';
  confirmTitle.textContent = kind === 'swap' ? 'Enable Auto-Accept Swap?' : 'Enable Auto-Accept Possess?';
  confirmDesc.textContent = kind === 'swap'
    ? 'Anyone who sends a Swap request while Discord is open will be accepted automatically without asking for confirmation. Only enable this with people you trust.'
    : 'Anyone who sends a Possess request or invite while Discord is open will be accepted automatically without asking for confirmation. Only enable this with people you trust.';
  confirmSwapBtn.textContent = kind === 'swap' ? 'Enable Auto-Accept Swap' : 'Enable Auto-Accept Possess';
  confirmSwapBtn.className = 'btn btn-danger';
  setConfirmModalOpen(true);
}

async function openSettingsModal() {
  settingsError.style.display = 'none';
  settingsError.textContent = '';

  try {
    const res = await chrome.runtime.sendMessage({ action: 'GET_SETTINGS' });
    if (res?.ok) {
      currentWorkerUrl = res.workerUrl || currentWorkerUrl;
      defaultWorkerUrl = res.defaultWorkerUrl || defaultWorkerUrl;
      autoAcceptSwapEnabled = Boolean(res.autoAcceptSwap);
      autoAcceptPossessEnabled = Boolean(res.autoAcceptPossess);
      autoRejectEnabled = Boolean(res.autoReject);
      blockedUsers = Array.isArray(res.blockedUsers) ? res.blockedUsers : blockedUsers;
      if (res.syncState) syncState = res.syncState;
    }
  } catch (_) {}

  renderAutoPolicyUI();
  renderBlockedUsers();
  renderTargetBlockButton();
  renderSyncSettingsUI();
  workerUrlInput.value = currentWorkerUrl || defaultWorkerUrl || '';
  settingsHint.textContent = defaultWorkerUrl
    ? `Accepts wss:// or https://. Default: ${defaultWorkerUrl}`
    : 'Accepts wss:// or https://. Saving reconnects immediately.';
  setSettingsModalOpen(true);
  workerUrlInput.focus();
  workerUrlInput.select();
}

function setSettingsBusy(busy) {
  saveSettingsBtn.disabled = busy;
  resetWorkerUrlBtn.disabled = busy;
  cancelSettingsBtn.disabled = busy;
}

async function applyWorkerUrlUpdate({ reset = false } = {}) {
  settingsError.style.display = 'none';
  settingsError.textContent = '';
  setSettingsBusy(true);

  try {
    const res = await chrome.runtime.sendMessage({
      action: 'SET_WORKER_URL',
      workerUrl: workerUrlInput.value,
      reset
    });
    if (!res?.ok) {
      throw new Error(res?.error || 'Failed to update Worker URL.');
    }

    currentWorkerUrl = res.workerUrl;
    defaultWorkerUrl = res.defaultWorkerUrl || defaultWorkerUrl;
    workerUrlInput.value = currentWorkerUrl;
    setSettingsModalOpen(false);

    await init();

    if (res.warning) {
      showStatus(`Saved Worker URL (${res.workerUrl}), but connection issue: ${res.warning}`, 'error');
    } else if (reset) {
      showStatus(`Worker URL reset to default (${res.workerUrl}).`, 'success');
    } else {
      showStatus(`Worker URL updated to ${res.workerUrl}.`, 'success');
    }
  } catch (err) {
    settingsError.textContent = err.message;
    settingsError.style.display = 'block';
  } finally {
    setSettingsBusy(false);
  }
}

settingsBtn.addEventListener('click', openSettingsModal);
generateSyncCodeBtn.addEventListener('click', () => void handleGenerateSyncCode());
joinSyncCodeBtn.addEventListener('click', () => void handleJoinSyncCode());
syncCodeInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    void handleJoinSyncCode();
  }
});
copySyncCodeBtn.addEventListener('click', async () => {
  if (!syncState?.code) return;
  try {
    await navigator.clipboard.writeText(syncState.code);
    showStatus(`Copied Sync Code: ${syncState.code}`, 'success');
  } catch (_) {
    showStatus(`Sync Code: ${syncState.code}`, 'info');
  }
});
disconnectSyncBtn.addEventListener('click', () => void handleDisconnectSync(false));
revokeSyncBtn.addEventListener('click', () => void handleDisconnectSync(true));
autoPolicyBadge.addEventListener('click', openSettingsModal);
blockUserBtn.addEventListener('click', () => {
  if (!detectedTargetId || !detectedTargetName || detectedTargetId === myUserId) return;
  void applyBlockedUsers([...blockedUsers, { userId: detectedTargetId, name: detectedTargetName }]);
});
autoAcceptSwapToggle.addEventListener('change', () => {
  if (autoAcceptSwapToggle.checked) {
    autoAcceptSwapToggle.checked = false;
    openEnableAutoAcceptConfirm('swap');
    return;
  }
  void applyAutoPolicy({ autoAcceptSwap: false });
});
autoAcceptPossessToggle.addEventListener('change', () => {
  if (autoAcceptPossessToggle.checked) {
    autoAcceptPossessToggle.checked = false;
    openEnableAutoAcceptConfirm('possess');
    return;
  }
  void applyAutoPolicy({ autoAcceptPossess: false });
});
autoRejectToggle.addEventListener('change', () => {
  void applyAutoPolicy({
    autoReject: autoRejectToggle.checked
  });
});
cancelSettingsBtn.addEventListener('click', () => {
  setSettingsModalOpen(false);
});
saveSettingsBtn.addEventListener('click', () => applyWorkerUrlUpdate({ reset: false }));
resetWorkerUrlBtn.addEventListener('click', () => applyWorkerUrlUpdate({ reset: true }));
workerUrlInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    applyWorkerUrlUpdate({ reset: false });
  }
});

init();
