import {
    checkAndHandleLockoutExpiry,
    clearAllSyncSessionData,
    forceStopSwap,
    getActiveIdentity,
    getActiveToken,
    getIncomingPolicy,
    isRequestUserBlocked,
    getLockRecord,
    getPossessMemberSession,
    getPossessOwnerSession,
    getSessionStack,
    getSyncConfig,
    getSyncDeviceId,
    getWorkerUrl,
    goBackOriginal,
    goBackPrevious,
    hasSavedCustomSessions,
    isCooldownActive,
    isSessionLocked,
    setExactTimedLockout,
    setSyncConfig,
    savePossessMemberSession,
    savePossessOwnerSession,
    clearPossessMemberSessions,
    showToast,
    startTimedLockout,
    switchIntoToken
} from "./storage";
import {
    type AllModes,
    clampLockMinutes,
    decodeTokenUserId,
    doesLockApplyToRole,
    formatRemainingTime,
    formatWireToken,
    type GroupMember,
    type GroupRoomState,
    type IncomingSwapRequest,
    MODE_COPY,
    normalizeWorkerHttpBase,
    normalizeWorkerWsBase,
    type OnlineDirectoryUser,
    type OutgoingSwapRequest,
    REQUEST_TTL_MS,
    type SwapMode,
    type SwapStatusBanner,
    type SyncDevice,
    type PossessOwnerSession,
    type PossessPublicState,
    type SyncPayloadState,
    type SyncPublicState,
    normalizeSwapMode,
    toWireSwapMode
} from "./types";

type ChangeListener = () => void;

export class ValencedSwapTransport {
    private listeners = new Set<ChangeListener>();
    private running = false;

    private inboxWs: WebSocket | null = null;
    private inboxUserId: string | null = null;
    private inboxOpen = false;
    private inboxPingTimer: ReturnType<typeof setInterval> | null = null;
    private inboxReconnectTimer: ReturnType<typeof setTimeout> | null = null;

    private outboxWs: WebSocket | null = null;
    private outgoingReq: OutgoingSwapRequest | null = null;
    private outgoingTimeout: ReturnType<typeof setTimeout> | null = null;

    private pendingIncoming = new Map<string, { req: IncomingSwapRequest; timer: ReturnType<typeof setTimeout> }>();
    private incomingModalHandler: ((req: IncomingSwapRequest) => void) | null = null;

    private groupWs: WebSocket | null = null;
    private groupPingTimer: ReturnType<typeof setInterval> | null = null;
    private groupState: GroupRoomState = {
        connected: false,
        roomCode: null,
        isHost: false,
        members: [],
        error: null
    };

    private syncWs: WebSocket | null = null;
    private syncPingTimer: ReturnType<typeof setInterval> | null = null;
    private syncReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private syncOpen = false;
    private syncDevices: SyncDevice[] = [];
    private syncConnectingAt = 0;
    private isApplyingRemoteSync = false;
    private lastSyncEventId: string | null = null;
    private pendingSyncSnapshot: { rev: number; state: SyncPayloadState; originDeviceId: string | null; fromSnapshot: boolean } | null = null;
    private syncDelayTimer: ReturnType<typeof setTimeout> | null = null;
    private syncDelaySeq = 0;
    private scheduledSyncRev = 0;

    private possessWs: WebSocket | null = null;
    private possessPingTimer: ReturnType<typeof setInterval> | null = null;
    private possessReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private pendingPossessPanic: (() => void) | null = null;
    private possessConnectionKey: string | null = null;
    private initializedPossessRooms = new Set<string>();
    private possessInitPromises = new Map<string, Promise<void>>();
    private possessState: PossessPublicState = {
        isOwner: false,
        isParticipant: false,
        connected: false,
        count: 0
    };

    private banner: SwapStatusBanner | null = null;

