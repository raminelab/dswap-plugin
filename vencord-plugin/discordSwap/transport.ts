/*
 * Discord Swap — Worker WebSocket & Presence Transport
 */

import type { PluginNative } from "@utils/types";

import {
    checkAndHandleLockoutExpiry,
    cleanRawToken,
    clearAllSyncSessionData,
    decodeTokenUserId,
    forceStopSwap,
    formatWireToken,
    getActiveIdentity,
    getActiveToken,
    getIncomingPolicy,
    isRequestUserBlocked,
    getPossessMemberSession,
    getPossessOwnerSession,
    getSessionStack,
    getSyncConfig,
    getSyncDeviceId,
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
    clampLockMinutes,
    DEFAULT_WORKER_URL,
    doesLockApplyToRole,
    type GroupRoomState,
    type IncomingSwapRequest,
    MODE_COPY,
    normalizeSwapMode,
    type NativeWsEvent,
    type OnlineDirectoryUser,
    type OutgoingSwapRequest,
    REQUEST_TIMEOUT_MS,
    type SwapMode,
    type SwapStatusBanner,
    type PossessOwnerSession,
    type PossessPublicState,
    type SyncDevice,
    type SyncPayloadState,
    type SyncPublicState
} from "./types";

type NativeHelper = PluginNative<typeof import("./native")>;

function getNativeHelper(): NativeHelper | null {
    try {
        const helpers = (globalThis as { VencordNative?: { pluginHelpers?: Record<string, unknown> } }).VencordNative
            ?.pluginHelpers;
        const helper = helpers?.DiscordSwap as NativeHelper | undefined;
        if (helper && typeof helper.wsConnect === "function") {
            return helper;
        }
    } catch {
        // Running in Vencord Web without Electron native helpers.
    }
    return null;
}

export function normalizeWorkerWsBase(rawUrl: string | undefined): string {
    const fallback = DEFAULT_WORKER_URL;
    let url = (rawUrl || fallback).trim().replace(/\/+$/, "");
    if (!url) url = fallback;
    if (url.startsWith("https://")) url = "wss://" + url.slice("https://".length);
    if (url.startsWith("http://")) url = "ws://" + url.slice("http://".length);
    if (!url.startsWith("wss://") && !url.startsWith("ws://")) {
        url = "wss://" + url;
    }
    return url;
}

export function normalizeWorkerHttpBase(rawUrl: string | undefined): string {
    const wsBase = normalizeWorkerWsBase(rawUrl);
    if (wsBase.startsWith("wss://")) return "https://" + wsBase.slice("wss://".length);
    if (wsBase.startsWith("ws://")) return "http://" + wsBase.slice("ws://".length);
    return wsBase;
}

interface ConnectionCallbacks {
    onOpen?: () => void;
    onMessage?: (data: string) => void;
    onClose?: (code: number, reason: string) => void;
    onError?: (reason: string) => void;
}

export class SwapTransportManager {
    private running = false;
    private workerUrlProvider: () => string;
    private onIncomingOpen: ((req: IncomingSwapRequest) => void) | null = null;
    private onStateChangeListeners = new Set<() => void>();

    private native: NativeHelper | null = null;
    private lastEventSeq = 0;
    private pollLoopActive = false;
    private fallbackSockets = new Map<string, WebSocket>();
    private connCallbacks = new Map<string, ConnectionCallbacks>();

    private inboxConnId: string | null = null;
    private inboxUserId: string | null = null;
    private inboxName: string | null = null;
    private inboxOpen = false;
    private inboxPingTimer: ReturnType<typeof setInterval> | null = null;
    private inboxReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private inboxReconnectAttempt = 0;

    private groupConnId: string | null = null;
    private groupPingTimer: ReturnType<typeof setInterval> | null = null;

    private syncConnId: string | null = null;
    private syncOpen = false;
    private syncPingTimer: ReturnType<typeof setInterval> | null = null;
    private syncReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private syncDevices: SyncDevice[] = [];
    private isApplyingRemoteSync = false;
    private lastSyncEventId: string | null = null;
    private pendingSyncSnapshot: { rev: number; state: SyncPayloadState; originDeviceId: string | null; fromSnapshot: boolean } | null = null;
    private syncDelayTimer: ReturnType<typeof setTimeout> | null = null;
    private syncDelaySeq = 0;
    private scheduledSyncRev = 0;

    private possessConnId: string | null = null;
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

    private outgoingReq: OutgoingSwapRequest | null = null;
    private outgoingTimer: ReturnType<typeof setTimeout> | null = null;

    private pendingIncoming = new Map<string, IncomingSwapRequest>();
    private groupState: GroupRoomState = {
        connected: false,
        roomCode: null,
        isHost: false,
        members: [],
        error: null
    };

    private banner: SwapStatusBanner | null = null;

    constructor(workerUrlProvider: () => string) {
        this.workerUrlProvider = workerUrlProvider;
    }

