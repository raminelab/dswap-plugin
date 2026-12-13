import { DurableObject } from 'cloudflare:workers';

const PRESENCE_ROOM_ID = '__presence__';
const PRESENCE_TTL_MS = 70000;
const PRESENCE_HEARTBEAT_MS = 25000;
const GROUP_ROUND_TIMEOUT_MS = 20000;
const SYNC_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 chars (5 bits/char, no 0/O/1/I)
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store'
};

function normalizeSyncCode(rawCode) {
  return String(rawCode || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function formatSyncCode(cleanCode) {
  return cleanCode.replace(/(.{4})(?=.)/g, '$1-');
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function generateSyncCodeCandidate(ownerUserId = '', attempt = 0) {
  const randomBytes = new Uint8Array(16);
  crypto.getRandomValues(randomBytes);
  const randHex = Array.from(randomBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const seed = `${randHex}:${Date.now()}:${attempt}:${String(ownerUserId || '')}`;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed)));

  let clean = '';
  for (let i = 0; i < 12; i++) {
    clean += SYNC_ALPHABET[digest[i] & 31];
  }
  return formatSyncCode(clean);
}

function randomInt(maxExclusive) {
  const arr = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  let val;
  do {
    crypto.getRandomValues(arr);
    val = arr[0];
  } while (val >= limit);
  return val % maxExclusive;
}

function createDerangement(items) {
  const n = items.length;
  if (n < 2) return null;

  for (let attempt = 0; attempt < 50; attempt++) {
    const copy = items.slice();
    for (let i = n - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    if (copy.every((item, idx) => item.userId !== items[idx].userId)) {
      return copy;
    }
  }

  // Guaranteed single-cycle derangement fallback (Sattolo's algorithm)
  const cycle = items.slice();
  for (let i = n - 1; i > 0; i--) {
    const j = randomInt(i);
    [cycle[i], cycle[j]] = [cycle[j], cycle[i]];
  }
  return cycle;
}

export class SwapRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.presenceMap = null;
    this.swapReqAccepts = new Map();
  }

  async loadPresenceMap() {
    if (!this.presenceMap) {
      const stored = await this.ctx.storage.get('presenceDirectory');
      this.presenceMap = new Map(Object.entries(stored && typeof stored === 'object' ? stored : {}));
    }
    const now = Date.now();
    let pruned = false;
    for (const [uid, entry] of this.presenceMap.entries()) {
      if (!entry || now - (entry.updatedAt || 0) > PRESENCE_TTL_MS) {
        this.presenceMap.delete(uid);
        pruned = true;
      }
    }
    if (pruned) {
      await this.ctx.storage.put('presenceDirectory', Object.fromEntries(this.presenceMap));
    }
    return this.presenceMap;
  }

  async reportPresence(action, payload) {
    if (!this.env?.SWAP_ROOM || !payload?.userId || payload.userId === PRESENCE_ROOM_ID) return;
    try {
      const stub = this.env.SWAP_ROOM.get(this.env.SWAP_ROOM.idFromName(PRESENCE_ROOM_ID));
      await stub.fetch(`https://presence.internal/presence/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch (_) {
      // Presence reporting is best-effort and must not disrupt 1-on-1 signaling.
    }
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/presence/upsert' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      const userId = body?.userId ? String(body.userId) : '';
      if (!userId || userId === PRESENCE_ROOM_ID) {
        return new Response('Invalid userId', { status: 400 });
      }
      const map = await this.loadPresenceMap();
      const existing = map.get(userId);
      const rawName = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 64) : null;
      map.set(userId, {
        userId,
        name: rawName || existing?.name || 'Discord User',
        updatedAt: Date.now()
      });
      await this.ctx.storage.put('presenceDirectory', Object.fromEntries(map));
      return Response.json({ ok: true });
    }

    if (url.pathname === '/presence/remove' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      const userId = body?.userId ? String(body.userId) : '';
      if (!userId) return Response.json({ ok: false });
      const map = await this.loadPresenceMap();
      if (map.delete(userId)) {
        await this.ctx.storage.put('presenceDirectory', Object.fromEntries(map));
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === '/online') {
      const map = await this.loadPresenceMap();
      const users = Array.from(map.values()).sort((a, b) =>
        String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' })
      );
      return Response.json({ users }, { headers: CORS_HEADERS });
    }

    if (url.pathname === '/status') {
      const inboxPeers = this.ctx.getWebSockets('inbox');
      const online = inboxPeers.some((ws) => ws.readyState === WebSocket.OPEN);
      return Response.json({ online }, { headers: CORS_HEADERS });
    }

    if (url.pathname === '/sync/init' && request.method === 'POST') {
      const existing = await this.ctx.storage.get('syncMeta');
      if (existing) {
        return Response.json({ ok: false, error: 'Collision' }, { status: 409, headers: CORS_HEADERS });
      }
      const body = await request.json().catch(() => null);
      const ownerUserId = body?.ownerUserId ? String(body.ownerUserId) : null;
      const syncMeta = {
        ownerUserId,
        createdAt: Date.now(),
        rev: 0,
        state: {
          action: 'idle',
          targetToken: null,
          targetUserId: null,
          lockUntil: 0,
          sessionLocked: false,
          swapMode: null,
          eventId: null,
          updatedAt: Date.now()
        }
      };
      await this.ctx.storage.put('syncMeta', syncMeta);
      return Response.json({ ok: true, ownerUserId, rev: 0, state: syncMeta.state }, { headers: CORS_HEADERS });
    }

    if (url.pathname === '/possess/init' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      const ownerSecret = typeof body?.ownerSecret === 'string' ? body.ownerSecret : '';
      const participantSecret = typeof body?.participantSecret === 'string' ? body.participantSecret : '';
      if (!/^[a-f0-9]{64}$/i.test(ownerSecret) || !/^[a-f0-9]{64}$/i.test(participantSecret)) {
        return Response.json({ ok: false, error: 'Invalid possess session credentials.' }, { status: 400, headers: CORS_HEADERS });
      }
      const meta = await this.ctx.storage.get('possessMeta');
      const ownerSecretHash = await sha256Hex(ownerSecret);
      const participantSecretHash = await sha256Hex(participantSecret);
      if (meta) {
        if (meta.ownerSecretHash !== ownerSecretHash || meta.participantSecretHash !== participantSecretHash) {
          return Response.json({ ok: false, error: 'Possess session already initialized.' }, { status: 409, headers: CORS_HEADERS });
        }
      } else {
        await this.ctx.storage.put('possessMeta', { ownerSecretHash, participantSecretHash });
      }
      return Response.json({ ok: true }, { headers: CORS_HEADERS });
    }

    if (url.pathname === '/sync/check' && request.method === 'POST') {
      const syncMeta = await this.ctx.storage.get('syncMeta');
      if (!syncMeta) {
        return Response.json(
          { ok: false, error: 'Sync code not found or has been revoked.' },
          { status: 404, headers: CORS_HEADERS }
        );
      }
      const body = await request.json().catch(() => null);
      const reqUserId = body?.userId ? String(body.userId) : null;
      if (syncMeta.ownerUserId && reqUserId && syncMeta.ownerUserId !== reqUserId) {
        return Response.json(
          {
            ok: false,
            error: `This Sync Code is bound to Discord User ID ${syncMeta.ownerUserId}. Switch to that original account first.`
          },
          { status: 403, headers: CORS_HEADERS }
        );
      }
      return Response.json(
        { ok: true, ownerUserId: syncMeta.ownerUserId, rev: syncMeta.rev, state: syncMeta.state },
        { headers: CORS_HEADERS }
      );
    }

    if (url.pathname === '/sync/revoke-room' && request.method === 'POST') {
      await this.ctx.storage.delete('syncMeta');
      for (const sock of this.ctx.getWebSockets('sync')) {
        try {
          sock.send(JSON.stringify({ type: 'SYNC_REVOKED' }));
        } catch (_) {}
        try {
          sock.close(4001, 'SYNC_REVOKED');
        } catch (_) {}
      }
      return Response.json({ ok: true }, { headers: CORS_HEADERS });
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426, headers: CORS_HEADERS });
    }

    const rawRole = url.searchParams.get('role');
    const role =
      rawRole === 'inbox'
        ? 'inbox'
        : rawRole === 'group'
          ? 'group'
          : rawRole === 'sync'
            ? 'sync'
            : rawRole === 'possess'
              ? 'possess'
              : 'outbox';

    if (role === 'sync') {
      const syncMeta = await this.ctx.storage.get('syncMeta');
      if (!syncMeta) {
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        server.accept();
        try {
          server.send(JSON.stringify({ type: 'SYNC_REVOKED' }));
        } catch (_) {}
        try {
          server.close(4001, 'SYNC_REVOKED');
        } catch (_) {}
        return new Response(null, { status: 101, webSocket: client });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ['sync']);
      const deviceId = (url.searchParams.get('deviceId') || Math.random().toString(36).slice(2, 10)).slice(0, 64);
      const deviceLabel = (url.searchParams.get('deviceLabel') || 'Device').slice(0, 40);
      server.serializeAttachment({
        role: 'sync',
        deviceId,
        deviceLabel,
        joinedAt: Date.now()
      });
      const devices = this.getSyncDevices(server);
      devices.push({ deviceId, deviceLabel });
      try {
        server.send(
          JSON.stringify({
            type: 'SYNC_SNAPSHOT',
            ownerUserId: syncMeta.ownerUserId,
            rev: syncMeta.rev,
            state: syncMeta.state,
            devices
          })
        );
      } catch (_) {}
      this.broadcastSyncDevices(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === 'possess') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ['possess']);
      server.serializeAttachment({ role: 'pending' });
      return new Response(null, { status: 101, webSocket: client });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [role]);

    if (role === 'inbox') {
      const roomUserId = url.searchParams.get('room') || '';
      const rawName = url.searchParams.get('name');
      const cleanName =
        typeof rawName === 'string' && rawName.trim() ? rawName.trim().slice(0, 64) : 'Discord User';
      const now = Date.now();
      server.serializeAttachment({
        role: 'inbox',
        userId: roomUserId,
        name: cleanName,
        lastReportedAt: now
      });
      if (roomUserId && roomUserId !== PRESENCE_ROOM_ID) {
        this.ctx.waitUntil(this.reportPresence('upsert', { userId: roomUserId, name: cleanName }));
      }
    } else if (role === 'group') {
      server.serializeAttachment({
        role: 'group',
        userId: null,
        name: null,
        isHost: false,
        joinedAt: Date.now(),
        roundId: null,
        submittedToken: null
      });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  getGroupEntries() {
    const sockets = this.ctx.getWebSockets('group');
    const entries = [];
    for (const sock of sockets) {
      if (sock.readyState !== WebSocket.OPEN) continue;
      const att = sock.deserializeAttachment() || {};
      if (att.userId) {
        entries.push({ ws: sock, att });
      }
    }
    entries.sort((a, b) => (a.att.joinedAt || 0) - (b.att.joinedAt || 0));
    return entries;
  }

  ensureGroupHost(entries) {
    if (entries.length === 0) return;
    if (entries.some((e) => e.att.isHost)) return;
    entries[0].att.isHost = true;
    entries[0].ws.serializeAttachment(entries[0].att);
  }

  broadcastGroupState(entries) {
    this.ensureGroupHost(entries);
    const members = entries.map((e) => ({
      userId: e.att.userId,
      name: e.att.name || 'Discord User',
      isHost: Boolean(e.att.isHost)
    }));
    const payload = JSON.stringify({ type: 'GROUP_STATE', members });
    for (const { ws } of entries) {
      try {
        ws.send(payload);
      } catch (_) {}
    }
  }

  broadcastGroupError(entries, message) {
    const payload = JSON.stringify({ type: 'GROUP_ERROR', message });
    for (const { ws } of entries) {
      try {
        ws.send(payload);
      } catch (_) {}
    }
  }

  async tryFinalizeGroupRound() {
    const round = await this.ctx.storage.get('groupRound');
    if (!round) return;

    const entries = this.getGroupEntries();
    if (entries.length < 2) {
      await this.cancelGroupRound(round, entries, 'Not enough members left in the room to complete the swap.');
      return;
    }

    const expectedSet = new Set(round.expectedUserIds || []);
    const participants = entries.filter((e) => expectedSet.has(e.att.userId));
    if (participants.length < 2) {
      await this.cancelGroupRound(round, entries, 'Group swap canceled because participants left.');
      return;
    }

    const allSubmitted = participants.every(
      (p) => p.att.roundId === round.roundId && Boolean(p.att.submittedToken)
    );
    if (!allSubmitted) return;

    const assigned = createDerangement(
      participants.map((p) => ({
        ws: p.ws,
        userId: p.att.userId,
        name: p.att.name || 'Discord User',
        token: p.att.submittedToken,
        possessSession: p.att.submittedPossessSession || null
      }))
    );

    await this.ctx.storage.delete('groupRound');
    await this.ctx.storage.deleteAlarm();
    for (const p of participants) {
      p.att.roundId = null;
      p.att.submittedToken = null;
      p.att.submittedPossessSession = null;
      p.ws.serializeAttachment(p.att);
    }

    if (!assigned) {
      this.broadcastGroupError(entries, 'Failed to shuffle participants.');
      return;
    }

    for (let i = 0; i < participants.length; i++) {
      const targetWs = participants[i].ws;
      const giver = assigned[i];
      try {
        targetWs.send(
          JSON.stringify({
            type: 'GROUP_ASSIGNMENT',
            roundId: round.roundId,
            token: giver.token,
            fromUserId: giver.userId,
            fromName: giver.name,
            lockMinutes: round.lockMinutes || 0,
            possessSession: giver.possessSession
          })
        );
      } catch (_) {}
    }
  }

  async cancelGroupRound(round, entries, message) {
    await this.ctx.storage.delete('groupRound');
    await this.ctx.storage.deleteAlarm();
    for (const entry of entries) {
      if (entry.att.roundId !== round.roundId) continue;
      entry.att.roundId = null;
      entry.att.submittedToken = null;
      entry.att.submittedPossessSession = null;
      entry.ws.serializeAttachment(entry.att);
    }
    this.broadcastGroupError(entries, message);
  }

  async alarm() {
    const round = await this.ctx.storage.get('groupRound');
    if (!round) return;

    const deadlineAt = round.deadlineAt || round.startedAt + GROUP_ROUND_TIMEOUT_MS;
    if (Date.now() < deadlineAt) {
      await this.ctx.storage.setAlarm(deadlineAt);
      return;
    }

    await this.cancelGroupRound(
      round,
      this.getGroupEntries(),
      'Group swap timed out because a participant did not submit a session. Check that everyone is connected and unlocked, then try again.'
    );
  }

  async handleGroupMessage(ws, data) {
    if (data.type === 'GROUP_JOIN') {
      const userId = data.userId ? String(data.userId) : null;
      if (!userId) return;

      // Replace any existing connection for the same userId in this room
      for (const existing of this.getGroupEntries()) {
        if (existing.ws !== ws && existing.att.userId === userId) {
          try {
            existing.ws.close(1000, 'Replaced by newer connection');
          } catch (_) {}
        }
      }

      const currentEntries = this.getGroupEntries().filter((e) => e.ws !== ws);
      const hasHost = currentEntries.some((e) => e.att.isHost);
      const nextAtt = {
        role: 'group',
        userId,
        name: data.name || 'Discord User',
        isHost: !hasHost && Boolean(data.isHost || currentEntries.length === 0),
        joinedAt: Date.now(),
        roundId: null,
        submittedToken: null,
        submittedPossessSession: null
      };
      ws.serializeAttachment(nextAtt);
      this.broadcastGroupState(this.getGroupEntries());
      return;
    }

    const att = ws.deserializeAttachment() || {};
    if (!att.userId) return;

    if (data.type === 'GROUP_START_SWAP') {
      const entries = this.getGroupEntries();
      this.ensureGroupHost(entries);
      const freshAtt = ws.deserializeAttachment() || att;
      if (!freshAtt.isHost) {
        ws.send(JSON.stringify({ type: 'GROUP_ERROR', message: 'Only the room host can start the swap.' }));
        return;
      }
      if (entries.length < 2) {
        ws.send(JSON.stringify({ type: 'GROUP_ERROR', message: 'Need at least 2 members to start.' }));
        return;
      }

      const existingRound = await this.ctx.storage.get('groupRound');
      if (existingRound) {
        const deadlineAt = existingRound.deadlineAt || existingRound.startedAt + GROUP_ROUND_TIMEOUT_MS;
        if (Date.now() < deadlineAt) {
          ws.send(JSON.stringify({ type: 'GROUP_ERROR', message: 'A group swap is already in progress.' }));
          return;
        }
        await this.cancelGroupRound(
          existingRound,
          this.getGroupEntries(),
          'The previous group swap timed out. You can start a new swap now.'
        );
      }

      const roundId = Math.random().toString(36).slice(2, 10);
      const lockMinutes = Math.max(0, Math.min(1440, Math.floor(Number(data.lockMinutes) || 0)));
      const startedAt = Date.now();
      const round = {
        roundId,
        lockMinutes,
        startedAt,
        deadlineAt: startedAt + GROUP_ROUND_TIMEOUT_MS,
        expectedUserIds: entries.map((e) => e.att.userId)
      };
      await this.ctx.storage.put('groupRound', round);
      await this.ctx.storage.setAlarm(round.deadlineAt);

      for (const e of entries) {
        e.att.roundId = null;
        e.att.submittedToken = null;
        e.att.submittedPossessSession = null;
        e.ws.serializeAttachment(e.att);
        try {
          e.ws.send(
            JSON.stringify({
              type: 'GROUP_COLLECT_TOKENS',
              roundId,
              lockMinutes,
              hostName: freshAtt.name || 'Host'
            })
          );
        } catch (_) {}
      }
      return;
    }

    if (data.type === 'GROUP_TOKEN_ERROR') {
      const round = await this.ctx.storage.get('groupRound');
      const expectedSet = new Set(round?.expectedUserIds || []);
      if (!round || data.roundId !== round.roundId || !expectedSet.has(att.userId)) return;
      const detail =
        typeof data.message === 'string' && data.message.trim()
          ? `Group swap canceled: ${data.message.trim().slice(0, 180)}`
          : 'Group swap canceled because a participant could not submit a session.';
      await this.cancelGroupRound(round, this.getGroupEntries(), detail);
      return;
    }

    if (data.type === 'GROUP_SUBMIT_TOKEN') {
      const round = await this.ctx.storage.get('groupRound');
      const expectedSet = new Set(round?.expectedUserIds || []);
      if (!round || data.roundId !== round.roundId || !expectedSet.has(att.userId) || !data.token) return;
      att.roundId = data.roundId;
      att.submittedToken = data.token;
      att.submittedPossessSession =
        typeof data.possessSession?.roomId === 'string' &&
        /^[a-f0-9]{64}$/i.test(data.possessSession.roomId) &&
        typeof data.possessSession?.secret === 'string' &&
        /^[a-f0-9]{64}$/i.test(data.possessSession.secret)
          ? { roomId: data.possessSession.roomId, secret: data.possessSession.secret }
          : null;
      ws.serializeAttachment(att);
      await this.tryFinalizeGroupRound();
    }
  }

  getSyncDevices(excludeWs = null) {
    const devices = [];
    for (const sock of this.ctx.getWebSockets('sync')) {
      if (sock === excludeWs || sock.readyState !== WebSocket.OPEN) continue;
      const att = sock.deserializeAttachment() || {};
      if (att.deviceId) {
        devices.push({ deviceId: att.deviceId, deviceLabel: att.deviceLabel || 'Device' });
      }
    }
    return devices;
  }

  broadcastSyncDevices(excludeWs = null) {
    const allDevices = this.getSyncDevices(null);
    const payload = JSON.stringify({ type: 'SYNC_DEVICES', devices: allDevices });
    for (const sock of this.ctx.getWebSockets('sync')) {
      if (sock === excludeWs || sock.readyState !== WebSocket.OPEN) continue;
      try {
        sock.send(payload);
      } catch (_) {}
    }
  }

  async handleSyncMessage(ws, data) {
    if (data?.type !== 'SYNC_PUBLISH' || !data.state || typeof data.state !== 'object') return;
    const syncMeta = await this.ctx.storage.get('syncMeta');
    if (!syncMeta) return;

    const att = ws.deserializeAttachment() || {};
    const nextState = {
      action: typeof data.state.action === 'string' ? data.state.action : 'idle',
      targetToken: typeof data.state.targetToken === 'string' ? data.state.targetToken : null,
      targetUserId: data.state.targetUserId ? String(data.state.targetUserId) : null,
      lockUntil: Number(data.state.lockUntil) || 0,
      sessionLocked: Boolean(data.state.sessionLocked),
      swapMode: typeof data.state.swapMode === 'string' ? data.state.swapMode : null,
      eventId: typeof data.state.eventId === 'string' ? data.state.eventId : `evt_${Date.now()}`,
      updatedAt: Date.now()
    };

    syncMeta.rev = (syncMeta.rev || 0) + 1;
    syncMeta.state = nextState;
    await this.ctx.storage.put('syncMeta', syncMeta);

    const broadcastPayload = JSON.stringify({
      type: 'SYNC_STATE',
      rev: syncMeta.rev,
      originDeviceId: att.deviceId || null,
      state: syncMeta.state
    });

    for (const sock of this.ctx.getWebSockets('sync')) {
      if (sock === ws || sock.readyState !== WebSocket.OPEN) continue;
      try {
        sock.send(broadcastPayload);
      } catch (_) {}
    }
  }

  getPossessCount() {
    return this.ctx.getWebSockets('possess').filter((sock) => {
      if (sock.readyState !== WebSocket.OPEN) return false;
      return (sock.deserializeAttachment() || {}).role === 'participant';
    }).length;
  }

  broadcastPossessCount() {
    const payload = JSON.stringify({ type: 'POSSESS_COUNT', count: this.getPossessCount() });
    for (const sock of this.ctx.getWebSockets('possess')) {
      if (sock.readyState !== WebSocket.OPEN) continue;
      if ((sock.deserializeAttachment() || {}).role !== 'owner') continue;
      try {
        sock.send(payload);
      } catch (_) {}
    }
  }

  async handlePossessMessage(ws, data) {
    const meta = await this.ctx.storage.get('possessMeta');
    const att = ws.deserializeAttachment() || {};
    if (!meta) {
      try {
        ws.send(JSON.stringify({ type: 'POSSESS_ERROR', error: 'Possess session is unavailable.' }));
        ws.close(4004, 'POSSESS_UNAVAILABLE');
      } catch (_) {}
      return;
    }

    if (att.role === 'pending') {
      const role = data?.type === 'POSSESS_OWNER_AUTH'
        ? 'owner'
        : data?.type === 'POSSESS_PARTICIPANT_AUTH'
          ? 'participant'
          : null;
      const secret = typeof data?.secret === 'string' ? data.secret : '';
      if (!role || !/^[a-f0-9]{64}$/i.test(secret)) {
        try {
          ws.close(4003, 'POSSESS_UNAUTHORIZED');
        } catch (_) {}
        return;
      }

      const expectedHash = role === 'owner' ? meta.ownerSecretHash : meta.participantSecretHash;
      if ((await sha256Hex(secret)) !== expectedHash) {
        try {
          ws.send(JSON.stringify({ type: 'POSSESS_ERROR', error: 'Possess session authorization failed.' }));
          ws.close(4003, 'POSSESS_UNAUTHORIZED');
        } catch (_) {}
        return;
      }

      att.role = role;
      ws.serializeAttachment(att);
      if (await this.ctx.storage.get('possessRevoked')) {
        try {
          ws.send(JSON.stringify({
            type: role === 'participant' ? 'POSSESS_BACK_ORIGINAL' : 'POSSESS_SESSION_REVOKED'
          }));
        } catch (_) {}
        return;
      }
      try {
        ws.send(JSON.stringify({ type: 'POSSESS_READY', count: this.getPossessCount() }));
      } catch (_) {}
      this.broadcastPossessCount();
      return;
    }

    if (att.role === 'owner' && data?.type === 'POSSESS_PANIC') {
      await this.ctx.storage.put('possessRevoked', true);
      const payload = JSON.stringify({ type: 'POSSESS_BACK_ORIGINAL' });
      for (const sock of this.ctx.getWebSockets('possess')) {
        if (sock.readyState !== WebSocket.OPEN) continue;
        if ((sock.deserializeAttachment() || {}).role !== 'participant') continue;
        try {
          sock.send(payload);
        } catch (_) {}
      }
      try {
        ws.send(JSON.stringify({ type: 'POSSESS_PANIC_ACK' }));
      } catch (_) {}
    }
  }

  async webSocketMessage(ws, message) {
    const tags = this.ctx.getTags(ws);

    if (message === 'PING') {
      if (tags.includes('inbox')) {
        const att = ws.deserializeAttachment() || {};
        const now = Date.now();
        if (att.userId && now - (att.lastReportedAt || 0) >= PRESENCE_HEARTBEAT_MS) {
          att.lastReportedAt = now;
          ws.serializeAttachment(att);
          this.ctx.waitUntil(
            this.reportPresence('upsert', { userId: att.userId, name: att.name || 'Discord User' })
          );
        }
      }
      try {
        ws.send('PONG');
      } catch (_) {}
      return;
    }

    if (tags.includes('sync')) {
      try {
        const data = JSON.parse(message);
        await this.handleSyncMessage(ws, data);
      } catch (_) {}
      return;
    }

    if (tags.includes('possess')) {
      try {
        await this.handlePossessMessage(ws, JSON.parse(message));
      } catch (_) {}
      return;
    }

    if (tags.includes('inbox')) {
      try {
        const parsed = JSON.parse(message);
        if (parsed?.type === 'PRESENCE_UPDATE') {
          const att = ws.deserializeAttachment() || {};
          const nextName =
            typeof parsed.name === 'string' && parsed.name.trim()
              ? parsed.name.trim().slice(0, 64)
              : null;
          if (att.userId && nextName && nextName !== att.name) {
            att.name = nextName;
            att.lastReportedAt = Date.now();
            ws.serializeAttachment(att);
            this.ctx.waitUntil(this.reportPresence('upsert', { userId: att.userId, name: nextName }));
          }
          return;
        }
      } catch (_) {}
    }

    if (tags.includes('group')) {
      try {
        const data = JSON.parse(message);
        await this.handleGroupMessage(ws, data);
      } catch (_) {}
      return;
    }

    try {
      const parsedSignal = JSON.parse(message);
      const reqId = parsedSignal?.reqId ? String(parsedSignal.reqId) : null;
      const now = Date.now();
      for (const [k, v] of this.swapReqAccepts.entries()) {
        if (!v || now - v.ts > 300000 || v.ws?.readyState !== WebSocket.OPEN) {
          this.swapReqAccepts.delete(k);
        }
      }

      if (reqId && parsedSignal?.type === 'SWAP_ACCEPT') {
        const existing = this.swapReqAccepts.get(reqId);
        if (existing && existing.ws !== ws && existing.ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(
              JSON.stringify({
                type: 'SWAP_HANDLED_ELSEWHERE',
                reqId,
                reason: 'Swap was already accepted on another device.'
              })
            );
          } catch (_) {}
          return;
        }
        this.swapReqAccepts.set(reqId, { ws, ts: now });
        const handledNotice = JSON.stringify({
          type: 'SWAP_HANDLED_ELSEWHERE',
          reqId,
          reason: 'Swap accepted on another device.'
        });
        for (const peer of this.ctx.getWebSockets()) {
          if (peer === ws || peer.readyState !== WebSocket.OPEN) continue;
          const peerTags = this.ctx.getTags(peer);
          try {
            if (peerTags.includes('inbox')) {
              peer.send(handledNotice);
            } else if (!peerTags.includes('sync') && !peerTags.includes('group')) {
              peer.send(message);
            }
          } catch (_) {}
        }
        return;
      }

      if (reqId && parsedSignal?.type === 'SWAP_DECLINE') {
        const existing = this.swapReqAccepts.get(reqId);
        if (existing) {
          if (tags.includes('inbox')) {
            try {
              ws.send(
                JSON.stringify({
                  type: 'SWAP_HANDLED_ELSEWHERE',
                  reqId,
                  reason: 'Swap was already accepted on another device.'
                })
              );
            } catch (_) {}
          }
          return;
        }
        if (tags.includes('inbox')) {
          const handledNotice = JSON.stringify({
            type: 'SWAP_HANDLED_ELSEWHERE',
            reqId,
            reason: 'Swap declined on another device.'
          });
          for (const peer of this.ctx.getWebSockets()) {
            if (peer === ws || peer.readyState !== WebSocket.OPEN) continue;
            const peerTags = this.ctx.getTags(peer);
            try {
              if (peerTags.includes('inbox')) {
                peer.send(handledNotice);
              } else if (!peerTags.includes('sync') && !peerTags.includes('group')) {
                peer.send(message);
              }
            } catch (_) {}
          }
          return;
        }
      }

      if (reqId && parsedSignal?.type === 'SWAP_COUNTER') {
        const accepted = this.swapReqAccepts.get(reqId);
        if (accepted?.ws && accepted.ws !== ws && accepted.ws.readyState === WebSocket.OPEN) {
          this.swapReqAccepts.delete(reqId);
          try {
            accepted.ws.send(message);
          } catch (_) {}
          return;
        }
        this.swapReqAccepts.delete(reqId);
      }

      if (reqId && (parsedSignal?.type === 'SWAP_CANCEL' || parsedSignal?.type === 'SWAP_EXPIRED')) {
        this.swapReqAccepts.delete(reqId);
      }
    } catch (_) {}

    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== ws) {
        const peerTags = this.ctx.getTags(peer);
        if (peerTags.includes('sync') || peerTags.includes('group')) continue;
        try {
          peer.send(message);
        } catch (_) {
          // Ignore closed sockets
        }
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    const tags = this.ctx.getTags(ws);
    try {
      ws.close(code, reason);
    } catch (_) {
      // Ignore already closed sockets
    }
    if (tags.includes('inbox')) {
      const att = ws.deserializeAttachment() || {};
      const stillOpen = this.ctx
        .getWebSockets('inbox')
        .some((sock) => sock !== ws && sock.readyState === WebSocket.OPEN);
      if (att.userId && !stillOpen) {
        await this.reportPresence('remove', { userId: att.userId });
      }
    }
    if (tags.includes('sync')) {
      this.broadcastSyncDevices(ws);
    }
    if (tags.includes('possess')) {
      this.broadcastPossessCount();
    }
    if (tags.includes('group')) {
      const entries = this.getGroupEntries().filter((e) => e.ws !== ws);
      this.broadcastGroupState(entries);
      await this.tryFinalizeGroupRound();
    }
  }

  async webSocketError(ws) {
    const tags = this.ctx.getTags(ws);
    if (tags.includes('inbox')) {
      const att = ws.deserializeAttachment() || {};
      const stillOpen = this.ctx
        .getWebSockets('inbox')
        .some((sock) => sock !== ws && sock.readyState === WebSocket.OPEN);
      if (att.userId && !stillOpen) {
        await this.reportPresence('remove', { userId: att.userId });
      }
    }
    if (tags.includes('sync')) {
      this.broadcastSyncDevices(ws);
    }
    if (tags.includes('possess')) {
      this.broadcastPossessCount();
    }
    if (tags.includes('group')) {
      const entries = this.getGroupEntries().filter((e) => e.ws !== ws);
      this.broadcastGroupState(entries);
      await this.tryFinalizeGroupRound();
    }
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    try {
      if (url.pathname === '/possess/init' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        const roomId = typeof body?.roomId === 'string' ? body.roomId : '';
        const ownerSecret = typeof body?.ownerSecret === 'string' ? body.ownerSecret : '';
        const participantSecret = typeof body?.participantSecret === 'string' ? body.participantSecret : '';
        if (!/^[a-f0-9]{64}$/i.test(roomId)) {
          return Response.json({ ok: false, error: 'Invalid possess session ID.' }, { status: 400, headers: CORS_HEADERS });
        }
        const stub = env.SWAP_ROOM.get(env.SWAP_ROOM.idFromName(`possess:${roomId}`));
        return await stub.fetch('https://possess.internal/possess/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ownerSecret, participantSecret })
        });
      }

      if (url.pathname === '/sync/create' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        const ownerUserId = body?.ownerUserId ? String(body.ownerUserId) : null;

        for (let attempt = 0; attempt < 8; attempt++) {
          const code = await generateSyncCodeCandidate(ownerUserId || '', attempt);
          const clean = normalizeSyncCode(code);
          const codeHash = await sha256Hex(clean);
          const roomName = `sync:${codeHash}`;
          const stub = env.SWAP_ROOM.get(env.SWAP_ROOM.idFromName(roomName));
          const initRes = await stub.fetch('https://sync.internal/sync/init', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ownerUserId })
          });
          if (initRes.status === 409) {
            continue;
          }
          const data = await initRes.json();
          return Response.json(
            {
              ok: true,
              code,
              codeHash,
              ownerUserId: data.ownerUserId,
              rev: data.rev,
              state: data.state
            },
            { headers: CORS_HEADERS }
          );
        }

        return Response.json(
          { ok: false, error: 'Could not allocate a unique Sync Code. Try again.' },
          { status: 503, headers: CORS_HEADERS }
        );
      }

      if (url.pathname === '/sync/join' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        const clean = normalizeSyncCode(body?.code);
        if (clean.length < 8) {
          return Response.json(
            { ok: false, error: 'Sync code must be at least 8 characters.' },
            { status: 400, headers: CORS_HEADERS }
          );
        }
        const codeHash = await sha256Hex(clean);
        const roomName = `sync:${codeHash}`;
        const stub = env.SWAP_ROOM.get(env.SWAP_ROOM.idFromName(roomName));
        const checkRes = await stub.fetch('https://sync.internal/sync/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: body?.userId ? String(body.userId) : null })
        });
        const checkData = await checkRes.json();
        if (!checkRes.ok || !checkData?.ok) {
          return Response.json(
            { ok: false, error: checkData?.error || 'Invalid sync code.' },
            { status: checkRes.status || 400, headers: CORS_HEADERS }
          );
        }
        return Response.json(
          {
            ok: true,
            code: formatSyncCode(clean),
            codeHash,
            ownerUserId: checkData.ownerUserId,
            rev: checkData.rev,
            state: checkData.state
          },
          { headers: CORS_HEADERS }
        );
      }

      if (url.pathname === '/sync/revoke' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        const clean = normalizeSyncCode(body?.code);
        const rawHash = typeof body?.codeHash === 'string' ? body.codeHash.trim().toLowerCase() : '';
        let targetHash = /^[a-f0-9]{64}$/.test(rawHash) ? rawHash : '';
        if (!targetHash && clean.length >= 8) {
          targetHash = await sha256Hex(clean);
        }
        if (targetHash) {
          const stub = env.SWAP_ROOM.get(env.SWAP_ROOM.idFromName(`sync:${targetHash}`));
          await stub.fetch('https://sync.internal/sync/revoke-room', { method: 'POST' });
        }
        return Response.json({ ok: true }, { headers: CORS_HEADERS });
      }

      if (url.pathname === '/online') {
        const id = env.SWAP_ROOM.idFromName(PRESENCE_ROOM_ID);
        const stub = env.SWAP_ROOM.get(id);
        return await stub.fetch(request);
      }
      if (url.pathname === '/ws' || url.pathname === '/status') {
        const room = url.searchParams.get('room') || 'default';
        const id = env.SWAP_ROOM.idFromName(room);
        const stub = env.SWAP_ROOM.get(id);
        return await stub.fetch(request);
      }
      return new Response('Discord Swap Worker is running.', {
        status: 200,
        headers: CORS_HEADERS
      });
    } catch (err) {
      return Response.json(
        { error: err?.message || 'Worker error' },
        { status: 500, headers: CORS_HEADERS }
      );
    }
  }
};