    subscribe(listener: ChangeListener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    emitChange(): void {
        for (const l of this.listeners) {
            try {
                l();
            } catch {
                // Ignore subscriber render error.
            }
        }
    }

    setIncomingModalHandler(handler: ((req: IncomingSwapRequest) => void) | null): void {
        this.incomingModalHandler = handler;
    }

    isSyncOperationActive(): boolean {
        return Boolean(this.isApplyingRemoteSync || this.pendingSyncSnapshot || this.syncDelayTimer);
    }

    private cancelDelayedSync(): void {
        this.syncDelaySeq += 1;
        this.scheduledSyncRev = 0;
        if (this.syncDelayTimer) {
            clearTimeout(this.syncDelayTimer);
            this.syncDelayTimer = null;
        }
    }

    getSnapshot() {
        return {
            inboxConnected: this.inboxOpen,
            inboxUserId: this.inboxUserId,
            outgoingRequest: this.outgoingReq,
            pendingIncomingList: Array.from(this.pendingIncoming.values()).map(v => v.req),
            groupState: this.groupState,
            syncState: this.buildPublicSyncState(),
            possessState: this.possessState,
            banner: this.banner
        };
    }

    buildPublicSyncState(): SyncPublicState {
        const cfg = getSyncConfig();
        if (!cfg?.codeHash) {
            return {
                paired: false,
                code: null,
                ownerUserId: null,
                connected: false,
                deviceCount: 0,
                devices: []
            };
        }
        return {
            paired: true,
            code: cfg.code,
            ownerUserId: cfg.ownerUserId,
            connected: this.syncOpen,
            deviceCount: this.syncOpen ? this.syncDevices.length : 0,
            devices: this.syncOpen ? this.syncDevices : []
        };
    }

    setBanner(kind: SwapStatusBanner["kind"], text: string): void {
        this.banner = { kind, text, timestamp: Date.now() };
        this.emitChange();
    }

    clearBanner(): void {
        this.banner = null;
        this.emitChange();
    }

    start(): void {
        if (this.running) return;
        this.running = true;
        this.ensureInboxConnected();
        this.ensureSyncConnected();
        void this.ensurePossessConnected().catch(err => console.warn("[DiscordSwap] Possess connection failed:", err));
    }

    stop(): void {
        this.running = false;
        this.cancelDelayedSync();
        this.clearInboxTimers();
        this.clearGroupPing();
        this.clearSyncTimers();
        this.clearPossessTimers();
        if (this.possessWs) {
            try {
                this.possessWs.close();
            } catch {}
            this.possessWs = null;
        }
        this.possessConnectionKey = null;
        this.possessState = { isOwner: false, isParticipant: false, connected: false, count: 0 };
        this.clearOutgoingState(false);

        for (const entry of this.pendingIncoming.values()) {
            clearTimeout(entry.timer);
        }
        this.pendingIncoming.clear();

        try {
            this.inboxWs?.close();
        } catch {}
        try {
            this.outboxWs?.close();
        } catch {}
        try {
            this.groupWs?.close();
        } catch {}
        try {
            this.syncWs?.close();
        } catch {}

        this.inboxWs = null;
        this.outboxWs = null;
        this.groupWs = null;
        this.syncWs = null;
        this.inboxOpen = false;
        this.syncOpen = false;
        this.syncDevices = [];
        this.groupState = { connected: false, roomCode: null, isHost: false, members: [], error: null };
        this.emitChange();
    }

    // -----------------------------------------------------------------------
    // Inbox
    // -----------------------------------------------------------------------
    private clearInboxTimers(): void {
        if (this.inboxPingTimer) {
            clearInterval(this.inboxPingTimer);
            this.inboxPingTimer = null;
        }
        if (this.inboxReconnectTimer) {
            clearTimeout(this.inboxReconnectTimer);
            this.inboxReconnectTimer = null;
        }
    }

    reconnectInboxNow(): void {
        this.clearInboxTimers();
        if (this.inboxWs) {
            try {
                this.inboxWs.close();
            } catch {}
            this.inboxWs = null;
        }
        this.inboxOpen = false;
        this.ensureInboxConnected();
    }

    ensureInboxConnected(): void {
        if (!this.running) return;
        const { userId, name } = getActiveIdentity();
        if (!userId) return;
        void this.flushPendingSyncSnapshot();

        if (this.inboxWs && this.inboxUserId === userId && this.inboxWs.readyState === WebSocket.OPEN) {
            return;
        }

        if (this.inboxWs && this.inboxUserId !== userId) {
            this.clearInboxTimers();
            try {
                this.inboxWs.close();
            } catch {}
            this.inboxWs = null;
            this.inboxOpen = false;
        }

        if (this.inboxWs && this.inboxWs.readyState === WebSocket.CONNECTING) return;

        this.clearInboxTimers();
        this.inboxUserId = userId;

        const wsBase = normalizeWorkerWsBase(getWorkerUrl());
        const url = `${wsBase}/ws?room=${encodeURIComponent(userId)}&role=inbox&name=${encodeURIComponent(name || "Discord User")}`;
        const ws = new WebSocket(url);
        this.inboxWs = ws;

        ws.onopen = () => {
            if (this.inboxWs !== ws) return;
            this.inboxOpen = true;
            this.inboxPingTimer = setInterval(() => {
                if (this.inboxWs === ws && ws.readyState === WebSocket.OPEN) {
                    try {
                        ws.send("PING");
                    } catch {}
                }
            }, 20_000);
            this.emitChange();
        };

        ws.onmessage = ev => {
            if (this.inboxWs !== ws) return;
            const raw = typeof ev.data === "string" ? ev.data : "";
            void this.handleInboxMessage(raw);
        };

        ws.onclose = () => {
            if (this.inboxWs !== ws) return;
            this.inboxOpen = false;
            this.clearInboxTimers();
            this.emitChange();
            if (this.running) {
                this.inboxReconnectTimer = setTimeout(() => {
                    this.inboxWs = null;
                    this.ensureInboxConnected();
                }, 5000);
            }
        };
    }

    private async handleInboxMessage(raw: string): Promise<void> {
        if (raw === "PONG" || raw === "PING") return;
        let data: Record<string, any>;
        try {
            data = JSON.parse(raw);
        } catch {
            return;
        }

        const sendReply = (payload: Record<string, unknown>) => {
            if (this.inboxWs?.readyState === WebSocket.OPEN) {
                this.inboxWs.send(JSON.stringify(payload));
            }
        };

        if (data.type === "SWAP_REQUEST") {
            const reqId = String(data.reqId || "");
            const fromUserId = String(data.fromUserId || "");
            const fromName = String(data.fromName || "Someone");
            const mode = normalizeSwapMode(data.mode);
            const lockMinutes = clampLockMinutes(data.lockMinutes);
            const possessSession =
                typeof data.possessSession?.roomId === "string" &&
                /^[a-f0-9]{64}$/i.test(data.possessSession.roomId) &&
                typeof data.possessSession?.secret === "string" &&
                /^[a-f0-9]{64}$/i.test(data.possessSession.secret)
                    ? { roomId: data.possessSession.roomId, secret: data.possessSession.secret }
                    : undefined;

            if (!reqId) return;

            const policy = getIncomingPolicy();
            if (isRequestUserBlocked(fromUserId)) {
                sendReply({
                    type: "SWAP_DECLINE",
                    reqId,
                    fromName: getActiveIdentity().name,
                    reason: "You are blocked from sending Discord Swap requests."
                });
                this.setBanner("info", `Blocked request from ${fromName} was automatically declined.`);
                return;
            }

            const locked = isSessionLocked();
            const cooldown = isCooldownActive();
            if (locked || cooldown) {
                const lock = getLockRecord();
                const remText = lock ? formatRemainingTime(lock.lockedUntil - Date.now()) : "0:00";
                sendReply({
                    type: "SWAP_DECLINE",
                    reqId,
                    fromName: getActiveIdentity().name,
                    reason: `${locked ? "Partner is currently locked in a Timed Swap" : "Partner is in Timed Swap cooldown"} (${remText} remaining).`
                });
                return;
            }

            if (policy.autoReject) {
                sendReply({
                    type: "SWAP_DECLINE",
                    reqId,
                    fromName: getActiveIdentity().name,
                    reason: "Partner has Auto-Reject enabled."
                });
                this.setBanner("info", `Auto-rejected ${MODE_COPY[mode].noun} from ${fromName}.`);
                return;
            }

            const shouldAutoAccept = mode === "swap" ? policy.autoAcceptSwap : policy.autoAcceptPossess;
            if (shouldAutoAccept) {
                const myToken = formatWireToken(getActiveToken());
                if (!myToken) {
                    sendReply({
                        type: "SWAP_DECLINE",
                        reqId,
                        fromName: getActiveIdentity().name,
                        reason: "Partner's session token is unavailable."
                    });
                    return;
                }

                const myName = getActiveIdentity().name;
                const ownerSession =
                    (mode === "swap" || mode === "possess") && getActiveIdentity().userId
                        ? await this.getOrCreatePossessOwnerSession(getActiveIdentity().userId!)
                        : null;
                if (ownerSession) await this.ensurePossessConnected();
                sendReply({
                    type: "SWAP_ACCEPT",
                    reqId,
                    token: mode === "possess_invite" ? null : myToken,
                    fromName: myName,
                    possessSession: ownerSession
                        ? { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
                        : undefined
                });

                if (mode === "possess") {
                    this.setBanner("success", `Auto-accepted Possess Request from ${fromName}.`);
                    showToast(`Auto-accepted! ${fromName} is now using your session.`, "success");
                } else {
                    this.setBanner("info", `Auto-accepted ${MODE_COPY[mode].noun} from ${fromName}. Waiting for token...`);
                }
                return;
            }

            const req: IncomingSwapRequest = {
                reqId,
                fromUserId,
                fromName,
                mode,
                lockMinutes,
                expiresAt: Date.now() + REQUEST_TTL_MS,
                possessSession
            };

            const existing = this.pendingIncoming.get(reqId);
            if (existing) clearTimeout(existing.timer);
            const timer = setTimeout(() => {
                if (this.pendingIncoming.has(reqId)) {
                    this.pendingIncoming.delete(reqId);
                    sendReply({ type: "SWAP_EXPIRED", reqId });
                    this.emitChange();
                }
            }, REQUEST_TTL_MS);

            this.pendingIncoming.set(reqId, { req, timer });
            this.emitChange();
            showToast(`Incoming ${MODE_COPY[mode].noun} from ${fromName}!`, "message");
            this.incomingModalHandler?.(req);
            return;
        }

        if (data.type === "SWAP_COUNTER") {
            const reqId = String(data.reqId || "");
            const pending = this.pendingIncoming.get(reqId);
            if (pending) {
                clearTimeout(pending.timer);
                this.pendingIncoming.delete(reqId);
            }

            const fromName = String(data.fromName || pending?.req.fromName || "Partner");
            const mode = data.mode != null ? normalizeSwapMode(data.mode) : pending?.req.mode || "swap";
            const lockMinutes = clampLockMinutes(data.lockMinutes ?? pending?.req.lockMinutes);
            const possessSession =
                typeof data.possessSession?.roomId === "string" &&
                /^[a-f0-9]{64}$/i.test(data.possessSession.roomId) &&
                typeof data.possessSession?.secret === "string" &&
                /^[a-f0-9]{64}$/i.test(data.possessSession.secret)
                    ? { roomId: data.possessSession.roomId, secret: data.possessSession.secret }
                    : pending?.req.possessSession;

            if (mode === "possess") {
                this.setBanner("success", MODE_COPY.possess.acceptedToast(fromName));
                showToast(MODE_COPY.possess.acceptedToast(fromName), "success");
                this.emitChange();
                return;
            }

            const token = formatWireToken(data.token);
            if (!token) {
                this.setBanner("error", "Partner did not include a valid session token.");
                showToast("Partner did not send a valid session token.", "failure");
                return;
            }

            const origBefore = getActiveToken();
            const targetUserId = decodeTokenUserId(token);
            if (possessSession && targetUserId) {
                await savePossessMemberSession({ userId: targetUserId, ...possessSession });
            }
            await switchIntoToken(token);

            const applyLock = lockMinutes > 0 && doesLockApplyToRole(mode, "receiver");
            let lockUntil = 0;
            if (applyLock) {
                const rec = await startTimedLockout({
                    lockMinutes,
                    originalToken: origBefore,
                    lockedToken: token,
                    mode
                });
                lockUntil = rec?.lockedUntil || 0;
            }

            this.publishSyncEvent({
                action: "enter",
                targetToken: token,
                targetUserId: decodeTokenUserId(token),
                lockUntil,
                sessionLocked: applyLock,
                swapMode: mode
            });

            this.setBanner("success", MODE_COPY[mode].acceptedToast(fromName));
            showToast(MODE_COPY[mode].acceptedToast(fromName), "success");
            this.emitChange();
            return;
        }

        if (data.type === "SWAP_HANDLED_ELSEWHERE") {
            const reqId = String(data.reqId || "");
            const pending = this.pendingIncoming.get(reqId);
            if (pending) {
                clearTimeout(pending.timer);
                this.pendingIncoming.delete(reqId);
                this.emitChange();
            }
            return;
        }

        if (data.type === "SWAP_DECLINE") {
            const reqId = String(data.reqId || "");
            const pending = this.pendingIncoming.get(reqId);
            if (pending) {
                clearTimeout(pending.timer);
                this.pendingIncoming.delete(reqId);
                this.emitChange();
            }
            if (data.reason) {
                this.setBanner("info", String(data.reason));
                showToast(String(data.reason), "message");
            }
        }
    }

    async acceptIncomingRequest(reqId: string): Promise<void> {
        const entry = this.pendingIncoming.get(reqId);
        if (!entry) throw new Error("This swap request is no longer active.");
        clearTimeout(entry.timer);
        this.pendingIncoming.delete(reqId);

        const myToken = formatWireToken(getActiveToken());
        if (!myToken) throw new Error("Active session token unavailable.");

        if (!this.inboxWs || this.inboxWs.readyState !== WebSocket.OPEN) {
            throw new Error("Inbox connection dropped. Wait for reconnect.");
        }

        const ownerSession =
            (entry.req.mode === "swap" || entry.req.mode === "possess") && getActiveIdentity().userId
                ? await this.getOrCreatePossessOwnerSession(getActiveIdentity().userId!)
                : null;
        if (ownerSession) await this.ensurePossessConnected();
        this.inboxWs.send(
            JSON.stringify({
                type: "SWAP_ACCEPT",
                reqId,
                token: entry.req.mode === "possess_invite" ? null : myToken,
                fromName: getActiveIdentity().name,
                possessSession: ownerSession
                    ? { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
                    : undefined
            })
        );

        if (entry.req.mode === "possess") {
            this.setBanner("success", MODE_COPY.possess.acceptedToast(entry.req.fromName));
            showToast(MODE_COPY.possess.acceptedToast(entry.req.fromName), "success");
        } else {
            this.setBanner("info", "Accepted! Switching Discord sessions...");
        }
        this.emitChange();
    }

    async declineIncomingRequest(reqId: string): Promise<void> {
        const entry = this.pendingIncoming.get(reqId);
        if (entry) {
            clearTimeout(entry.timer);
            this.pendingIncoming.delete(reqId);
        }

        if (this.inboxWs?.readyState === WebSocket.OPEN) {
            this.inboxWs.send(
                JSON.stringify({
                    type: "SWAP_DECLINE",
                    reqId,
                    fromName: getActiveIdentity().name,
                    reason: "Partner declined the request."
                })
            );
        }
        this.setBanner("info", "Declined swap request.");
        this.emitChange();
    }

    // -----------------------------------------------------------------------
    // Outbox (1-on-1)
    // -----------------------------------------------------------------------
    private clearOutgoingState(emit = true): void {
        if (this.outgoingTimeout) {
            clearTimeout(this.outgoingTimeout);
            this.outgoingTimeout = null;
        }
        this.outgoingReq = null;
        if (emit) this.emitChange();
    }

    async checkPartnerOnline(targetUserId: string): Promise<{ online: boolean }> {
        const clean = targetUserId.trim();
        if (!/^\d{15,22}$/.test(clean)) return { online: false };
        const httpBase = normalizeWorkerHttpBase(getWorkerUrl());
        try {
            const res = await fetch(`${httpBase}/status?room=${encodeURIComponent(clean)}`);
            const data = (await res.json().catch(() => null)) as { online?: boolean } | null;
            return { online: Boolean(data?.online) };
        } catch {
            return { online: false };
        }
    }

    async fetchOnlineDirectory(): Promise<OnlineDirectoryUser[]> {
        const httpBase = normalizeWorkerHttpBase(getWorkerUrl());
        const res = await fetch(`${httpBase}/online`);
        const data = (await res.json().catch(() => null)) as { users?: OnlineDirectoryUser[] } | null;
        if (!res.ok || !Array.isArray(data?.users)) {
            throw new Error(`Failed to fetch online users (HTTP ${res.status}).`);
        }
        return data.users;
    }

    async sendSwapRequest(params: {
        targetUserId: string;
        targetName: string;
        mode: SwapMode;
        lockMinutes: number;
    }): Promise<void> {
        const cleanTargetId = params.targetUserId.trim();
        if (!/^\d{15,22}$/.test(cleanTargetId)) throw new Error("Invalid Target Discord User ID.");

        const { userId: myUserId, name: myName } = getActiveIdentity();
        const myToken = formatWireToken(getActiveToken());
        if (!myUserId || !myToken) throw new Error("Could not read your Discord User ID or Token.");
        if (cleanTargetId === myUserId) throw new Error("Cannot swap with yourself.");
        const ownerSession =
            params.mode === "swap" || params.mode === "possess_invite"
                ? await this.getOrCreatePossessOwnerSession(myUserId)
                : null;
        if (ownerSession) await this.ensurePossessConnected();

        const lock = getLockRecord();
        if (isSessionLocked()) {
            const rem = lock ? formatRemainingTime(lock.lockedUntil - Date.now()) : "0:00";
            throw new Error(`Timed Swap Lockout is active (${rem} left). Use Force Stop to cancel early.`);
        }
        if (isCooldownActive()) {
            const rem = lock ? formatRemainingTime(lock.lockedUntil - Date.now()) : "0:00";
            throw new Error(`Cooldown is active (${rem} left). Wait before sending requests.`);
        }

        const safeLockMinutes = clampLockMinutes(params.lockMinutes);
        const status = await this.checkPartnerOnline(cleanTargetId);
        if (!status.online) {
            throw new Error("Target partner appears Offline on this Worker.");
        }

        if (this.outboxWs) {
            try {
                this.outboxWs.close();
            } catch {}
            this.outboxWs = null;
        }
        this.clearOutgoingState(false);

        const reqId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        this.outgoingReq = {
            reqId,
            targetUserId: cleanTargetId,
            targetName: params.targetName || cleanTargetId,
            mode: params.mode,
            lockMinutes: safeLockMinutes,
            expiresAt: Date.now() + REQUEST_TTL_MS
        };
        this.emitChange();

        const wsBase = normalizeWorkerWsBase(getWorkerUrl());
        const url = `${wsBase}/ws?room=${encodeURIComponent(cleanTargetId)}&role=outbox`;
        const ws = new WebSocket(url);
        this.outboxWs = ws;

        this.outgoingTimeout = setTimeout(() => {
            if (this.outgoingReq?.reqId !== reqId) return;
            this.clearOutgoingState(false);
            try {
                ws.close();
            } catch {}
            this.setBanner("error", "Partner did not respond within 30 seconds.");
            showToast("Swap request timed out after 30s.", "failure");
        }, REQUEST_TTL_MS);

        ws.onopen = () => {
            if (this.outboxWs !== ws) return;
            ws.send(
                JSON.stringify({
                    type: "SWAP_REQUEST",
                    reqId,
                    fromUserId: myUserId,
                    fromName: myName,
                    mode: toWireSwapMode(params.mode),
                    lockMinutes: safeLockMinutes,
                    possessSession: params.mode === "possess_invite" && ownerSession
                        ? { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
                        : undefined
                })
            );
            this.setBanner("info", `Waiting for ${params.targetName || cleanTargetId} to respond...`);
        };

        ws.onmessage = ev => {
            if (this.outboxWs !== ws) return;
            const raw = typeof ev.data === "string" ? ev.data : "";
            void this.handleOutboxMessage(ws, raw, reqId, myToken, myName, params.mode, safeLockMinutes);
        };

        ws.onclose = () => {
            if (this.outboxWs === ws && this.outgoingReq?.reqId === reqId) {
                this.clearOutgoingState(true);
            }
        };
    }

    private async handleOutboxMessage(
        ws: WebSocket,
        raw: string,
        reqId: string,
        myToken: string,
        myName: string,
        mode: SwapMode,
        lockMinutes: number
    ): Promise<void> {
        if (raw === "PONG" || raw === "PING") return;
        let data: Record<string, any>;
        try {
            data = JSON.parse(raw);
        } catch {
            return;
        }
        if (data.reqId && data.reqId !== reqId) return;

        const closeOutbox = () => {
            this.clearOutgoingState(false);
            this.outboxWs = null;
            try {
                ws.close();
            } catch {}
        };

        if (data.type === "SWAP_ACCEPT") {
            const partnerName = String(data.fromName || this.outgoingReq?.targetName || "Partner");
            const partnerToken = formatWireToken(data.token);

            if (mode === "possess_invite") {
                const ownerSession = getPossessOwnerSession(getActiveIdentity().userId || "");
                ws.send(
                    JSON.stringify({
                        type: "SWAP_COUNTER",
                        reqId,
                        token: myToken,
                        fromName: myName,
                        mode,
                        lockMinutes,
                        possessSession: ownerSession
                            ? { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
                            : undefined
                    })
                );
                closeOutbox();
                this.setBanner("success", `${partnerName} accepted your Possess Invite!`);
                showToast(`${partnerName} is now using your session.`, "success");
                return;
            }

            if (!partnerToken) {
                closeOutbox();
                this.setBanner("error", "Partner returned an empty session token.");
                return;
            }

            if (mode === "swap") {
                const ownerSession = getPossessOwnerSession(getActiveIdentity().userId || "");
                ws.send(JSON.stringify({
                    type: "SWAP_COUNTER",
                    reqId,
                    token: myToken,
                    fromName: myName,
                    mode,
                    lockMinutes,
                    possessSession: ownerSession
                        ? { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
                        : undefined
                }));
            }

            closeOutbox();
            const origBefore = getActiveToken();
            const targetUserId = decodeTokenUserId(partnerToken);
            if (targetUserId && data.possessSession?.roomId && data.possessSession?.secret) {
                await savePossessMemberSession({
                    userId: targetUserId,
                    roomId: String(data.possessSession.roomId),
                    secret: String(data.possessSession.secret)
                });
            }
            await switchIntoToken(partnerToken);

            const applyLock = lockMinutes > 0 && doesLockApplyToRole(mode, "requester");
            let lockUntil = 0;
            if (applyLock) {
                const rec = await startTimedLockout({
                    lockMinutes,
                    originalToken: origBefore,
                    lockedToken: partnerToken,
                    mode
                });
                lockUntil = rec?.lockedUntil || 0;
            }

            this.publishSyncEvent({
                action: "enter",
                targetToken: partnerToken,
                targetUserId: decodeTokenUserId(partnerToken),
                lockUntil,
                sessionLocked: applyLock,
                swapMode: mode
            });

            this.setBanner("success", `Switched into ${partnerName}!`);
            showToast(`Switched into ${partnerName}!`, "success");
            return;
        }

        if (data.type === "SWAP_HANDLED_ELSEWHERE") {
            const reqId = String(data.reqId || "");
            const pending = this.pendingIncoming.get(reqId);
            if (pending) {
                clearTimeout(pending.timer);
                this.pendingIncoming.delete(reqId);
                this.emitChange();
            }
            return;
        }

        if (data.type === "SWAP_DECLINE") {
            const reason = String(data.reason || "Partner declined the request.");
            closeOutbox();
            this.setBanner("error", reason);
            showToast(reason, "failure");
            return;
        }

        if (data.type === "SWAP_EXPIRED") {
            closeOutbox();
            this.setBanner("error", "Request expired on partner's screen.");
            showToast("Request expired.", "failure");
        }
    }

    cancelOutgoingRequest(): void {
        if (!this.outgoingReq) return;
        if (this.outboxWs?.readyState === WebSocket.OPEN) {
            this.outboxWs.send(
                JSON.stringify({
                    type: "SWAP_DECLINE",
                    reqId: this.outgoingReq.reqId,
                    fromName: getActiveIdentity().name,
                    reason: "Request canceled by sender."
                })
            );
            try {
                this.outboxWs.close();
            } catch {}
        }
        this.outboxWs = null;
        this.clearOutgoingState(true);
        this.setBanner("info", "Canceled outgoing request.");
    }

    // -----------------------------------------------------------------------
    // Group Swap
    // -----------------------------------------------------------------------
    private clearGroupPing(): void {
        if (this.groupPingTimer) {
            clearInterval(this.groupPingTimer);
            this.groupPingTimer = null;
        }
    }

    leaveGroupRoom(): void {
        this.clearGroupPing();
        if (this.groupWs) {
            try {
                if (this.groupWs.readyState === WebSocket.OPEN) {
                    this.groupWs.send(JSON.stringify({ type: "GROUP_LEAVE" }));
                }
                this.groupWs.close();
            } catch {}
            this.groupWs = null;
        }
        this.groupState = { connected: false, roomCode: null, isHost: false, members: [], error: null };
        this.emitChange();
    }

    async joinGroupRoom(rawCode: string, isHost: boolean): Promise<void> {
        const cleanCode = rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        if (cleanCode.length < 3) throw new Error("Room code must be at least 3 characters.");

        const { userId, name } = getActiveIdentity();
        if (!userId) throw new Error("Active Discord User ID unavailable.");

        this.leaveGroupRoom();

        const wsBase = normalizeWorkerWsBase(getWorkerUrl());
        const url = `${wsBase}/ws?room=${encodeURIComponent(`group:${cleanCode}`)}&role=group`;
        this.groupState = { connected: false, roomCode: cleanCode, isHost, members: [], error: null };
        this.emitChange();

        const ws = new WebSocket(url);
        this.groupWs = ws;

        ws.onopen = () => {
            if (this.groupWs !== ws) return;
            this.groupState = { ...this.groupState, connected: true, error: null };
            ws.send(JSON.stringify({ type: "GROUP_JOIN", userId, name, isHost }));
            this.groupPingTimer = setInterval(() => {
                if (this.groupWs === ws && ws.readyState === WebSocket.OPEN) {
                    try {
                        ws.send("PING");
                    } catch {}
                }
            }, 20_000);
            this.emitChange();
        };

        ws.onmessage = ev => {
            if (this.groupWs !== ws) return;
            const raw = typeof ev.data === "string" ? ev.data : "";
            void this.handleGroupMessage(ws, raw, cleanCode);
        };

        ws.onclose = () => {
            if (this.groupWs !== ws) return;
            this.clearGroupPing();
            this.groupWs = null;
            this.groupState = {
                connected: false,
                roomCode: null,
                isHost: false,
                members: [],
                error: "Disconnected from group room."
            };
            this.emitChange();
        };
    }

    private async handleGroupMessage(ws: WebSocket, raw: string, cleanCode: string): Promise<void> {
        if (raw === "PONG" || raw === "PING") return;
        let data: Record<string, any>;
        try {
            data = JSON.parse(raw);
        } catch {
            return;
        }

        if (data.type === "GROUP_STATE" && Array.isArray(data.members)) {
            const myId = getActiveIdentity().userId;
            const members: GroupMember[] = data.members.map((m: any) => ({
                userId: String(m.userId),
                name: String(m.name || "Discord User"),
                isHost: Boolean(m.isHost)
            }));
            const amHost = Boolean(myId && members.some(m => m.userId === myId && m.isHost));
            this.groupState = {
                connected: true,
                roomCode: cleanCode,
                isHost: amHost,
                members,
                error: null
            };
            this.emitChange();
            return;
        }

        if (data.type === "GROUP_COLLECT_TOKENS") {
            const roundId = String(data.roundId || "");
            if (!roundId) return;
            const reportSubmissionError = (message: string) => {
                ws.send(JSON.stringify({ type: "GROUP_TOKEN_ERROR", roundId, message }));
            };
            if (isSessionLocked() || isCooldownActive()) {
                reportSubmissionError("A participant is locked or cooling down.");
                return;
            }
            const tok = formatWireToken(getActiveToken());
            if (!tok) {
                reportSubmissionError("A participant could not read their current Discord session.");
                return;
            }
            const { userId } = getActiveIdentity();
            if (!userId) {
                reportSubmissionError("A participant could not identify their current Discord session.");
                return;
            }
            const ownerSession = await this.getOrCreatePossessOwnerSession(userId);
            await this.ensurePossessConnected();
            ws.send(JSON.stringify({
                type: "GROUP_SUBMIT_TOKEN",
                roundId,
                token: tok,
                possessSession: { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
            }));
            this.setBanner("info", "Shuffling sessions in group room...");
            return;
        }

        if (data.type === "GROUP_ASSIGNMENT") {
            const assignedToken = formatWireToken(data.token);
            const fromName = String(data.fromName || "Group Member");
            const lockMinutes = clampLockMinutes(data.lockMinutes);
            if (!assignedToken) return;

            const origBefore = getActiveToken();
            const targetUserId = decodeTokenUserId(assignedToken);
            if (
                targetUserId &&
                typeof data.possessSession?.roomId === "string" &&
                /^[a-f0-9]{64}$/i.test(data.possessSession.roomId) &&
                typeof data.possessSession?.secret === "string" &&
                /^[a-f0-9]{64}$/i.test(data.possessSession.secret)
            ) {
                await savePossessMemberSession({
                    userId: targetUserId,
                    roomId: data.possessSession.roomId,
                    secret: data.possessSession.secret
                });
            }
            await switchIntoToken(assignedToken);

            let lockUntil = 0;
            if (lockMinutes > 0) {
                const rec = await startTimedLockout({
                    lockMinutes,
                    originalToken: origBefore,
                    lockedToken: assignedToken,
                    mode: "group"
                });
                lockUntil = rec?.lockedUntil || 0;
            }

            this.publishSyncEvent({
                action: "enter",
                targetToken: assignedToken,
                targetUserId,
                lockUntil,
                sessionLocked: lockMinutes > 0,
                swapMode: "group"
            });

            this.setBanner("success", `Group Swap complete! Switched into ${fromName}.`);
            showToast(`Group Swap complete! Switched into ${fromName}.`, "success");
            this.emitChange();
            return;
        }

        if (data.type === "GROUP_ERROR" && data.message) {
            this.groupState = { ...this.groupState, error: String(data.message) };
            this.setBanner("error", String(data.message));
            showToast(String(data.message), "failure");
            this.emitChange();
        }
    }

    async startGroupSwap(lockMinutes: number): Promise<void> {
        if (!this.groupState.roomCode || !this.groupWs || this.groupWs.readyState !== WebSocket.OPEN) {
            throw new Error("You are not connected to a Group Swap room.");
        }
        if (!this.groupState.isHost) throw new Error("Only the room host can start the Group Swap.");
        if (this.groupState.members.length < 2) throw new Error("Need at least 2 members to start.");
        if (isSessionLocked() || isCooldownActive()) {
            throw new Error("Timed Lockout or cooldown is currently active.");
        }

        this.groupWs.send(
            JSON.stringify({
                type: "GROUP_START_SWAP",
                lockMinutes: clampLockMinutes(lockMinutes)
            })
        );
    }

    // -----------------------------------------------------------------------
    // Multi-Device Sync
    // -----------------------------------------------------------------------
    private async postWorkerJson(path: string, body: unknown): Promise<{ ok: boolean; status: number; data: any; error?: string }> {
        const httpBase = normalizeWorkerHttpBase(getWorkerUrl());
        try {
            const res = await fetch(`${httpBase}${path}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body)
            });
            const data = await res.json().catch(() => null);
            return { ok: res.ok, status: res.status, data };
        } catch (err) {
            return { ok: false, status: 0, data: null, error: (err as Error)?.message || "Network error" };
        }
    }

    private createPossessSecret(): string {
        const bytes = new Uint8Array(32);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    }

    private async getOrCreatePossessOwnerSession(userId: string): Promise<PossessOwnerSession> {
        let session = getPossessOwnerSession(userId);
        if (!session) {
            session = {
                userId,
                roomId: this.createPossessSecret(),
                ownerSecret: this.createPossessSecret(),
                participantSecret: this.createPossessSecret()
            };
            await savePossessOwnerSession(session);
        }

        if (!this.initializedPossessRooms.has(session.roomId)) {
            let pending = this.possessInitPromises.get(session.roomId);
            if (!pending) {
                pending = (async () => {
                    const res = await this.postWorkerJson("/possess/init", session);
                    if (!res.ok || !res.data?.ok) {
                        throw new Error(res.data?.error || res.error || "Failed to initialize the possess session.");
                    }
                    this.initializedPossessRooms.add(session.roomId);
                })();
                this.possessInitPromises.set(session.roomId, pending);
            }
            try {
                await pending;
            } finally {
                this.possessInitPromises.delete(session.roomId);
            }
        }
        return session;
    }

    private async rotatePossessOwnerSession(userId: string): Promise<void> {
        await savePossessOwnerSession({
            userId,
            roomId: this.createPossessSecret(),
            ownerSecret: this.createPossessSecret(),
            participantSecret: this.createPossessSecret()
        });
        await this.getOrCreatePossessOwnerSession(userId);
        this.disconnectPossessSocket();
        await this.ensurePossessConnected();
    }

    private clearPossessTimers(): void {
        if (this.possessPingTimer) {
            clearInterval(this.possessPingTimer);
            this.possessPingTimer = null;
        }
        if (this.possessReconnectTimer) {
            clearTimeout(this.possessReconnectTimer);
            this.possessReconnectTimer = null;
        }
    }

    private disconnectPossessSocket(): void {
        this.clearPossessTimers();
        if (this.possessWs) {
            try {
                this.possessWs.close();
            } catch {}
            this.possessWs = null;
        }
        this.possessConnectionKey = null;
        this.possessState = { isOwner: false, isParticipant: false, connected: false, count: 0 };
        this.emitChange();
    }

    async ensurePossessConnected(): Promise<void> {
        if (!this.running) return;
        const { userId } = getActiveIdentity();
        if (!userId) {
            this.disconnectPossessSocket();
            return;
        }

        const isParticipant = hasSavedCustomSessions();
        const participantSession = isParticipant ? getPossessMemberSession(userId) : null;
        if (isParticipant && !participantSession) {
            this.disconnectPossessSocket();
            return;
        }

        const ownerSession = isParticipant ? null : getPossessOwnerSession(userId);
        if (!isParticipant && !ownerSession) {
            this.disconnectPossessSocket();
            return;
        }
        const roomId = participantSession?.roomId || ownerSession?.roomId;
        const secret = participantSession?.secret || ownerSession?.ownerSecret;
        if (!roomId || !secret) return;
        const connectionKey = `${isParticipant ? "participant" : "owner"}:${userId}:${roomId}`;

        if (
            this.possessConnectionKey === connectionKey &&
            this.possessWs &&
            (this.possessWs.readyState === WebSocket.CONNECTING || this.possessWs.readyState === WebSocket.OPEN)
        ) {
            return;
        }

        this.disconnectPossessSocket();
        this.possessConnectionKey = connectionKey;
        this.possessState = { isOwner: !isParticipant, isParticipant, connected: false, count: 0 };
        this.emitChange();
        const wsBase = normalizeWorkerWsBase(getWorkerUrl());
        const ws = new WebSocket(`${wsBase}/ws?room=${encodeURIComponent(`possess:${roomId}`)}&role=possess`);
        this.possessWs = ws;

        ws.onopen = () => {
            if (this.possessWs !== ws) return;
            ws.send(
                JSON.stringify({
                    type: isParticipant ? "POSSESS_PARTICIPANT_AUTH" : "POSSESS_OWNER_AUTH",
                    secret
                })
            );
            this.possessPingTimer = setInterval(() => {
                if (this.possessWs === ws && ws.readyState === WebSocket.OPEN) {
                    try {
                        ws.send("PING");
                    } catch {}
                }
            }, 20_000);
        };

        ws.onmessage = event => {
            if (this.possessWs !== ws || typeof event.data !== "string") return;
            if (event.data === "PING" || event.data === "PONG") return;
            let data: Record<string, unknown>;
            try {
                data = JSON.parse(event.data);
            } catch {
                return;
            }

            if (data.type === "POSSESS_READY") {
                this.possessState = {
                    ...this.possessState,
                    connected: true,
                    count: typeof data.count === "number" ? data.count : 0
                };
                this.emitChange();
            } else if (data.type === "POSSESS_COUNT" && this.possessState.isOwner) {
                this.possessState = { ...this.possessState, count: Number(data.count) || 0 };
                this.emitChange();
            } else if (data.type === "POSSESS_BACK_ORIGINAL" && this.possessState.isParticipant) {
                void this.applyPossessPanicReturn().catch(error =>
                    showToast(`Failed to return to your original session: ${(error as Error)?.message || String(error)}`, "failure")
                );
            } else if (data.type === "POSSESS_SESSION_REVOKED" && this.possessState.isOwner) {
                const userId = getActiveIdentity().userId;
                if (userId) {
                    void this.rotatePossessOwnerSession(userId).catch(error =>
                        showToast(`Failed to refresh the revoked possess session: ${(error as Error)?.message || String(error)}`, "failure")
                    );
                }
            } else if (data.type === "POSSESS_PANIC_ACK" && this.possessState.isOwner && this.pendingPossessPanic) {
                const resolve = this.pendingPossessPanic;
                this.pendingPossessPanic = null;
                resolve();
            } else if (data.type === "POSSESS_ERROR") {
                showToast(String(data.error || "Possess session connection failed."), "failure");
                ws.close();
            }
        };

        ws.onerror = () => {
            if (this.possessWs !== ws) return;
            this.possessState = { ...this.possessState, connected: false };
            this.emitChange();
        };

        ws.onclose = () => {
            if (this.possessWs !== ws) return;
            this.clearPossessTimers();
            this.possessWs = null;
            this.possessConnectionKey = null;
            this.possessState = { ...this.possessState, connected: false, count: 0 };
            this.emitChange();
            if (this.running) {
                this.possessReconnectTimer = setTimeout(() => {
                    void this.ensurePossessConnected().catch(err =>
                        console.warn("[DiscordSwap] Possess reconnect failed:", err)
                    );
                }, 5000);
            }
        };
    }

    private async applyPossessPanicReturn(): Promise<void> {
        await setExactTimedLockout({
            lockedUntil: 0,
            sessionLocked: false,
            originalToken: null,
            lockedToken: null,
            mode: "possess"
        });
        const result = await this.performLocalGoBackOriginal();
        if (!result.ok) throw new Error(result.error || "Failed to return to your original session.");
        showToast("The original session owner returned you to your original account.", "failure");
        this.disconnectPossessSocket();
    }

    async panicPossessors(): Promise<void> {
        if (!this.possessState.isOwner || !this.possessState.connected || this.possessWs?.readyState !== WebSocket.OPEN) {
            throw new Error("Possess control is not connected.");
        }
        if (this.pendingPossessPanic) throw new Error("A panic request is already in progress.");
        const userId = getActiveIdentity().userId;
        if (!userId) throw new Error("Could not identify the original session owner.");
        const socket = this.possessWs;
        await new Promise<void>((resolve, reject) => {
            let onAck = () => {};
            const timeout = setTimeout(() => {
                if (this.pendingPossessPanic === onAck) this.pendingPossessPanic = null;
                reject(new Error("Worker did not confirm the panic signal."));
            }, 10_000);
            onAck = () => {
                clearTimeout(timeout);
                resolve();
            };
            this.pendingPossessPanic = onAck;
            try {
                socket.send(JSON.stringify({ type: "POSSESS_PANIC" }));
            } catch (error) {
                clearTimeout(timeout);
                this.pendingPossessPanic = null;
                reject(error);
            }
        });

        await this.rotatePossessOwnerSession(userId);
    }

    private clearSyncTimers(): void {
        if (this.syncPingTimer) {
            clearInterval(this.syncPingTimer);
            this.syncPingTimer = null;
        }
        if (this.syncReconnectTimer) {
            clearTimeout(this.syncReconnectTimer);
            this.syncReconnectTimer = null;
        }
    }

    disconnectSyncSocket(): void {
        this.clearSyncTimers();
        this.syncConnectingAt = 0;
        if (this.syncWs) {
            try {
                this.syncWs.close();
            } catch {}
            this.syncWs = null;
        }
        this.syncOpen = false;
        this.syncDevices = [];
        this.emitChange();
    }

    ensureSyncConnected(): void {
        if (!this.running) return;
        const cfg = getSyncConfig();
        if (!cfg?.codeHash) return;
        if (this.syncWs && this.syncWs.readyState === WebSocket.OPEN) return;
        if (this.syncWs && this.syncWs.readyState === WebSocket.CONNECTING) {
            if (this.syncConnectingAt > 0 && Date.now() - this.syncConnectingAt < 15_000) {
                return;
            }
        }

        this.disconnectSyncSocket();
        const deviceId = getSyncDeviceId();
        const wsBase = normalizeWorkerWsBase(getWorkerUrl());
        const url = `${wsBase}/ws?room=${encodeURIComponent(`sync:${cfg.codeHash}`)}&role=sync&deviceId=${encodeURIComponent(deviceId)}&deviceLabel=Valenced`;

        const ws = new WebSocket(url);
        this.syncWs = ws;
        this.syncConnectingAt = Date.now();

        ws.onopen = () => {
            if (this.syncWs !== ws) return;
            this.syncConnectingAt = 0;
            this.syncOpen = true;
            this.syncPingTimer = setInterval(() => {
                if (this.syncWs === ws && ws.readyState === WebSocket.OPEN) {
                    try {
                        ws.send("PING");
                    } catch {}
                }
            }, 20_000);
            this.emitChange();
        };

        ws.onmessage = ev => {
            if (this.syncWs !== ws) return;
            const raw = typeof ev.data === "string" ? ev.data : "";
            void this.handleSyncMessage(raw);
        };

        ws.onerror = () => {
            if (this.syncWs !== ws) return;
            this.syncConnectingAt = 0;
            this.syncOpen = false;
        };

        ws.onclose = ev => {
            if (this.syncWs !== ws) return;
            this.syncConnectingAt = 0;
            this.syncOpen = false;
            this.clearSyncTimers();
            this.syncDevices = [];
            const closeCode = typeof (ev as CloseEvent)?.code === "number" ? (ev as CloseEvent).code : 0;
            const closeReason = typeof (ev as CloseEvent)?.reason === "string" ? (ev as CloseEvent).reason : "";
            if (closeCode === 4001 || closeReason === "SYNC_REVOKED") {
                this.cancelDelayedSync();
                if (getSyncConfig()) {
                    this.pendingSyncSnapshot = null;
                    void setSyncConfig(null).finally(() => this.emitChange());
                    showToast("Sync Code was revoked from another device.", "failure");
                } else {
                    this.emitChange();
                }
                return;
            }
            this.emitChange();
            if (this.running && getSyncConfig()?.codeHash) {
                this.syncReconnectTimer = setTimeout(() => {
                    this.syncWs = null;
                    this.ensureSyncConnected();
                }, 5000);
            }
        };
    }

    reconnectSyncNow(): void {
        this.disconnectSyncSocket();
        this.ensureSyncConnected();
    }

    publishSyncEvent(payload: SyncPayloadState): void {
        if (this.isApplyingRemoteSync) return;
        this.cancelDelayedSync();
        const cfg = getSyncConfig();
        if (!cfg?.codeHash || !this.syncWs || this.syncWs.readyState !== WebSocket.OPEN) return;

        const eventId = `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        this.lastSyncEventId = eventId;
        try {
            this.syncWs.send(
                JSON.stringify({
                    type: "SYNC_PUBLISH",
                    state: { ...payload, eventId }
                })
            );
        } catch {}
    }

    private async handleSyncMessage(raw: string): Promise<void> {
        if (raw === "PONG" || raw === "PING") return;
        let data: Record<string, any>;
        try {
            data = JSON.parse(raw);
        } catch {
            return;
        }

        if (data.type === "SYNC_SNAPSHOT") {
            if (Array.isArray(data.devices)) {
                this.syncDevices = data.devices.map((d: any) => ({
                    deviceId: String(d.deviceId || ""),
                    label: String(d.deviceLabel || d.label || "Device")
                }));
            }
            this.emitChange();
            await this.applyRemoteSyncState(data.rev, data.state, null, true);
        } else if (data.type === "SYNC_STATE") {
            await this.applyRemoteSyncState(data.rev, data.state, data.originDeviceId || null, false);
        } else if (data.type === "SYNC_DEVICES") {
            if (Array.isArray(data.devices)) {
                this.syncDevices = data.devices.map((d: any) => ({
                    deviceId: String(d.deviceId || ""),
                    label: String(d.deviceLabel || d.label || "Device")
                }));
            }
            this.emitChange();
        } else if (data.type === "SYNC_REVOKED") {
            this.cancelDelayedSync();
            this.pendingSyncSnapshot = null;
            await setSyncConfig(null);
            this.disconnectSyncSocket();
            showToast("Sync Code was revoked from another device.", "failure");
        }
    }

    async flushPendingSyncSnapshot(): Promise<void> {
        if (!this.pendingSyncSnapshot || this.isApplyingRemoteSync) return;
        if (!getActiveIdentity().userId) return;
        const pending = this.pendingSyncSnapshot;
        this.pendingSyncSnapshot = null;
        await this.applyRemoteSyncState(pending.rev, pending.state, pending.originDeviceId, pending.fromSnapshot);
    }

    private computeSyncDelayMs(state: SyncPayloadState, fromSnapshot: boolean): number {
        const baseDelay = 4500;
        const jitter = Math.floor(Math.random() * 1500);
        if (!fromSnapshot) return baseDelay + jitter;
        const minimumSnapshotDelay = 2500;
        const updatedAt = typeof state.updatedAt === "number" ? state.updatedAt : 0;
        if (updatedAt > 0) {
            const age = Date.now() - updatedAt;
            if (age >= 0 && age < baseDelay) {
                return Math.max(minimumSnapshotDelay, baseDelay - age + jitter);
            }
        }
        return minimumSnapshotDelay + jitter;
    }

    private async applyRemoteSyncState(
        rev: number,
        state: SyncPayloadState | undefined,
        originDeviceId: string | null,
        fromSnapshot = false
    ): Promise<void> {
        if (!state || typeof state !== "object") return;
        if (originDeviceId && originDeviceId === getSyncDeviceId()) return;
        if (state.eventId && state.eventId === this.lastSyncEventId) return;

        const cfg = getSyncConfig();
        const latestSeenRev = Math.max(cfg?.lastRev || 0, this.scheduledSyncRev);
        if (typeof rev === "number" && rev <= latestSeenRev) return;

        if (!state.action || state.action === "idle") {
            if (cfg && typeof rev === "number") {
                await setSyncConfig({ ...cfg, lastRev: rev });
            }
            if (state.eventId) this.lastSyncEventId = state.eventId;
            return;
        }

        const activeUserId = getActiveIdentity().userId;
        if (!activeUserId) {
            this.pendingSyncSnapshot = { rev, state, originDeviceId, fromSnapshot };
            return;
        }

        this.pendingSyncSnapshot = null;
        if (state.eventId) this.lastSyncEventId = state.eventId;

        const delayMs = this.computeSyncDelayMs(state, fromSnapshot);
        if (delayMs > 0) {
            this.cancelDelayedSync();
            this.scheduledSyncRev = typeof rev === "number" ? rev : 0;
            const seq = this.syncDelaySeq;
            const secs = Math.max(1, Math.ceil(delayMs / 1000));
            const label =
                state.action === "enter"
                    ? `Synced swap — switching in ${secs}s...`
                    : state.action === "back_previous"
                      ? `Synced Back (Previous) — switching in ${secs}s...`
                      : `Synced return to original — switching in ${secs}s...`;
            showToast(label, "message");
            this.syncDelayTimer = setTimeout(() => {
                if (this.syncDelaySeq !== seq) return;
                this.syncDelayTimer = null;
                this.scheduledSyncRev = 0;
                void this.executeRemoteSyncState(rev, state);
            }, delayMs);
            return;
        }

        this.cancelDelayedSync();
        await this.executeRemoteSyncState(rev, state);
    }

    private async executeRemoteSyncState(rev: number, state: SyncPayloadState): Promise<void> {
        if (!this.running) return;
        const cfg = getSyncConfig();
        if (!cfg?.codeHash) return;
        if (typeof rev === "number" && rev <= (cfg.lastRev || 0)) return;

        const activeUserId = getActiveIdentity().userId;
        if (!activeUserId) {
            this.pendingSyncSnapshot = { rev, state, originDeviceId: null, fromSnapshot: true };
            return;
        }

        await setSyncConfig({ ...cfg, lastRev: typeof rev === "number" ? rev : cfg.lastRev });

        this.isApplyingRemoteSync = true;
        try {
            if (state.action === "enter") {
                if (state.sessionLocked && state.lockUntil && state.lockUntil <= Date.now()) {
                    if (cfg?.originToken && activeUserId && activeUserId !== cfg.ownerUserId) {
                        await setExactTimedLockout({
                            lockedUntil: 0,
                            sessionLocked: false,
                            originalToken: null,
                            lockedToken: null,
                            mode: "swap"
                        });
                        await clearAllSyncSessionData(cfg.originToken);
                    }
                    return;
                }

                const targetId = state.targetUserId || decodeTokenUserId(state.targetToken);
                if (state.sessionLocked && state.lockUntil && state.lockUntil > Date.now() && state.targetToken) {
                    await setExactTimedLockout({
                        lockedUntil: state.lockUntil,
                        sessionLocked: true,
                        originalToken: cfg?.originToken || getActiveToken(),
                        lockedToken: state.targetToken,
                        mode: (state.swapMode as AllModes) || "swap"
                    });
                }

                if (targetId && activeUserId === targetId) {
                    this.emitChange();
                    return;
                }

                if (state.targetToken) {
                    showToast("Synced swap from another device! Switching...", "message");
                    await switchIntoToken(state.targetToken);
                    this.emitChange();
                }
                return;
            }

            if (state.action === "back_previous") {
                const targetId = state.targetUserId || decodeTokenUserId(state.targetToken);
                if (targetId && activeUserId === targetId) return;

                showToast("Synced Back (Previous) from another device...", "message");
                if (getSessionStack().length > 0) {
                    await goBackPrevious();
                } else if (state.targetToken) {
                    await switchIntoToken(state.targetToken);
                }
                this.emitChange();
                return;
            }

            if (state.action === "back_original" || state.action === "force_stop" || state.action === "lock_expired") {
                if (state.action === "force_stop" && state.lockUntil && state.lockUntil > Date.now()) {
                    await setExactTimedLockout({
                        lockedUntil: state.lockUntil,
                        sessionLocked: false,
                        originalToken: null,
                        lockedToken: null,
                        mode: (state.swapMode as AllModes) || "swap"
                    });
                } else {
                    await setExactTimedLockout({
                        lockedUntil: 0,
                        sessionLocked: false,
                        originalToken: null,
                        lockedToken: null,
                        mode: "swap"
                    });
                }

                const ownId = cfg?.ownerUserId || null;
                if (ownId && activeUserId === ownId && !hasSavedCustomSessions()) {
                    this.emitChange();
                    return;
                }

                showToast("Synced return to your original account...", "success");
                await clearAllSyncSessionData(cfg?.originToken || null);
                this.emitChange();
            }
        } finally {
            this.isApplyingRemoteSync = false;
        }
    }

    async createSyncCode(): Promise<SyncPublicState> {
        if (hasSavedCustomSessions()) {
            throw new Error("Return to your original Discord account before generating a Sync Code.");
        }
        const { userId } = getActiveIdentity();
        const activeToken = getActiveToken();
        if (!userId || !activeToken) {
            throw new Error("Could not detect current Discord session.");
        }

        const res = await this.postWorkerJson("/sync/create", { ownerUserId: userId });
        if (!res.ok || !res.data?.ok || !res.data?.code) {
            throw new Error(res.data?.error || res.error || "Failed to generate Sync Code.");
        }

        await setSyncConfig({
            code: res.data.code,
            codeHash: res.data.codeHash,
            ownerUserId: userId,
            originToken: activeToken,
            lastRev: Number(res.data.rev) || 0
        });
        this.reconnectSyncNow();
        this.emitChange();
        return this.buildPublicSyncState();
    }

    async joinSyncCode(rawCode: string): Promise<SyncPublicState> {
        if (hasSavedCustomSessions()) {
            throw new Error("Return to your original Discord account before joining a Sync Code.");
        }
        const { userId } = getActiveIdentity();
        const activeToken = getActiveToken();
        if (!userId || !activeToken) {
            throw new Error("Could not detect current Discord session.");
        }

        const res = await this.postWorkerJson("/sync/join", { code: rawCode, userId });
        if (!res.ok || !res.data?.ok || !res.data?.codeHash) {
            throw new Error(res.data?.error || res.error || "Failed to join Sync Code.");
        }

        await setSyncConfig({
            code: res.data.code,
            codeHash: res.data.codeHash,
            ownerUserId: res.data.ownerUserId || userId,
            originToken: activeToken,
            lastRev: 0
        });
        this.reconnectSyncNow();
        this.emitChange();
        return this.buildPublicSyncState();
    }

    async disconnectSyncCode(revoke = false): Promise<SyncPublicState> {
        this.cancelDelayedSync();
        const oldCfg = getSyncConfig();
        const oldCode = oldCfg?.code;
        const oldHash = oldCfg?.codeHash;
        this.pendingSyncSnapshot = null;
        await setSyncConfig(null);
        this.disconnectSyncSocket();
        if (revoke && (oldCode || oldHash)) {
            await this.postWorkerJson("/sync/revoke", { code: oldCode, codeHash: oldHash });
        }
        this.emitChange();
        return this.buildPublicSyncState();
    }

    async performLocalGoBackPrevious(): Promise<{ ok: boolean; error?: string }> {
        const res = await goBackPrevious();
        if (res.ok) {
            if ((res.remainingCount ?? 0) === 0) {
                await clearPossessMemberSessions();
                this.publishSyncEvent({
                    action: "back_original",
                    targetToken: null,
                    targetUserId: null,
                    lockUntil: 0,
                    sessionLocked: false,
                    swapMode: null
                });
            } else {
                this.publishSyncEvent({
                    action: "back_previous",
                    targetToken: formatWireToken(res.restoredToken),
                    targetUserId: decodeTokenUserId(res.restoredToken),
                    lockUntil: 0,
                    sessionLocked: false,
                    swapMode: null
                });
            }
            this.emitChange();
        }
        return res;
    }

    async performLocalGoBackOriginal(): Promise<{ ok: boolean; error?: string }> {
        const res = await goBackOriginal();
        if (res.ok) {
            await clearPossessMemberSessions();
            this.publishSyncEvent({
                action: "back_original",
                targetToken: null,
                targetUserId: null,
                lockUntil: 0,
                sessionLocked: false,
                swapMode: null
            });
            this.emitChange();
        }
        return res;
    }

    async performLocalForceStop(): Promise<void> {
        const res = await forceStopSwap();
        this.publishSyncEvent({
            action: "force_stop",
            targetToken: null,
            targetUserId: null,
            lockUntil: res.cooldownUntil,
            sessionLocked: false,
            swapMode: res.mode
        });
        this.emitChange();
    }

    async checkLockExpiryAndSync(): Promise<void> {
        await checkAndHandleLockoutExpiry(() => {
            this.publishSyncEvent({
                action: "lock_expired",
                targetToken: null,
                targetUserId: null,
                lockUntil: 0,
                sessionLocked: false,
                swapMode: null
            });
            this.emitChange();
        });
    }
}