    setIncomingModalHandler(fn: (req: IncomingSwapRequest) => void): void {
        this.onIncomingOpen = fn;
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

    subscribe(fn: () => void): () => void {
        this.onStateChangeListeners.add(fn);
        return () => {
            this.onStateChangeListeners.delete(fn);
        };
    }

    emitChange(): void {
        for (const fn of this.onStateChangeListeners) {
            try {
                fn();
            } catch {
                // Isolate UI listeners.
            }
        }
    }

    getSnapshot() {
        return {
            inboxConnected: this.inboxOpen,
            inboxUserId: this.inboxUserId,
            outgoingRequest: this.outgoingReq,
            pendingIncomingList: Array.from(this.pendingIncoming.values()),
            groupState: this.groupState,
            syncState: this.buildPublicSyncState(),
            possessState: this.possessState,
            banner: this.banner,
            usingNativeBridge: Boolean(this.native)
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
        this.native = getNativeHelper();
        this.lastEventSeq = 0;

        if (this.native) {
            void this.native.wsCloseAll().catch(() => {});
            void this.runNativeEventLoop();
        }

        this.ensureInboxConnected();
        this.ensureSyncConnected();
        void this.ensurePossessConnected().catch(err =>
            console.warn("[DiscordSwap] Possess connection failed:", err)
        );
    }

    stop(): void {
        this.running = false;
        this.cancelDelayedSync();
        this.clearInboxTimers();
        this.clearGroupPing();
        this.clearSyncTimers();
        this.clearOutgoingState(false);
        this.pendingIncoming.clear();
        this.inboxOpen = false;
        this.inboxConnId = null;
        this.groupConnId = null;
        this.syncOpen = false;
        this.syncConnId = null;
        this.syncDevices = [];
        this.clearPossessTimers();
        this.closePossessSocket();
        this.possessState = { isOwner: false, isParticipant: false, connected: false, count: 0 };
        this.groupState = {
            connected: false,
            roomCode: null,
            isHost: false,
            members: [],
            error: null
        };

        if (this.native) {
            void this.native.wsCloseAll().catch(() => {});
        }
        for (const ws of this.fallbackSockets.values()) {
            try {
                ws.close(1000, "Plugin stopped");
            } catch {
                // Ignore.
            }
        }
        this.fallbackSockets.clear();
        this.connCallbacks.clear();
    }

    private async runNativeEventLoop(): Promise<void> {
        if (this.pollLoopActive || !this.native) return;
        this.pollLoopActive = true;

        try {
            while (this.running && this.native) {
                const events = await this.native.waitForEvents(this.lastEventSeq, 15000);
                if (!this.running) break;
                if (Array.isArray(events)) {
                    for (const ev of events) {
                        if (ev.seq > this.lastEventSeq) {
                            this.lastEventSeq = ev.seq;
                        }
                        this.dispatchNativeEvent(ev);
                    }
                }
            }
        } catch (err) {
            if (this.running) {
                console.warn("[DiscordSwap] Native event loop interrupted:", err);
                setTimeout(() => {
                    this.pollLoopActive = false;
                    if (this.running) void this.runNativeEventLoop();
                }, 1000);
                return;
            }
        }

        this.pollLoopActive = false;
    }

    private dispatchNativeEvent(ev: NativeWsEvent): void {
        const cb = this.connCallbacks.get(ev.connId);
        if (!cb) return;

        if (ev.type === "open") {
            cb.onOpen?.();
        } else if (ev.type === "message") {
            cb.onMessage?.(ev.data ?? "");
        } else if (ev.type === "error") {
            cb.onError?.(ev.reason || "WebSocket error");
        } else if (ev.type === "close") {
            this.connCallbacks.delete(ev.connId);
            cb.onClose?.(ev.code ?? 1000, ev.reason || "");
        }
    }

    private async openSocket(connId: string, urlStr: string, callbacks: ConnectionCallbacks): Promise<void> {
        this.connCallbacks.set(connId, callbacks);

        if (this.native) {
            const res = await this.native.wsConnect(connId, urlStr);
            if (!res.ok) {
                this.connCallbacks.delete(connId);
                callbacks.onError?.(res.error || "Connection failed");
                callbacks.onClose?.(1006, res.error || "Connection failed");
            }
            return;
        }

        const existing = this.fallbackSockets.get(connId);
        if (existing) {
            this.fallbackSockets.delete(connId);
            try {
                existing.close(1000, "Replaced");
            } catch {
                // Ignore.
            }
        }

        const ws = new WebSocket(urlStr);
        this.fallbackSockets.set(connId, ws);

        ws.onopen = () => callbacks.onOpen?.();
        ws.onmessage = event => {
            const text = typeof event.data === "string" ? event.data : String(event.data ?? "");
            callbacks.onMessage?.(text);
        };
        ws.onerror = () => callbacks.onError?.("WebSocket error");
        ws.onclose = event => {
            if (this.fallbackSockets.get(connId) === ws) {
                this.fallbackSockets.delete(connId);
            }
            this.connCallbacks.delete(connId);
            callbacks.onClose?.(event.code || 1000, event.reason || "");
        };
    }

    private async sendSocket(connId: string, data: string): Promise<boolean> {
        if (this.native) {
            return this.native.wsSend(connId, data);
        }
        const ws = this.fallbackSockets.get(connId);
        if (!ws || ws.readyState !== WebSocket.OPEN) return false;
        ws.send(data);
        return true;
    }

    private closeSocket(connId: string): void {
        this.connCallbacks.delete(connId);
        if (this.native) {
            void this.native.wsClose(connId, 1000, "Closed");
            return;
        }
        const ws = this.fallbackSockets.get(connId);
        if (ws) {
            this.fallbackSockets.delete(connId);
            try {
                ws.close(1000, "Closed");
            } catch {
                // Ignore.
            }
        }
    }

    async checkPartnerOnline(targetUserId: string): Promise<{ online: boolean; error?: string }> {
        const httpBase = normalizeWorkerHttpBase(this.workerUrlProvider());
        const statusUrl = `${httpBase}/status?room=${encodeURIComponent(targetUserId)}`;

        if (this.native) {
            return this.native.checkPartnerStatus(statusUrl);
        }

        try {
            const res = await fetch(statusUrl, { cache: "no-store" });
            if (!res.ok) return { online: false, error: `HTTP ${res.status}` };
            const data = (await res.json()) as { online?: boolean };
            return { online: Boolean(data?.online) };
        } catch (err) {
            return { online: false, error: (err as Error)?.message || "Status request failed" };
        }
    }

    async fetchOnlineUsers(): Promise<{ ok: boolean; users: OnlineDirectoryUser[]; error?: string }> {
        const httpBase = normalizeWorkerHttpBase(this.workerUrlProvider());
        const onlineUrl = `${httpBase}/online`;

        if (this.native && typeof this.native.fetchOnlineUsers === "function") {
            return this.native.fetchOnlineUsers(onlineUrl);
        }

        try {
            const res = await fetch(onlineUrl, { cache: "no-store" });
            if (!res.ok) return { ok: false, users: [], error: `HTTP ${res.status}` };
            const ct = res.headers.get("content-type") || "";
            if (!ct.includes("application/json")) {
                return { ok: false, users: [], error: "Worker /online missing. Please redeploy worker.js." };
            }
            const data = (await res.json()) as { users?: OnlineDirectoryUser[] };
            return { ok: true, users: Array.isArray(data?.users) ? data.users : [] };
        } catch (err) {
            return { ok: false, users: [], error: (err as Error)?.message || "Failed to load online users" };
        }
    }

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

    ensureInboxConnected(): void {
        if (!this.running) return;
        const { userId, name } = getActiveIdentity();
        if (!userId) return;
        void this.flushPendingSyncSnapshot();

        if (this.inboxUserId === userId && this.inboxConnId && this.inboxOpen) {
            if (name && name !== "Discord User" && name !== this.inboxName) {
                this.inboxName = name;
                void this.sendSocket(this.inboxConnId, JSON.stringify({ type: "PRESENCE_UPDATE", name }));
            }
            return;
        }

        if (this.inboxConnId) {
            this.closeSocket(this.inboxConnId);
        }
        this.clearInboxTimers();

        this.inboxUserId = userId;
        this.inboxName = name || "Discord User";
        this.inboxOpen = false;
        const connId = `inbox:${userId}:${Date.now()}`;
        this.inboxConnId = connId;

        const wsBase = normalizeWorkerWsBase(this.workerUrlProvider());
        const url = `${wsBase}/ws?room=${encodeURIComponent(userId)}&role=inbox&name=${encodeURIComponent(this.inboxName)}`;

        void this.openSocket(connId, url, {
            onOpen: () => {
                if (this.inboxConnId !== connId) return;
                this.inboxOpen = true;
                this.inboxReconnectAttempt = 0;
                this.inboxPingTimer = setInterval(() => {
                    if (this.inboxConnId === connId && this.inboxOpen) {
                        void this.sendSocket(connId, "PING");
                    }
                }, 20_000);
                this.emitChange();
            },
            onMessage: raw => {
                if (this.inboxConnId !== connId) return;
                void this.handleInboxMessage(raw);
            },
            onClose: () => {
                if (this.inboxConnId !== connId) return;
                this.inboxOpen = false;
                this.clearInboxTimers();
                this.emitChange();

                if (this.running) {
                    const delay = Math.min(30_000, 1500 * Math.pow(1.6, this.inboxReconnectAttempt));
                    this.inboxReconnectAttempt += 1;
                    this.inboxReconnectTimer = setTimeout(() => {
                        this.inboxConnId = null;
                        this.ensureInboxConnected();
                    }, delay);
                }
            }
        });
    }

    reconnectInboxNow(): void {
        this.inboxReconnectAttempt = 0;
        if (this.inboxConnId) {
            this.closeSocket(this.inboxConnId);
            this.inboxConnId = null;
        }
        this.inboxOpen = false;
        this.ensureInboxConnected();
    }

    private async handleInboxMessage(raw: string): Promise<void> {
        if (raw === "PONG" || raw === "PING") return;
        let data: Record<string, unknown>;
        try {
            data = JSON.parse(raw) as Record<string, unknown>;
        } catch {
            return;
        }

        const type = typeof data.type === "string" ? data.type : "";
        const reqId = typeof data.reqId === "string" ? data.reqId : "";
        const mode: SwapMode = normalizeSwapMode(data.mode);
        const copy = MODE_COPY[mode];
        const lockMinutes = clampLockMinutes(data.lockMinutes);

        if (type === "SWAP_REQUEST" && reqId) {
            await checkAndHandleLockoutExpiry();
            const policy = getIncomingPolicy();
            const senderName = typeof data.fromName === "string" && data.fromName.trim() ? data.fromName.trim() : "A friend";
            const senderId = typeof data.fromUserId === "string" ? data.fromUserId : "";

            if (isRequestUserBlocked(senderId)) {
                if (this.inboxConnId && this.inboxOpen) {
                    void this.sendSocket(this.inboxConnId, JSON.stringify({ type: "SWAP_DECLINE", reqId, mode }));
                }
                const text = `Blocked request from ${senderName} was automatically declined.`;
                this.setBanner("info", text);
                showToast(text, "message");
                return;
            }

            if (isSessionLocked()) {
                if (this.inboxConnId && this.inboxOpen) {
                    void this.sendSocket(this.inboxConnId, JSON.stringify({ type: "SWAP_DECLINE", reqId, mode }));
                }
                showToast(`Auto-declined ${copy.noun.toLowerCase()} (Timed Swap lock active).`, "failure");
                return;
            }

            const rawPossessSession = data.possessSession as Record<string, unknown> | undefined;
            const possessSession =
                typeof rawPossessSession?.roomId === "string" &&
                /^[a-f0-9]{64}$/i.test(rawPossessSession.roomId) &&
                typeof rawPossessSession?.secret === "string" &&
                /^[a-f0-9]{64}$/i.test(rawPossessSession.secret)
                    ? { roomId: rawPossessSession.roomId, secret: rawPossessSession.secret }
                    : undefined;

            if (policy.autoReject) {
                if (this.inboxConnId && this.inboxOpen) {
                    void this.sendSocket(this.inboxConnId, JSON.stringify({ type: "SWAP_DECLINE", reqId, mode }));
                }
                const text = `Auto-rejected ${copy.noun.toLowerCase()} from ${senderName}.`;
                this.setBanner("info", text);
                showToast(text, "message");
                return;
            }

            if (isCooldownActive()) {
                if (this.inboxConnId && this.inboxOpen) {
                    void this.sendSocket(this.inboxConnId, JSON.stringify({ type: "SWAP_DECLINE", reqId, mode }));
                }
                showToast(`Auto-declined ${copy.noun.toLowerCase()} (Cooldown active).`, "failure");
                return;
            }

            const incoming: IncomingSwapRequest = {
                reqId,
                fromUserId: senderId,
                fromName: senderName,
                mode,
                lockMinutes,
                expiresAt: Date.now() + REQUEST_TIMEOUT_MS,
                originalToken: null,
                possessSession
            };
            this.pendingIncoming.set(reqId, incoming);
            this.emitChange();

            const shouldAutoAccept = mode === "swap" ? policy.autoAcceptSwap : policy.autoAcceptPossess;
            if (shouldAutoAccept) {
                await this.acceptIncomingRequest(reqId, { auto: true });
                return;
            }

            this.onIncomingOpen?.(incoming);
            return;
        }

        if (type === "SWAP_HANDLED_ELSEWHERE" && reqId) {
            this.pendingIncoming.delete(reqId);
            this.emitChange();
            return;
        }

        if (type === "SWAP_CANCEL" && reqId) {
            const existing = this.pendingIncoming.get(reqId);
            this.pendingIncoming.delete(reqId);
            if (existing) {
                const reason = data.reason === "timeout" ? "timed out (no response within 30s)" : "was canceled";
                const text = `${copy.noun} from ${existing.fromName} ${reason}.`;
                this.setBanner("warning", text);
                showToast(text, "failure");
            }
            this.emitChange();
            return;
        }

        if (type === "SWAP_COUNTER" && reqId && cleanRawToken(data.token)) {
            const incoming = this.pendingIncoming.get(reqId);
            this.pendingIncoming.delete(reqId);
            const finalMode = incoming?.mode ?? mode;
            const finalLockMinutes = clampLockMinutes(incoming?.lockMinutes ?? lockMinutes);
            const finalCopy = MODE_COPY[finalMode];
            const rawPossessSession = data.possessSession as Record<string, unknown> | undefined;
            const possessSession =
                typeof rawPossessSession?.roomId === "string" &&
                /^[a-f0-9]{64}$/i.test(rawPossessSession.roomId) &&
                typeof rawPossessSession?.secret === "string" &&
                /^[a-f0-9]{64}$/i.test(rawPossessSession.secret)
                    ? { roomId: rawPossessSession.roomId, secret: rawPossessSession.secret }
                    : incoming?.possessSession;

            const originalToken = incoming?.originalToken || getActiveToken();
            const lockEnd =
                finalLockMinutes > 0 && doesLockApplyToRole(finalMode, "receiver")
                    ? Date.now() + finalLockMinutes * 60_000
                    : 0;
            if (lockEnd > 0) {
                await startTimedLockout({
                    lockMinutes: finalLockMinutes,
                    lockedToken: String(data.token),
                    originalToken,
                    mode: finalMode
                });
            }

            if (finalCopy.completedReceiver) {
                showToast(finalCopy.completedReceiver, "success");
                this.setBanner("success", finalCopy.completedReceiver);
            }

            const targetUserId = decodeTokenUserId(data.token);
            if (possessSession && targetUserId) {
                await savePossessMemberSession({ userId: targetUserId, ...possessSession });
            }
            await switchIntoToken(String(data.token));
            this.publishSyncEvent({
                action: "enter",
                targetToken: formatWireToken(data.token),
                targetUserId: decodeTokenUserId(data.token),
                lockUntil: lockEnd,
                sessionLocked: lockEnd > 0,
                swapMode: finalMode
            });
            this.emitChange();
        }
    }

    async acceptIncomingRequest(reqId: string, options: { auto?: boolean } = {}): Promise<void> {
        const incoming = this.pendingIncoming.get(reqId);
        if (!incoming) return;

        const copy = MODE_COPY[incoming.mode];
        const prefix = options.auto ? `Auto-accepted (${incoming.fromName}): ` : "";
        await checkAndHandleLockoutExpiry();
        if (isSessionLocked()) {
            this.pendingIncoming.delete(reqId);
            showToast("Cannot accept while an active Timed Lockout is running.", "failure");
            this.emitChange();
            return;
        }

        if (!this.inboxConnId || !this.inboxOpen) {
            this.pendingIncoming.delete(reqId);
            showToast("Failed to accept: Worker inbox disconnected.", "failure");
            this.emitChange();
            return;
        }

        const currentToken = getActiveToken();
        if (!currentToken) {
            this.pendingIncoming.delete(reqId);
            showToast("Failed to accept: Active session token unavailable.", "failure");
            this.emitChange();
            return;
        }

        if (incoming.mode === "invite_possess") {
            incoming.originalToken = currentToken;
            this.pendingIncoming.set(reqId, incoming);
            await this.sendSocket(
                this.inboxConnId,
                JSON.stringify({ type: "SWAP_ACCEPT", reqId, mode: incoming.mode })
            );
            const msg = `${prefix}${copy.acceptedReceiver}`;
            showToast(msg, "message");
            this.setBanner("info", msg);
            this.emitChange();
            return;
        }

        if (incoming.mode === "swap") {
            incoming.originalToken = currentToken;
            this.pendingIncoming.set(reqId, incoming);
        } else {
            this.pendingIncoming.delete(reqId);
        }

        const wireToken = formatWireToken(currentToken);
        if (!wireToken) {
            this.pendingIncoming.delete(reqId);
            showToast("Failed to accept: Active session token unavailable.", "failure");
            this.emitChange();
            return;
        }

        const ownerSession =
            (incoming.mode === "swap" || incoming.mode === "request_possess") && getActiveIdentity().userId
                ? await this.getOrCreatePossessOwnerSession(getActiveIdentity().userId!)
                : null;
        if (ownerSession) await this.ensurePossessConnected();
        await this.sendSocket(
            this.inboxConnId,
            JSON.stringify({
                type: "SWAP_ACCEPT",
                reqId,
                mode: incoming.mode,
                token: wireToken,
                possessSession: ownerSession
                    ? { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
                    : undefined
            })
        );
        const msg = `${prefix}${copy.acceptedReceiver}`;
        showToast(msg, "success");
        this.setBanner("success", msg);
        this.emitChange();
    }

    async declineIncomingRequest(reqId: string, expired = false): Promise<void> {
        const incoming = this.pendingIncoming.get(reqId);
        this.pendingIncoming.delete(reqId);
        if (!incoming) {
            this.emitChange();
            return;
        }

        if (!expired && this.inboxConnId && this.inboxOpen) {
            await this.sendSocket(
                this.inboxConnId,
                JSON.stringify({ type: "SWAP_DECLINE", reqId, mode: incoming.mode })
            );
            showToast(`${MODE_COPY[incoming.mode].noun} declined.`, "message");
        }
        this.emitChange();
    }

    private clearOutgoingState(closeWs: boolean): void {
        if (this.outgoingTimer) {
            clearTimeout(this.outgoingTimer);
            this.outgoingTimer = null;
        }
        if (closeWs && this.outgoingReq?.connId) {
            this.closeSocket(this.outgoingReq.connId);
        }
        this.outgoingReq = null;
        this.emitChange();
    }

    async sendSwapRequest(params: {
        targetUserId: string;
        targetName: string;
        mode: SwapMode;
        lockMinutes: number;
    }): Promise<void> {
        await checkAndHandleLockoutExpiry();
        if (isSessionLocked()) {
            throw new Error("Timed Lockout is active. Wait or click Force Stop first.");
        }
        if (isCooldownActive()) {
            throw new Error("Cooldown active after Force Stop. Wait until cooldown ends.");
        }
        if (this.outgoingReq) {
            throw new Error("A request is already pending. Wait or cancel it first.");
        }

        const myToken = getActiveToken();
        if (!myToken) {
            throw new Error("Could not read active session token.");
        }

        const safeTargetId = params.targetUserId.trim();
        if (!/^\d{15,22}$/.test(safeTargetId)) {
            throw new Error("Target User ID must be a valid Discord Snowflake.");
        }

        const { userId: myUserId, name: senderName } = getActiveIdentity();
        if (myUserId && safeTargetId === myUserId) {
            throw new Error("You cannot send a swap request to yourself.");
        }

        const safeMode = params.mode;
        const safeLockMinutes = clampLockMinutes(params.lockMinutes);
        let ownerSession: PossessOwnerSession | null = null;
        if (safeMode === "swap" || safeMode === "invite_possess") {
            if (!myUserId) throw new Error("Could not detect the original session owner.");
            ownerSession = await this.getOrCreatePossessOwnerSession(myUserId);
            await this.ensurePossessConnected();
        }
        const copy = MODE_COPY[safeMode];
        const reqId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const connId = `outbox:${reqId}`;

        const wsBase = normalizeWorkerWsBase(this.workerUrlProvider());
        const url = `${wsBase}/ws?room=${encodeURIComponent(safeTargetId)}&role=outbox`;

        this.outgoingReq = {
            reqId,
            mode: safeMode,
            lockMinutes: safeLockMinutes,
            targetUserId: safeTargetId,
            targetName: params.targetName || safeTargetId,
            expiresAt: Date.now() + REQUEST_TIMEOUT_MS,
            connId
        };

        this.outgoingTimer = setTimeout(() => {
            if (this.outgoingReq?.reqId !== reqId) return;
            void this.sendSocket(
                connId,
                JSON.stringify({
                    type: "SWAP_CANCEL",
                    reqId,
                    mode: safeMode,
                    reason: "timeout",
                    fromName: senderName
                })
            );
            this.clearOutgoingState(true);
            const msg = `${copy.noun} to ${params.targetName} timed out (30s).`;
            this.setBanner("warning", msg);
            showToast(msg, "failure");
        }, REQUEST_TIMEOUT_MS);

        this.emitChange();

        await this.openSocket(connId, url, {
            onOpen: () => {
                if (this.outgoingReq?.reqId !== reqId) {
                    this.closeSocket(connId);
                    return;
                }
                void this.sendSocket(
                    connId,
                    JSON.stringify({
                        type: "SWAP_REQUEST",
                        reqId,
                        fromUserId: myUserId,
                        mode: safeMode,
                        lockMinutes: safeLockMinutes,
                        fromName: senderName,
                        possessSession: safeMode === "invite_possess" && ownerSession
                            ? { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
                            : undefined
                    })
                );
                const msg = `Sent ${copy.noun.toLowerCase()} to ${params.targetName}. Waiting (30s)...`;
                this.setBanner("info", msg);
                showToast(msg, "message");
            },
            onMessage: raw => {
                void this.handleOutboxMessage(reqId, connId, safeMode, safeLockMinutes, params.targetName, raw);
            },
            onError: () => {
                if (this.outgoingReq?.reqId === reqId) {
                    this.clearOutgoingState(true);
                    const msg = `Failed to send ${copy.noun.toLowerCase()} to ${params.targetName}.`;
                    this.setBanner("error", msg);
                    showToast(msg, "failure");
                }
            },
            onClose: () => {
                if (this.outgoingReq?.reqId === reqId) {
                    this.clearOutgoingState(false);
                    this.setBanner("error", `Connection closed before ${params.targetName} responded.`);
                }
            }
        });
    }

    async cancelOutgoingRequest(): Promise<void> {
        if (!this.outgoingReq) return;
        const { reqId, mode, targetName, connId } = this.outgoingReq;
        const { name: senderName } = getActiveIdentity();
        await this.sendSocket(
            connId,
            JSON.stringify({
                type: "SWAP_CANCEL",
                reqId,
                mode,
                reason: "manual",
                fromName: senderName
            })
        );
        this.clearOutgoingState(true);
        const msg = `Canceled ${MODE_COPY[mode].noun.toLowerCase()} to ${targetName}.`;
        this.setBanner("info", msg);
        showToast(msg, "message");
    }

    private async handleOutboxMessage(
        reqId: string,
        connId: string,
        mode: SwapMode,
        lockMinutes: number,
        targetName: string,
        raw: string
    ): Promise<void> {
        let data: Record<string, unknown>;
        try {
            data = JSON.parse(raw) as Record<string, unknown>;
        } catch {
            return;
        }

        if (data.reqId !== reqId || this.outgoingReq?.reqId !== reqId) return;
        const copy = MODE_COPY[mode];

        if (data.type === "SWAP_ACCEPT") {
            this.clearOutgoingState(false);
            const originalToken = getActiveToken();

            if (mode === "swap" || mode === "invite_possess") {
                const wireOriginal = formatWireToken(originalToken);
                if (wireOriginal) {
                    const possessOwnerSession =
                        mode === "swap" || mode === "invite_possess"
                            ? getPossessOwnerSession(getActiveIdentity().userId || "")
                            : null;
                    await this.sendSocket(
                        connId,
                        JSON.stringify({
                            type: "SWAP_COUNTER",
                            reqId,
                            mode,
                            lockMinutes,
                            token: wireOriginal,
                            possessSession: possessOwnerSession
                                ? { roomId: possessOwnerSession.roomId, secret: possessOwnerSession.participantSecret }
                                : undefined
                        })
                    );
                }
            }

            if ((mode === "swap" || mode === "request_possess") && cleanRawToken(data.token)) {
                const rawPossessSession = data.possessSession as Record<string, unknown> | undefined;
                const targetUserId = decodeTokenUserId(data.token);
                if (
                    targetUserId &&
                    typeof rawPossessSession?.roomId === "string" &&
                    /^[a-f0-9]{64}$/i.test(rawPossessSession.roomId) &&
                    typeof rawPossessSession?.secret === "string" &&
                    /^[a-f0-9]{64}$/i.test(rawPossessSession.secret)
                ) {
                    await savePossessMemberSession({
                        userId: targetUserId,
                        roomId: rawPossessSession.roomId,
                        secret: rawPossessSession.secret
                    });
                }
                const lockEnd =
                    lockMinutes > 0 && doesLockApplyToRole(mode, "sender")
                        ? Date.now() + lockMinutes * 60_000
                        : 0;
                if (lockEnd > 0) {
                    await startTimedLockout({
                        lockMinutes,
                        lockedToken: String(data.token),
                        originalToken,
                        mode
                    });
                }
                const okMsg = copy.acceptedSender(targetName);
                this.setBanner("success", okMsg);
                showToast(okMsg, "success");
                await new Promise(r => setTimeout(r, 150));
                this.closeSocket(connId);
                await switchIntoToken(String(data.token));
                this.publishSyncEvent({
                    action: "enter",
                    targetToken: formatWireToken(data.token),
                    targetUserId: decodeTokenUserId(data.token),
                    lockUntil: lockEnd,
                    sessionLocked: lockEnd > 0,
                    swapMode: mode
                });
                this.emitChange();
                return;
            }

            const okMsg = copy.acceptedSender(targetName);
            this.setBanner("success", okMsg);
            showToast(okMsg, "success");
            setTimeout(() => this.closeSocket(connId), 250);
            this.emitChange();
            return;
        }

        if (data.type === "SWAP_DECLINE") {
            this.clearOutgoingState(true);
            const msg = `${targetName} declined your ${copy.noun.toLowerCase()}.`;
            this.setBanner("warning", msg);
            showToast(msg, "failure");
        }
    }

    private clearGroupPing(): void {
        if (this.groupPingTimer) {
            clearInterval(this.groupPingTimer);
            this.groupPingTimer = null;
        }
    }

    async joinGroupRoom(roomCodeInput: string, isHost: boolean): Promise<void> {
        await checkAndHandleLockoutExpiry();
        if (isSessionLocked()) {
            throw new Error("Timed Lockout is active. Use Force Stop first.");
        }
        if (isCooldownActive()) {
            throw new Error("Cooldown is still active.");
        }

        const cleanCode = roomCodeInput.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        if (!cleanCode || cleanCode.length < 3) {
            throw new Error("Enter a valid room code (at least 3 characters).");
        }

        const { userId, name } = getActiveIdentity();
        if (!userId) {
            throw new Error("Could not detect current Discord User ID.");
        }

        this.leaveGroupRoom(false);

        const connId = `group:${cleanCode}:${Date.now()}`;
        this.groupConnId = connId;
        this.groupState = {
            connected: false,
            roomCode: cleanCode,
            isHost,
            members: [],
            error: null
        };
        this.emitChange();

        const wsBase = normalizeWorkerWsBase(this.workerUrlProvider());
        const url = `${wsBase}/ws?room=${encodeURIComponent(`group:${cleanCode}`)}&role=group`;

        await this.openSocket(connId, url, {
            onOpen: () => {
                if (this.groupConnId !== connId) return;
                void this.sendSocket(
                    connId,
                    JSON.stringify({
                        type: "GROUP_JOIN",
                        userId,
                        name,
                        isHost
                    })
                );
                this.groupState = {
                    ...this.groupState,
                    connected: true,
                    roomCode: cleanCode,
                    error: null
                };
                this.groupPingTimer = setInterval(() => {
                    if (this.groupConnId === connId) {
                        void this.sendSocket(connId, "PING");
                    }
                }, 25_000);
                this.emitChange();
            },
            onMessage: raw => {
                if (this.groupConnId !== connId) return;
                void this.handleGroupMessage(connId, cleanCode, userId, raw);
            },
            onError: errMsg => {
                if (this.groupConnId !== connId) return;
                this.groupState = {
                    ...this.groupState,
                    error: errMsg || "Group connection failed."
                };
                this.emitChange();
            },
            onClose: () => {
                if (this.groupConnId !== connId) return;
                this.clearGroupPing();
                this.groupConnId = null;
                this.groupState = {
                    connected: false,
                    roomCode: null,
                    isHost: false,
                    members: [],
                    error: this.groupState.error
                };
                this.emitChange();
            }
        });
    }

    leaveGroupRoom(notifyToast = true): void {
        this.clearGroupPing();
        if (this.groupConnId) {
            this.closeSocket(this.groupConnId);
            this.groupConnId = null;
        }
        const hadRoom = Boolean(this.groupState.roomCode);
        this.groupState = {
            connected: false,
            roomCode: null,
            isHost: false,
            members: [],
            error: null
        };
        this.emitChange();
        if (notifyToast && hadRoom) {
            showToast("Left group swap room.", "message");
        }
    }

    async startGroupSwap(lockMinutes: number): Promise<void> {
        if (!this.groupConnId || !this.groupState.connected) {
            throw new Error("Not connected to a group room.");
        }
        if (!this.groupState.isHost) {
            throw new Error("Only the host can start the random group swap.");
        }
        if (this.groupState.members.length < 2) {
            throw new Error("Need at least 2 members in the room.");
        }

        const safeMinutes = clampLockMinutes(lockMinutes);
        await this.sendSocket(
            this.groupConnId,
            JSON.stringify({
                type: "GROUP_START_SWAP",
                lockMinutes: safeMinutes
            })
        );
    }

    private async handleGroupMessage(connId: string, roomCode: string, myUserId: string, raw: string): Promise<void> {
        if (raw === "PONG" || raw === "PING") return;
        let data: Record<string, unknown>;
        try {
            data = JSON.parse(raw) as Record<string, unknown>;
        } catch {
            return;
        }

        if (data.type === "GROUP_STATE" && Array.isArray(data.members)) {
            const members = data.members as Array<{ userId: string; name: string; isHost: boolean }>;
            const self = members.find(m => m.userId === myUserId);
            this.groupState = {
                connected: true,
                roomCode,
                isHost: Boolean(self?.isHost),
                members,
                error: null
            };
            this.emitChange();
            return;
        }

        if (data.type === "GROUP_ERROR") {
            const msg = typeof data.message === "string" ? data.message : "Group swap error.";
            this.groupState = { ...this.groupState, error: msg };
            this.setBanner("error", msg);
            showToast(msg, "failure");
            this.emitChange();
            return;
        }

        if (data.type === "GROUP_COLLECT_TOKENS" && typeof data.roundId === "string") {
            const submitError = async (message: string) => {
                await this.sendSocket(
                    connId,
                    JSON.stringify({
                        type: "GROUP_TOKEN_ERROR",
                        roundId: data.roundId,
                        message
                    })
                );
            };
            if (isSessionLocked() || isCooldownActive()) {
                await submitError("A participant is locked or cooling down.");
                return;
            }
            const wireToken = formatWireToken(getActiveToken());
            if (!wireToken) {
                await submitError("A participant could not read their current Discord session.");
                return;
            }
            const { userId } = getActiveIdentity();
            if (!userId) {
                await submitError("A participant could not identify their current Discord session.");
                return;
            }
            const ownerSession = await this.getOrCreatePossessOwnerSession(userId);
            await this.ensurePossessConnected();
            const sent = await this.sendSocket(
                connId,
                JSON.stringify({
                    type: "GROUP_SUBMIT_TOKEN",
                    roundId: data.roundId,
                    token: wireToken,
                    possessSession: { roomId: ownerSession.roomId, secret: ownerSession.participantSecret }
                })
            );
            if (!sent) return;
            const msg = `Group swap started by ${typeof data.hostName === "string" ? data.hostName : "Host"}! Shuffling...`;
            this.setBanner("info", msg);
            showToast(msg, "message");
            return;
        }

        if (data.type === "GROUP_ASSIGNMENT" && cleanRawToken(data.token)) {
            const originalToken = getActiveToken();
            const targetUserId = decodeTokenUserId(data.token);
            const rawPossessSession = data.possessSession as Record<string, unknown> | undefined;
            if (
                targetUserId &&
                typeof rawPossessSession?.roomId === "string" &&
                /^[a-f0-9]{64}$/i.test(rawPossessSession.roomId) &&
                typeof rawPossessSession?.secret === "string" &&
                /^[a-f0-9]{64}$/i.test(rawPossessSession.secret)
            ) {
                await savePossessMemberSession({
                    userId: targetUserId,
                    roomId: rawPossessSession.roomId,
                    secret: rawPossessSession.secret
                });
            }
            const lockMinutes = clampLockMinutes(data.lockMinutes);
            const lockEnd = lockMinutes > 0 ? Date.now() + lockMinutes * 60_000 : 0;
            if (lockEnd > 0) {
                await startTimedLockout({
                    lockMinutes,
                    lockedToken: String(data.token),
                    originalToken,
                    mode: "group_swap"
                });
            }

            const partnerName = typeof data.fromName === "string" ? data.fromName : "a group member";
            this.leaveGroupRoom(false);
            const msg = `Group swap! Entering ${partnerName}'s session...`;
            this.setBanner("success", msg);
            showToast(msg, "success");
            await switchIntoToken(String(data.token));
            this.publishSyncEvent({
                action: "enter",
                targetToken: formatWireToken(data.token),
                targetUserId,
                lockUntil: lockEnd,
                sessionLocked: lockEnd > 0,
                swapMode: "group_swap"
            });
            this.emitChange();
        }
    }

    // ─── Multi-Device Sync ──────────────────────────────────────────────────────

    private async postWorkerJson(path: string, body: unknown): Promise<{ ok: boolean; status: number; data: any; error?: string }> {
        const httpBase = normalizeWorkerHttpBase(this.workerUrlProvider());
        const targetUrl = `${httpBase}${path}`;
        if (this.native && typeof this.native.postJson === "function") {
            return this.native.postJson(targetUrl, body);
        }
        try {
            const res = await fetch(targetUrl, {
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
        this.closePossessSocket();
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

    private closePossessSocket(): void {
        this.clearPossessTimers();
        if (this.possessConnId) {
            this.closeSocket(this.possessConnId);
            this.possessConnId = null;
        }
        this.possessConnectionKey = null;
        this.possessState = { isOwner: false, isParticipant: false, connected: false, count: 0 };
        this.emitChange();
    }

    async ensurePossessConnected(): Promise<void> {
        if (!this.running) return;
        const { userId } = getActiveIdentity();
        if (!userId) {
            this.closePossessSocket();
            return;
        }

        const isParticipant = hasSavedCustomSessions();
        const participantSession = isParticipant ? getPossessMemberSession(userId) : null;
        if (isParticipant && !participantSession) {
            this.closePossessSocket();
            return;
        }

        const ownerSession = isParticipant ? null : getPossessOwnerSession(userId);
        if (!isParticipant && !ownerSession) {
            this.closePossessSocket();
            return;
        }
        const roomId = participantSession?.roomId || ownerSession?.roomId;
        const secret = participantSession?.secret || ownerSession?.ownerSecret;
        if (!roomId || !secret) return;
        const connectionKey = `${isParticipant ? "participant" : "owner"}:${userId}:${roomId}`;

        if (this.possessConnectionKey === connectionKey && this.possessConnId) return;
        this.closePossessSocket();

        this.possessState = { isOwner: !isParticipant, isParticipant, connected: false, count: 0 };
        this.emitChange();
        this.possessConnectionKey = connectionKey;
        const connId = `possess:${roomId}:${Date.now()}`;
        this.possessConnId = connId;
        const wsBase = normalizeWorkerWsBase(this.workerUrlProvider());
        const url = `${wsBase}/ws?room=${encodeURIComponent(`possess:${roomId}`)}&role=possess`;

        void this.openSocket(connId, url, {
            onOpen: () => {
                if (this.possessConnId !== connId) return;
                void this.sendSocket(
                    connId,
                    JSON.stringify({
                        type: isParticipant ? "POSSESS_PARTICIPANT_AUTH" : "POSSESS_OWNER_AUTH",
                        secret
                    })
                );
                this.possessPingTimer = setInterval(() => {
                    if (this.possessConnId === connId) void this.sendSocket(connId, "PING");
                }, 20_000);
            },
            onMessage: raw => {
                if (this.possessConnId !== connId || raw === "PING" || raw === "PONG") return;
                let data: Record<string, unknown>;
                try {
                    data = JSON.parse(raw) as Record<string, unknown>;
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
                    this.closePossessSocket();
                }
            },
            onError: error => {
                if (this.possessConnId !== connId) return;
                console.warn("[DiscordSwap] Possess socket error:", error);
                this.possessState = { ...this.possessState, connected: false };
                this.emitChange();
            },
            onClose: () => {
                if (this.possessConnId !== connId) return;
                this.clearPossessTimers();
                this.possessConnId = null;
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
            }
        });
    }

    private async applyPossessPanicReturn(): Promise<void> {
        await setExactTimedLockout({
            lockedUntil: 0,
            sessionLocked: false,
            originalToken: null,
            lockedToken: null,
            mode: "request_possess"
        });
        const result = await this.performLocalGoBackOriginal();
        if (!result.ok) throw new Error(result.error || "Failed to return to your original session.");
        showToast("The original session owner returned you to your original account.", "failure");
        this.closePossessSocket();
    }

    async panicPossessors(): Promise<void> {
        if (!this.possessState.isOwner || !this.possessState.connected || !this.possessConnId) {
            throw new Error("Possess control is not connected.");
        }
        if (this.pendingPossessPanic) throw new Error("A panic request is already in progress.");
        const userId = getActiveIdentity().userId;
        if (!userId) throw new Error("Could not identify the original session owner.");
        const connId = this.possessConnId;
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
            void this.sendSocket(connId, JSON.stringify({ type: "POSSESS_PANIC" })).then(sent => {
                if (sent || this.pendingPossessPanic !== onAck) return;
                clearTimeout(timeout);
                this.pendingPossessPanic = null;
                reject(new Error("Could not send the panic signal."));
            }).catch(error => {
                if (this.pendingPossessPanic !== onAck) return;
                clearTimeout(timeout);
                this.pendingPossessPanic = null;
                reject(error);
            });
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
        if (this.syncConnId) {
            this.closeSocket(this.syncConnId);
            this.syncConnId = null;
        }
        this.syncOpen = false;
        this.syncDevices = [];
        this.emitChange();
    }

    ensureSyncConnected(): void {
        if (!this.running) return;
        const cfg = getSyncConfig();
        if (!cfg?.codeHash) return;
        if (this.syncConnId && this.syncOpen) return;

        this.disconnectSyncSocket();
        const deviceId = getSyncDeviceId();
        const label = this.native ? "Vencord" : "VencordWeb";
        const connId = `sync:${cfg.codeHash}:${Date.now()}`;
        this.syncConnId = connId;

        const wsBase = normalizeWorkerWsBase(this.workerUrlProvider());
        const url = `${wsBase}/ws?room=${encodeURIComponent(`sync:${cfg.codeHash}`)}&role=sync&deviceId=${encodeURIComponent(deviceId)}&deviceLabel=${encodeURIComponent(label)}`;

        void this.openSocket(connId, url, {
            onOpen: () => {
                if (this.syncConnId !== connId) return;
                this.syncOpen = true;
                this.syncPingTimer = setInterval(() => {
                    if (this.syncConnId === connId && this.syncOpen) {
                        void this.sendSocket(connId, "PING");
                    }
                }, 20_000);
                this.emitChange();
            },
            onMessage: raw => {
                if (this.syncConnId !== connId) return;
                void this.handleSyncMessage(raw);
            },
            onClose: (code, reason) => {
                if (this.syncConnId !== connId) return;
                this.syncOpen = false;
                this.clearSyncTimers();
                this.syncDevices = [];
                if (code === 4001 || reason === "SYNC_REVOKED") {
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
                        this.syncConnId = null;
                        this.ensureSyncConnected();
                    }, 5000);
                }
            }
        });
    }

    reconnectSyncNow(): void {
        this.disconnectSyncSocket();
        this.ensureSyncConnected();
    }

    publishSyncEvent(payload: SyncPayloadState): void {
        if (this.isApplyingRemoteSync) return;
        this.cancelDelayedSync();
        const cfg = getSyncConfig();
        if (!cfg?.codeHash || !this.syncConnId || !this.syncOpen) return;

        const eventId = `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        this.lastSyncEventId = eventId;
        void this.sendSocket(
            this.syncConnId,
            JSON.stringify({
                type: "SYNC_PUBLISH",
                state: { ...payload, eventId }
            })
        );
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
            if (Array.isArray(data.devices)) this.syncDevices = data.devices;
            this.emitChange();
            await this.applyRemoteSyncState(data.rev, data.state, null, true);
        } else if (data.type === "SYNC_STATE") {
            await this.applyRemoteSyncState(data.rev, data.state, data.originDeviceId || null, false);
        } else if (data.type === "SYNC_DEVICES") {
            if (Array.isArray(data.devices)) this.syncDevices = data.devices;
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
                if (state.sessionLocked && state.lockUntil > Date.now() && state.targetToken) {
                    await setExactTimedLockout({
                        lockedUntil: state.lockUntil,
                        sessionLocked: true,
                        originalToken: cfg?.originToken || getActiveToken(),
                        lockedToken: state.targetToken,
                        mode: state.swapMode || "swap"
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
                if (state.action === "force_stop" && state.lockUntil > Date.now()) {
                    await setExactTimedLockout({
                        lockedUntil: state.lockUntil,
                        sessionLocked: false,
                        originalToken: null,
                        lockedToken: null,
                        mode: state.swapMode || "swap"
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
