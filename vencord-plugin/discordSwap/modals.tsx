/*
 * Discord Swap — React Modals (Dashboard, Online Directory, Settings & Incoming Confirmation)
 */

import { ModalContent, ModalFooter, ModalHeader, type ModalProps, ModalRoot, ModalSize } from "@utils/modal";
import { React } from "@webpack/common";

import {
    getActiveIdentity,
    getIncomingPolicy,
    getLockRecord,
    getSavedSessionCount,
    hasSavedCustomSessions,
    isCooldownActive,
    isSessionLocked,
    openOrCreateDmChannel,
    setIncomingPolicy,
    showToast
} from "./storage";
import type { SwapTransportManager } from "./transport";
import {
    clampLockMinutes,
    DEFAULT_WORKER_URL,
    describeLockRule,
    formatRemainingTime,
    type IncomingSwapRequest,
    LOCK_PRESETS,
    MODE_COPY,
    type OnlineDirectoryUser,
    type PartnerTarget,
    REQUEST_TIMEOUT_MS,
    type SwapMode
} from "./types";

const BASE_CARD_STYLE: React.CSSProperties = {
    background: "#232428",
    border: "1px solid #3f4147",
    borderRadius: "10px",
    padding: "12px",
    marginBottom: "12px"
};

function makeButtonStyle(
    variant: "primary" | "secondary" | "danger" | "success",
    disabled = false
): React.CSSProperties {
    const bgMap = {
        primary: "#5865f2",
        secondary: "#3a3c41",
        danger: "#da373c",
        success: "#248046"
    };
    const colorMap = {
        primary: "#ffffff",
        secondary: "#f2f3f5",
        danger: "#ffffff",
        success: "#ffffff"
    };

    return {
        background: bgMap[variant],
        color: colorMap[variant],
        border: variant === "secondary" ? "1px solid #4e5058" : "none",
        borderRadius: "6px",
        padding: "8px 12px",
        fontSize: "13px",
        fontWeight: 600,
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.5 : 1,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: "6px"
    };
}

function makeBadgeStyle(kind: "green" | "red" | "amber" | "blurple" | "gray"): React.CSSProperties {
    const palette = {
        green: { bg: "rgba(35, 165, 90, 0.18)", fg: "#3ba55c", border: "rgba(59, 165, 92, 0.45)" },
        red: { bg: "rgba(242, 63, 67, 0.18)", fg: "#f23f43", border: "rgba(242, 63, 67, 0.45)" },
        amber: { bg: "rgba(240, 178, 50, 0.18)", fg: "#f0b232", border: "rgba(240, 178, 50, 0.45)" },
        blurple: { bg: "rgba(88, 101, 242, 0.2)", fg: "#949cf7", border: "rgba(88, 101, 242, 0.45)" },
        gray: { bg: "#1e1f22", fg: "#b5bac1", border: "#4e5058" }
    }[kind];

    return {
        display: "inline-flex",
        alignItems: "center",
        gap: "5px",
        padding: "2px 8px",
        borderRadius: "999px",
        fontSize: "11px",
        fontWeight: 700,
        background: palette.bg,
        color: palette.fg,
        border: `1px solid ${palette.border}`
    };
}

function generateRoomCode(): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 6; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
}

// ─── Incoming Request Modal ──────────────────────────────────────────────────

interface IncomingModalProps {
    modalProps: ModalProps;
    transport: SwapTransportManager;
    request: IncomingSwapRequest;
}

export function IncomingRequestModal({ modalProps, transport, request }: IncomingModalProps) {
    const [now, setNow] = React.useState(() => Date.now());
    const [busy, setBusy] = React.useState(false);
    const closedRef = React.useRef(false);

    const copy = MODE_COPY[request.mode];
    const remainingMs = Math.max(0, request.expiresAt - now);
    const pct = Math.max(0, Math.min(100, (remainingMs / REQUEST_TIMEOUT_MS) * 100));

    React.useEffect(() => {
        const checkState = () => {
            const snap = transport.getSnapshot();
            const stillExists = snap.pendingIncomingList.some(r => r.reqId === request.reqId);
            if (!stillExists && !closedRef.current) {
                closedRef.current = true;
                modalProps.onClose();
            }
        };

        const unsub = transport.subscribe(checkState);
        const timer = setInterval(() => {
            const currentNow = Date.now();
            setNow(currentNow);
            if (currentNow >= request.expiresAt && !closedRef.current) {
                closedRef.current = true;
                void transport.declineIncomingRequest(request.reqId, true);
                modalProps.onClose();
            }
        }, 250);

        return () => {
            unsub();
            clearInterval(timer);
        };
    }, [request.reqId, request.expiresAt, transport, modalProps]);

    const handleAccept = async () => {
        if (busy || closedRef.current) return;
        setBusy(true);
        closedRef.current = true;
        try {
            await transport.acceptIncomingRequest(request.reqId);
        } finally {
            modalProps.onClose();
        }
    };

    const handleDecline = async () => {
        if (busy || closedRef.current) return;
        setBusy(true);
        closedRef.current = true;
        try {
            await transport.declineIncomingRequest(request.reqId, false);
        } finally {
            modalProps.onClose();
        }
    };

    return (
        <ModalRoot {...modalProps} size={ModalSize.SMALL}>
            <ModalHeader separator={false}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
                    <span style={{ color: "#ffffff", fontSize: "18px", fontWeight: 700 }}>
                        Incoming {copy.noun}
                    </span>
                    <span style={makeBadgeStyle("blurple")}>{Math.ceil(remainingMs / 1000)}s left</span>
                </div>
            </ModalHeader>

            <ModalContent>
                <div style={{ color: "#f2f3f5", fontSize: "15px", fontWeight: 600, marginBottom: "8px" }}>
                    {copy.incomingTitle(request.fromName)}
                </div>

                <div style={{ ...BASE_CARD_STYLE, marginBottom: "12px" }}>
                    <div style={{ color: "#b5bac1", fontSize: "12px", marginBottom: "4px" }}>
                        Mode: <strong style={{ color: "#f2f3f5" }}>{copy.actionLabel}</strong>
                    </div>
                    <div style={{ color: "#b5bac1", fontSize: "12px" }}>
                        {describeLockRule(request.mode, request.lockMinutes, "receiver")}
                    </div>
                </div>

                <div
                    style={{
                        width: "100%",
                        height: "6px",
                        borderRadius: "999px",
                        background: "#1e1f22",
                        overflow: "hidden",
                        marginBottom: "8px"
                    }}
                >
                    <div
                        style={{
                            width: `${pct}%`,
                            height: "100%",
                            background: "#5865f2",
                            transition: "width 0.2s linear"
                        }}
                    />
                </div>
            </ModalContent>

            <ModalFooter>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", width: "100%" }}>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDecline()}
                        style={makeButtonStyle("danger", busy)}
                    >
                        Decline
                    </button>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleAccept()}
                        style={makeButtonStyle("success", busy)}
                    >
                        Accept {copy.noun}
                    </button>
                </div>
            </ModalFooter>
        </ModalRoot>
    );
}

// ─── Main Discord Swap Dashboard Modal ───────────────────────────────────────

interface DashboardModalProps {
    modalProps: ModalProps;
    transport: SwapTransportManager;
    detectCurrentDmTarget: () => PartnerTarget | null;
    onOpenIncomingModal: (req: IncomingSwapRequest) => void;
    currentWorkerUrl: string;
    onUpdateWorkerUrl: (nextUrl: string) => void;
}

export function SwapDashboardModal({
    modalProps,
    transport,
    detectCurrentDmTarget,
    onOpenIncomingModal,
    currentWorkerUrl,
    onUpdateWorkerUrl
}: DashboardModalProps) {
    const [, setTick] = React.useState(0);
    const [tab, setTab] = React.useState<"solo" | "online" | "group" | "settings">("solo");

    const detected = React.useMemo(() => detectCurrentDmTarget(), [detectCurrentDmTarget]);
    const [targetId, setTargetId] = React.useState<string>(detected?.userId || "");
    const [targetName, setTargetName] = React.useState<string>(detected?.name || "");
    const [partnerOnline, setPartnerOnline] = React.useState<boolean | null>(null);
    const [checkingOnline, setCheckingOnline] = React.useState(false);

    const [lockMinutes, setLockMinutes] = React.useState<number>(0);
    const [customMinutes, setCustomMinutes] = React.useState<string>("");
    const [joinCodeInput, setJoinCodeInput] = React.useState<string>("");
    const [busyAction, setBusyAction] = React.useState(false);

    const [onlineUsers, setOnlineUsers] = React.useState<OnlineDirectoryUser[]>([]);
    const [onlineLoaded, setOnlineLoaded] = React.useState(false);
    const [onlineError, setOnlineError] = React.useState<string | null>(null);
    const [onlineSearch, setOnlineSearch] = React.useState("");
    const [openingDmUserId, setOpeningDmUserId] = React.useState<string | null>(null);

    const [workerInput, setWorkerInput] = React.useState(currentWorkerUrl || DEFAULT_WORKER_URL);
    const [confirmAutoAccept, setConfirmAutoAccept] = React.useState(false);
    const [syncJoinInput, setSyncJoinInput] = React.useState("");
    const [syncBusy, setSyncBusy] = React.useState(false);

    const snap = transport.getSnapshot();
    const identity = getActiveIdentity();
    const hasCustomTokens = hasSavedCustomSessions();
    const savedCount = getSavedSessionCount();
    const lockRecord = getLockRecord();
    const policy = getIncomingPolicy();
    const now = Date.now();
    const locked = isSessionLocked(now);
    const cooldown = isCooldownActive(now);

    const refreshStatus = React.useCallback(
        async (uid: string) => {
            const clean = uid.trim();
            if (!/^\d{15,22}$/.test(clean)) {
                setPartnerOnline(null);
                return;
            }
            setCheckingOnline(true);
            try {
                const res = await transport.checkPartnerOnline(clean);
                setPartnerOnline(res.online);
            } finally {
                setCheckingOnline(false);
            }
        },
        [transport]
    );

    const refreshOnlineDirectory = React.useCallback(async () => {
        setOnlineError(null);
        const res = await transport.fetchOnlineUsers();
        if (res.ok) {
            setOnlineUsers(res.users);
            setOnlineLoaded(true);
        } else {
            setOnlineError(res.error || "Failed to fetch online users.");
        }
    }, [transport]);

    React.useEffect(() => {
        const unsub = transport.subscribe(() => setTick(t => t + 1));
        const interval = setInterval(() => setTick(t => t + 1), 500);
        void refreshOnlineDirectory();
        return () => {
            unsub();
            clearInterval(interval);
        };
    }, [transport, refreshOnlineDirectory]);

    React.useEffect(() => {
        if (detected?.userId) {
            setTargetId(detected.userId);
            setTargetName(detected.name);
            void refreshStatus(detected.userId);
        }
    }, [detected?.userId, detected?.name, refreshStatus]);

    React.useEffect(() => {
        if (snap.groupState.roomCode && tab === "solo") {
            setTab("group");
        }
    }, [snap.groupState.roomCode]);

    const effectiveLockMinutes =
        customMinutes.trim() !== "" ? clampLockMinutes(customMinutes) : clampLockMinutes(lockMinutes);

    const handleSendSolo = async (mode: SwapMode) => {
        if (busyAction) return;
        const cleanId = targetId.trim();
        if (!cleanId) {
            showToast("Open a DM or enter a Target User ID first.", "failure");
            return;
        }
        setBusyAction(true);
        try {
            await transport.sendSwapRequest({
                targetUserId: cleanId,
                targetName: targetName.trim() || detected?.name || cleanId,
                mode,
                lockMinutes: effectiveLockMinutes
            });
        } catch (err) {
            const msg = (err as Error)?.message || "Failed to send request.";
            transport.setBanner("error", msg);
            showToast(msg, "failure");
        } finally {
            setBusyAction(false);
        }
    };

    const handleOpenDmFromOnline = async (user: OnlineDirectoryUser) => {
        if (openingDmUserId) return;
        setOpeningDmUserId(user.userId);
        try {
            const res = await openOrCreateDmChannel(user.userId, user.name);
            setTargetId(res.targetUserId);
            setTargetName(res.targetName);
            setPartnerOnline(true);
            setTab("solo");
            showToast(`Opened DM with ${res.targetName}. Ready to Swap or Possess.`, "success");
        } catch (err) {
            showToast((err as Error)?.message || "Failed to open DM.", "failure");
        } finally {
            setOpeningDmUserId(null);
        }
    };

    const handleCreateRoom = async () => {
        if (busyAction) return;
        setBusyAction(true);
        try {
            const code = generateRoomCode();
            await transport.joinGroupRoom(code, true);
        } catch (err) {
            showToast((err as Error)?.message || "Failed to create room.", "failure");
        } finally {
            setBusyAction(false);
        }
    };

    const handleJoinRoom = async () => {
        if (busyAction) return;
        setBusyAction(true);
        try {
            await transport.joinGroupRoom(joinCodeInput, false);
        } catch (err) {
            showToast((err as Error)?.message || "Failed to join room.", "failure");
        } finally {
            setBusyAction(false);
        }
    };

    const handleStartGroup = async () => {
        if (busyAction) return;
        setBusyAction(true);
        try {
            await transport.startGroupSwap(effectiveLockMinutes);
        } catch (err) {
            showToast((err as Error)?.message || "Failed to start group swap.", "failure");
        } finally {
            setBusyAction(false);
        }
    };

    const handleSaveWorkerUrl = () => {
        const trimmed = workerInput.trim();
        if (!trimmed) {
            showToast("Worker URL cannot be empty.", "failure");
            return;
        }
        onUpdateWorkerUrl(trimmed);
        showToast("Worker URL updated! Reconnecting...", "success");
        setTimeout(() => void refreshOnlineDirectory(), 400);
    };

    const handleResetWorkerUrl = () => {
        setWorkerInput(DEFAULT_WORKER_URL);
        onUpdateWorkerUrl(DEFAULT_WORKER_URL);
        showToast("Worker URL reset to default.", "success");
        setTimeout(() => void refreshOnlineDirectory(), 400);
    };

    const handleCreateSyncCode = async () => {
        if (syncBusy) return;
        setSyncBusy(true);
        try {
            await transport.createSyncCode();
        } catch (err) {
            showToast((err as Error)?.message || "Failed to generate Sync Code.", "failure");
        } finally {
            setSyncBusy(false);
        }
    };

    const handleJoinSyncCode = async () => {
        if (syncBusy) return;
        const clean = syncJoinInput.trim();
        if (!clean) {
            showToast("Enter a Sync Code first.", "failure");
            return;
        }
        setSyncBusy(true);
        try {
            await transport.joinSyncCode(clean);
            setSyncJoinInput("");
        } catch (err) {
            showToast((err as Error)?.message || "Failed to link Sync Code.", "failure");
        } finally {
            setSyncBusy(false);
        }
    };

    const handleCopySyncCode = async () => {
        const code = snap.syncState.code;
        if (!code) return;
        try {
            await navigator.clipboard.writeText(code);
            showToast("Sync Code copied to clipboard.", "success");
        } catch {
            showToast(`Sync Code: ${code}`, "message");
        }
    };

    const handleDisconnectSync = async (revoke: boolean) => {
        if (syncBusy) return;
        setSyncBusy(true);
        try {
            await transport.disconnectSyncCode(revoke);
        } catch (err) {
            showToast((err as Error)?.message || "Failed to update Sync state.", "failure");
        } finally {
            setSyncBusy(false);
        }
    };

    const renderTimerSelector = () => (
        <div style={BASE_CARD_STYLE}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                <span style={{ color: "#ffffff", fontSize: "12px", fontWeight: 700, textTransform: "uppercase" }}>
                    Timed Lockout
                </span>
                <span style={{ color: "#b5bac1", fontSize: "11px" }}>
                    {effectiveLockMinutes > 0 ? `${effectiveLockMinutes}m lock` : "No Timer"}
                </span>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: "8px" }}>
                {LOCK_PRESETS.map(p => {
                    const active = customMinutes.trim() === "" && lockMinutes === p.minutes;
                    return (
                        <button
                            key={p.minutes}
                            type="button"
                            onClick={() => {
                                setCustomMinutes("");
                                setLockMinutes(p.minutes);
                            }}
                            style={{
                                padding: "5px 9px",
                                borderRadius: "6px",
                                border: active
                                    ? "1px solid #5865f2"
                                    : "1px solid #4e5058",
                                background: active ? "rgba(88, 101, 242, 0.24)" : "#1e1f22",
                                color: active ? "#ffffff" : "#f2f3f5",
                                fontSize: "12px",
                                fontWeight: 600,
                                cursor: "pointer"
                            }}
                        >
                            {p.label}
                        </button>
                    );
                })}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <input
                    type="number"
                    min={1}
                    max={1440}
                    placeholder="Custom minutes (1 - 1440)"
                    value={customMinutes}
                    onChange={e => setCustomMinutes(e.target.value)}
                    style={{
                        flex: 1,
                        padding: "6px 10px",
                        borderRadius: "6px",
                        border: "1px solid #4e5058",
                        background: "#1e1f22",
                        color: "#f2f3f5",
                        fontSize: "12px"
                    }}
                />
                {customMinutes !== "" && (
                    <button
                        type="button"
                        onClick={() => setCustomMinutes("")}
                        style={makeButtonStyle("secondary")}
                    >
                        Clear
                    </button>
                )}
            </div>
        </div>
    );

    const otherOnlineUsers = onlineUsers.filter(
        u => !identity.userId || String(u.userId) !== String(identity.userId)
    );
    const filteredOnlineUsers = onlineSearch.trim()
        ? otherOnlineUsers.filter(u => {
              const q = onlineSearch.trim().toLowerCase();
              return (
                  String(u.name || "").toLowerCase().includes(q) ||
                  String(u.userId || "").toLowerCase().includes(q)
              );
          })
        : otherOnlineUsers;

    return (
        <ModalRoot {...modalProps} size={ModalSize.MEDIUM}>
            <ModalHeader separator={true}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", gap: "8px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                        <span style={{ color: "#ffffff", fontSize: "18px", fontWeight: 700 }}>
                            Discord Swap
                        </span>
                        <span style={makeBadgeStyle(snap.usingNativeBridge ? "blurple" : "gray")}>
                            {snap.usingNativeBridge ? "Native CSP-Free" : "Web"}
                        </span>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <span style={makeBadgeStyle(snap.inboxConnected ? "green" : "red")}>
                            {snap.inboxConnected ? "Inbox Ready" : "Disconnected"}
                        </span>
                        {!snap.inboxConnected && (
                            <button
                                type="button"
                                onClick={() => transport.reconnectInboxNow()}
                                style={{ ...makeButtonStyle("secondary"), padding: "4px 8px", fontSize: "11px" }}
                            >
                                Reconnect
                            </button>
                        )}
                    </div>
                </div>
            </ModalHeader>

            <ModalContent>
                <div style={{ paddingTop: "14px", paddingBottom: "8px" }}>
                    {(policy.autoAccept || policy.autoReject) && (
                        <button
                            type="button"
                            onClick={() => setTab("settings")}
                            style={{
                                ...BASE_CARD_STYLE,
                                width: "100%",
                                textAlign: "left",
                                cursor: "pointer",
                                borderColor: policy.autoAccept ? "#f0b232" : "#f23f43",
                                color: policy.autoAccept ? "#f0b232" : "#f23f43",
                                fontSize: "12px",
                                fontWeight: 700
                            }}
                        >
                            {policy.autoAccept
                                ? "Auto-Accept is ON — Incoming Swap/Possess requests accept automatically (Click to manage)"
                                : "Auto-Reject is ON — Incoming requests decline automatically (Click to manage)"}
                        </button>
                    )}

                    {/* Current Session + Navigation / Lockout Controls */}
                    <div style={BASE_CARD_STYLE}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                            <div>
                                <div style={{ color: "#b5bac1", fontSize: "11px", textTransform: "uppercase", fontWeight: 700 }}>
                                    Active Account
                                </div>
                                <div style={{ color: "#ffffff", fontSize: "14px", fontWeight: 700 }}>
                                    {identity.name}
                                    {identity.userId && (
                                        <span style={{ color: "#b5bac1", fontWeight: 400, fontSize: "12px", marginLeft: "6px" }}>
                                            ({identity.userId})
                                        </span>
                                    )}
                                </div>
                            </div>

                            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                {hasCustomTokens && (
                                    <span style={makeBadgeStyle("amber")}>
                                        Swapped ({savedCount})
                                    </span>
                                )}
                                {locked && lockRecord && (
                                    <span style={makeBadgeStyle("red")}>
                                        Locked {formatRemainingTime(lockRecord.lockedUntil - now)}
                                    </span>
                                )}
                                {!locked && cooldown && lockRecord && (
                                    <span style={makeBadgeStyle("amber")}>
                                        Cooldown {formatRemainingTime(lockRecord.lockedUntil - now)}
                                    </span>
                                )}
                            </div>
                        </div>

                        {(hasCustomTokens || locked) && (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "10px" }}>
                                {!locked && hasCustomTokens && (
                                    <>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                void transport
                                                    .performLocalGoBackPrevious()
                                                    .then(r => !r.ok && r.error && showToast(r.error, "failure"))
                                            }
                                            style={makeButtonStyle("primary")}
                                        >
                                            Back (Previous)
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                void transport
                                                    .performLocalGoBackOriginal()
                                                    .then(r => !r.ok && r.error && showToast(r.error, "failure"))
                                            }
                                            style={makeButtonStyle("secondary")}
                                        >
                                            Back (Original)
                                        </button>
                                    </>
                                )}

                                {locked && (
                                    <button
                                        type="button"
                                        onClick={() => void transport.performLocalForceStop()}
                                        style={makeButtonStyle("danger")}
                                    >
                                        Force Stop & Return to Original
                                    </button>
                                )}
                            </div>
                        )}
                    </div>

                    {/* Pending Incoming Requests Alert */}
                    {snap.pendingIncomingList.map(req => (
                        <div
                            key={req.reqId}
                            style={{
                                ...BASE_CARD_STYLE,
                                background: "rgba(88, 101, 242, 0.16)",
                                borderColor: "#5865f2",
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: "8px"
                            }}
                        >
                            <div style={{ color: "#f2f3f5", fontSize: "13px", fontWeight: 600 }}>
                                Pending {MODE_COPY[req.mode].noun} from <strong>{req.fromName}</strong> (
                                {Math.max(0, Math.ceil((req.expiresAt - now) / 1000))}s)
                            </div>
                            <button
                                type="button"
                                onClick={() => onOpenIncomingModal(req)}
                                style={makeButtonStyle("primary")}
                            >
                                Review Request
                            </button>
                        </div>
                    ))}

                    {/* Banner */}
                    {snap.banner && (
                        <div
                            style={{
                                ...BASE_CARD_STYLE,
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: "8px",
                                borderColor:
                                    snap.banner.kind === "error"
                                        ? "#f23f43"
                                        : snap.banner.kind === "success"
                                          ? "#3ba55c"
                                          : "#4e5058"
                            }}
                        >
                            <span style={{ color: "#f2f3f5", fontSize: "12px" }}>{snap.banner.text}</span>
                            <button
                                type="button"
                                onClick={() => transport.clearBanner()}
                                style={{ ...makeButtonStyle("secondary"), padding: "3px 8px", fontSize: "11px" }}
                            >
                                Dismiss
                            </button>
                        </div>
                    )}

                    {/* Mode Tabs */}
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "6px", marginBottom: "12px" }}>
                        <button
                            type="button"
                            onClick={() => setTab("solo")}
                            style={makeButtonStyle(tab === "solo" ? "primary" : "secondary")}
                        >
                            1-on-1
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setTab("online");
                                void refreshOnlineDirectory();
                            }}
                            style={makeButtonStyle(tab === "online" ? "primary" : "secondary")}
                        >
                            {onlineLoaded ? `Online (${otherOnlineUsers.length})` : "Online"}
                        </button>
                        <button
                            type="button"
                            onClick={() => setTab("group")}
                            style={makeButtonStyle(tab === "group" ? "primary" : "secondary")}
                        >
                            {snap.groupState.roomCode ? `Group (${snap.groupState.roomCode})` : "Group"}
                        </button>
                        <button
                            type="button"
                            onClick={() => setTab("settings")}
                            style={makeButtonStyle(tab === "settings" ? "primary" : "secondary")}
                        >
                            Settings
                        </button>
                    </div>

                    {tab === "solo" && (
                        <>
                            <div style={BASE_CARD_STYLE}>
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                                    <span style={{ color: "#ffffff", fontSize: "12px", fontWeight: 700, textTransform: "uppercase" }}>
                                        Target Partner {detected ? "(Auto-detected from DM)" : "(Manual User ID)"}
                                    </span>

                                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                        {checkingOnline ? (
                                            <span style={makeBadgeStyle("gray")}>Checking...</span>
                                        ) : partnerOnline === true ? (
                                            <span style={makeBadgeStyle("green")}>Online</span>
                                        ) : partnerOnline === false ? (
                                            <span style={makeBadgeStyle("red")}>Offline</span>
                                        ) : null}

                                        <button
                                            type="button"
                                            onClick={() => void refreshStatus(targetId)}
                                            style={{ ...makeButtonStyle("secondary"), padding: "3px 8px", fontSize: "11px" }}
                                        >
                                            Check
                                        </button>
                                    </div>
                                </div>

                                <div style={{ display: "flex", gap: "8px", marginBottom: "6px" }}>
                                    <input
                                        type="text"
                                        placeholder="Target Discord User ID"
                                        value={targetId}
                                        onChange={e => {
                                            setTargetId(e.target.value);
                                            setPartnerOnline(null);
                                        }}
                                        style={{
                                            flex: 1,
                                            minWidth: 0,
                                            boxSizing: "border-box",
                                            padding: "7px 10px",
                                            borderRadius: "6px",
                                            border: "1px solid #4e5058",
                                            background: "#1e1f22",
                                            color: "#f2f3f5",
                                            fontSize: "13px"
                                        }}
                                    />
                                    <input
                                        type="text"
                                        placeholder="Display Name (optional)"
                                        value={targetName}
                                        onChange={e => setTargetName(e.target.value)}
                                        style={{
                                            width: "42%",
                                            boxSizing: "border-box",
                                            padding: "7px 10px",
                                            borderRadius: "6px",
                                            border: "1px solid #4e5058",
                                            background: "#1e1f22",
                                            color: "#f2f3f5",
                                            fontSize: "13px"
                                        }}
                                    />
                                </div>
                            </div>

                            {renderTimerSelector()}

                            {snap.outgoingRequest ? (
                                <div style={{ ...BASE_CARD_STYLE, borderColor: "#5865f2" }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                                        <span style={{ color: "#f2f3f5", fontSize: "13px", fontWeight: 600 }}>
                                            Waiting for <strong>{snap.outgoingRequest.targetName}</strong> (
                                            {MODE_COPY[snap.outgoingRequest.mode].noun})...
                                        </span>
                                        <span style={makeBadgeStyle("blurple")}>
                                            {Math.max(0, Math.ceil((snap.outgoingRequest.expiresAt - now) / 1000))}s
                                        </span>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => void transport.cancelOutgoingRequest()}
                                        style={makeButtonStyle("danger")}
                                    >
                                        Cancel Request
                                    </button>
                                </div>
                            ) : (
                                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px", marginBottom: "8px" }}>
                                    <button
                                        type="button"
                                        disabled={busyAction || locked || cooldown}
                                        onClick={() => void handleSendSolo("swap")}
                                        style={makeButtonStyle("primary", busyAction || locked || cooldown)}
                                    >
                                        Request Swap
                                    </button>
                                    <button
                                        type="button"
                                        disabled={busyAction || locked || cooldown}
                                        onClick={() => void handleSendSolo("request_possess")}
                                        style={makeButtonStyle("secondary", busyAction || locked || cooldown)}
                                    >
                                        Request Possess
                                    </button>
                                    <button
                                        type="button"
                                        disabled={busyAction || locked || cooldown}
                                        onClick={() => void handleSendSolo("invite_possess")}
                                        style={makeButtonStyle("secondary", busyAction || locked || cooldown)}
                                    >
                                        Invite Possess
                                    </button>
                                </div>
                            )}
                        </>
                    )}

                    {tab === "online" && (
                        <div style={BASE_CARD_STYLE}>
                            <div style={{ display: "flex", gap: "8px", marginBottom: "10px" }}>
                                <input
                                    type="text"
                                    placeholder="Search name or User ID..."
                                    value={onlineSearch}
                                    onChange={e => setOnlineSearch(e.target.value)}
                                    style={{
                                        flex: 1,
                                        padding: "7px 10px",
                                        borderRadius: "6px",
                                        border: "1px solid #4e5058",
                                        background: "#1e1f22",
                                        color: "#f2f3f5",
                                        fontSize: "12px"
                                    }}
                                />
                                <button
                                    type="button"
                                    onClick={() => void refreshOnlineDirectory()}
                                    style={makeButtonStyle("secondary")}
                                >
                                    Refresh
                                </button>
                            </div>

                            {onlineError ? (
                                <div style={{ color: "#f23f43", fontSize: "12px", padding: "8px 0" }}>{onlineError}</div>
                            ) : filteredOnlineUsers.length === 0 ? (
                                <div style={{ color: "#b5bac1", fontSize: "12px", textAlign: "center", padding: "16px 8px" }}>
                                    {otherOnlineUsers.length === 0
                                        ? "No other users are currently online on this Worker."
                                        : "No online users match your search."}
                                </div>
                            ) : (
                                <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxHeight: "240px", overflowY: "auto" }}>
                                    {filteredOnlineUsers.map(u => {
                                        const isOpening = openingDmUserId === u.userId;
                                        return (
                                            <div
                                                key={u.userId}
                                                style={{
                                                    display: "flex",
                                                    alignItems: "center",
                                                    justifyContent: "space-between",
                                                    gap: "8px",
                                                    background: "#1e1f22",
                                                    padding: "8px 10px",
                                                    borderRadius: "6px"
                                                }}
                                            >
                                                <div style={{ minWidth: 0, flex: 1 }}>
                                                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                                        <span
                                                            style={{
                                                                width: "8px",
                                                                height: "8px",
                                                                borderRadius: "50%",
                                                                background: "#23a55a",
                                                                flexShrink: 0
                                                            }}
                                                        />
                                                        <span
                                                            style={{
                                                                color: "#f2f3f5",
                                                                fontSize: "13px",
                                                                fontWeight: 600,
                                                                overflow: "hidden",
                                                                textOverflow: "ellipsis",
                                                                whiteSpace: "nowrap"
                                                            }}
                                                        >
                                                            {u.name || "Discord User"}
                                                        </span>
                                                    </div>
                                                    <div style={{ color: "#b5bac1", fontSize: "11px", marginTop: "2px" }}>
                                                        {u.userId}
                                                    </div>
                                                </div>

                                                <button
                                                    type="button"
                                                    disabled={Boolean(openingDmUserId)}
                                                    onClick={() => void handleOpenDmFromOnline(u)}
                                                    style={{
                                                        ...makeButtonStyle("primary", Boolean(openingDmUserId)),
                                                        padding: "6px 10px",
                                                        fontSize: "12px"
                                                    }}
                                                >
                                                    {isOpening ? "Opening..." : "Open DM"}
                                                </button>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    )}

                    {tab === "group" &&
                        (snap.groupState.roomCode ? (
                            <>
                                <div style={BASE_CARD_STYLE}>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
                                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                            <span style={{ color: "#ffffff", fontSize: "15px", fontWeight: 700 }}>
                                                Room: {snap.groupState.roomCode}
                                            </span>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    void navigator.clipboard?.writeText(snap.groupState.roomCode || "");
                                                    showToast("Room code copied!", "success");
                                                }}
                                                style={{ ...makeButtonStyle("secondary"), padding: "3px 8px", fontSize: "11px" }}
                                            >
                                                Copy Code
                                            </button>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => transport.leaveGroupRoom(true)}
                                            style={{ ...makeButtonStyle("danger"), padding: "5px 10px", fontSize: "12px" }}
                                        >
                                            Leave Room
                                        </button>
                                    </div>

                                    <div style={{ color: "#b5bac1", fontSize: "12px", marginBottom: "8px" }}>
                                        Members ({snap.groupState.members.length}) — Need at least 2 to shuffle
                                    </div>

                                    <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                                        {snap.groupState.members.map(m => (
                                            <div
                                                key={m.userId}
                                                style={{
                                                    display: "flex",
                                                    justifyContent: "space-between",
                                                    alignItems: "center",
                                                    background: "#1e1f22",
                                                    padding: "7px 10px",
                                                    borderRadius: "6px"
                                                }}
                                            >
                                                <span style={{ color: "#f2f3f5", fontSize: "13px", fontWeight: 600 }}>
                                                    {m.name}
                                                </span>
                                                <div style={{ display: "flex", gap: "4px" }}>
                                                    {m.isHost && <span style={makeBadgeStyle("blurple")}>HOST</span>}
                                                    {m.userId === identity.userId && <span style={makeBadgeStyle("green")}>YOU</span>}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>

                                {snap.groupState.isHost ? (
                                    <>
                                        {renderTimerSelector()}
                                        <button
                                            type="button"
                                            disabled={busyAction || snap.groupState.members.length < 2}
                                            onClick={() => void handleStartGroup()}
                                            style={{
                                                ...makeButtonStyle("success", busyAction || snap.groupState.members.length < 2),
                                                width: "100%",
                                                marginBottom: "8px"
                                            }}
                                        >
                                            Start Random Swap ({snap.groupState.members.length} members)
                                        </button>
                                    </>
                                ) : (
                                    <div style={{ ...BASE_CARD_STYLE, color: "#b5bac1", fontSize: "13px", textAlign: "center" }}>
                                        Waiting for the room host to start the random swap...
                                    </div>
                                )}
                            </>
                        ) : (
                            <div style={BASE_CARD_STYLE}>
                                <div style={{ color: "#ffffff", fontSize: "13px", fontWeight: 700, marginBottom: "10px" }}>
                                    Create or Join a Random Group Swap Room
                                </div>

                                <button
                                    type="button"
                                    disabled={busyAction || locked || cooldown}
                                    onClick={() => void handleCreateRoom()}
                                    style={{
                                        ...makeButtonStyle("primary", busyAction || locked || cooldown),
                                        width: "100%",
                                        marginBottom: "12px"
                                    }}
                                >
                                    Create New Room (Host)
                                </button>

                                <div style={{ display: "flex", gap: "8px" }}>
                                    <input
                                        type="text"
                                        maxLength={10}
                                        placeholder="Enter Room Code (e.g. K7M9XP)"
                                        value={joinCodeInput}
                                        onChange={e => setJoinCodeInput(e.target.value.toUpperCase())}
                                        style={{
                                            flex: 1,
                                            padding: "7px 10px",
                                            borderRadius: "6px",
                                            border: "1px solid #4e5058",
                                            background: "#1e1f22",
                                            color: "#f2f3f5",
                                            fontSize: "13px",
                                            textTransform: "uppercase"
                                        }}
                                    />
                                    <button
                                        type="button"
                                        disabled={busyAction || locked || cooldown || joinCodeInput.trim().length < 3}
                                        onClick={() => void handleJoinRoom()}
                                        style={makeButtonStyle(
                                            "secondary",
                                            busyAction || locked || cooldown || joinCodeInput.trim().length < 3
                                        )}
                                    >
                                        Join Room
                                    </button>
                                </div>
                            </div>
                        ))}

                    {tab === "settings" && (
                        <>
                            <div style={BASE_CARD_STYLE}>
                                <div style={{ color: "#ffffff", fontSize: "12px", fontWeight: 700, textTransform: "uppercase", marginBottom: "8px" }}>
                                    Worker URL (wss:// or https://)
                                </div>
                                <input
                                    type="text"
                                    value={workerInput}
                                    onChange={e => setWorkerInput(e.target.value)}
                                    placeholder={DEFAULT_WORKER_URL}
                                    style={{
                                        width: "100%",
                                        display: "block",
                                        boxSizing: "border-box",
                                        padding: "8px 10px",
                                        borderRadius: "6px",
                                        border: "1px solid #4e5058",
                                        background: "#1e1f22",
                                        color: "#f2f3f5",
                                        fontSize: "12px",
                                        marginBottom: "8px"
                                    }}
                                />
                                <div style={{ display: "flex", gap: "8px" }}>
                                    <button type="button" onClick={handleSaveWorkerUrl} style={makeButtonStyle("primary")}>
                                        Save URL
                                    </button>
                                    <button type="button" onClick={handleResetWorkerUrl} style={makeButtonStyle("secondary")}>
                                        Reset Default
                                    </button>
                                </div>
                            </div>

                            <div style={BASE_CARD_STYLE}>
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                                    <span style={{ color: "#ffffff", fontSize: "12px", fontWeight: 700, textTransform: "uppercase" }}>
                                        Multi-Device Sync
                                    </span>
                                    <span
                                        style={{
                                            fontSize: "11px",
                                            fontWeight: 700,
                                            padding: "2px 8px",
                                            borderRadius: "999px",
                                            background: snap.syncState.paired
                                                ? snap.syncState.connected
                                                    ? "rgba(35, 165, 90, 0.18)"
                                                    : "rgba(240, 178, 50, 0.18)"
                                                : "#4e5058",
                                            color: snap.syncState.paired
                                                ? snap.syncState.connected
                                                    ? "#23a55a"
                                                    : "#f0b232"
                                                : "#f2f3f5"
                                        }}
                                    >
                                        {snap.syncState.paired
                                            ? snap.syncState.connected
                                                ? `Synced (${snap.syncState.deviceCount})`
                                                : "Reconnecting..."
                                            : "Not Linked"}
                                    </span>
                                </div>

                                <div style={{ color: "#b5bac1", fontSize: "12px", marginBottom: "10px", lineHeight: 1.45 }}>
                                    Link your Browser, Vencord Desktop, or Mobile clients with a unique Sync Code. Each device preserves its own original login token while mirroring active swaps and returns.
                                </div>

                                {!snap.syncState.paired ? (
                                    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                                        <button
                                            type="button"
                                            disabled={syncBusy}
                                            onClick={() => void handleCreateSyncCode()}
                                            style={makeButtonStyle("primary", syncBusy)}
                                        >
                                            {syncBusy ? "Working..." : "Generate Sync Code"}
                                        </button>
                                        <div style={{ display: "flex", gap: "8px" }}>
                                            <input
                                                type="text"
                                                value={syncJoinInput}
                                                onChange={e => setSyncJoinInput(e.target.value)}
                                                placeholder="Enter Sync Code (e.g. K7M9-X4P2-Q8WN)"
                                                style={{
                                                    flex: 1,
                                                    minWidth: 0,
                                                    boxSizing: "border-box",
                                                    background: "#1e1f22",
                                                    color: "#f2f3f5",
                                                    border: "1px solid #3a3c41",
                                                    borderRadius: "6px",
                                                    padding: "8px 10px",
                                                    fontSize: "13px",
                                                    fontFamily: "monospace",
                                                    textTransform: "uppercase"
                                                }}
                                            />
                                            <button
                                                type="button"
                                                disabled={syncBusy || !syncJoinInput.trim()}
                                                onClick={() => void handleJoinSyncCode()}
                                                style={makeButtonStyle("secondary", syncBusy || !syncJoinInput.trim())}
                                            >
                                                Join
                                            </button>
                                        </div>
                                    </div>
                                ) : (
                                    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                            <div
                                                style={{
                                                    flex: 1,
                                                    background: "#1e1f22",
                                                    color: "#ffffff",
                                                    border: "1px solid #3a3c41",
                                                    borderRadius: "6px",
                                                    padding: "8px 10px",
                                                    fontSize: "14px",
                                                    fontWeight: 700,
                                                    fontFamily: "monospace",
                                                    letterSpacing: "1px"
                                                }}
                                            >
                                                {snap.syncState.code}
                                            </div>
                                            <button type="button" onClick={() => void handleCopySyncCode()} style={makeButtonStyle("secondary")}>
                                                Copy
                                            </button>
                                        </div>

                                        {snap.syncState.devices.length > 0 && (
                                            <div style={{ color: "#b5bac1", fontSize: "11px" }}>
                                                Connected devices: {snap.syncState.devices.map(d => d.label).join(", ")}
                                            </div>
                                        )}
                                        <div style={{ color: "#f0b232", fontSize: "11px" }}>
                                            Tip: Avoid active simultaneous swaps across Desktop Browser &amp; Mobile, as Discord may force-logout cross-platform tokens.
                                        </div>

                                        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                                            <button
                                                type="button"
                                                disabled={syncBusy}
                                                onClick={() => void handleDisconnectSync(false)}
                                                style={makeButtonStyle("secondary", syncBusy)}
                                            >
                                                Disconnect
                                            </button>
                                            <button
                                                type="button"
                                                disabled={syncBusy}
                                                onClick={() => void handleDisconnectSync(true)}
                                                style={makeButtonStyle("danger", syncBusy)}
                                            >
                                                Revoke Code
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>

                            <div style={BASE_CARD_STYLE}>
                                <div style={{ color: "#ffffff", fontSize: "12px", fontWeight: 700, textTransform: "uppercase", marginBottom: "10px" }}>
                                    Incoming Requests
                                </div>

                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", marginBottom: "10px" }}>
                                    <div>
                                        <div style={{ color: "#f2f3f5", fontSize: "13px", fontWeight: 600 }}>
                                            Auto-Accept Requests
                                        </div>
                                        <div style={{ color: "#b5bac1", fontSize: "11px" }}>
                                            Automatically accept Swap/Possess requests without confirmation.
                                        </div>
                                    </div>
                                    <input
                                        type="checkbox"
                                        checked={policy.autoAccept}
                                        onChange={e => {
                                            if (e.target.checked) {
                                                setConfirmAutoAccept(true);
                                            } else {
                                                void setIncomingPolicy({ autoAccept: false }).then(() => {
                                                    transport.emitChange();
                                                    showToast("Auto-Accept disabled.", "message");
                                                });
                                            }
                                        }}
                                        style={{ width: "18px", height: "18px", cursor: "pointer" }}
                                    />
                                </div>

                                {confirmAutoAccept && (
                                    <div
                                        style={{
                                            ...BASE_CARD_STYLE,
                                            background: "rgba(218, 55, 60, 0.14)",
                                            borderColor: "#da373c",
                                            marginBottom: "10px"
                                        }}
                                    >
                                        <div style={{ color: "#ffffff", fontSize: "13px", fontWeight: 700, marginBottom: "4px" }}>
                                            Confirm Enable Auto-Accept?
                                        </div>
                                        <div style={{ color: "#f2f3f5", fontSize: "12px", marginBottom: "10px", lineHeight: 1.4 }}>
                                            Anyone who sends a Swap or Possess request while Discord is open will be accepted automatically without prompting. Only enable this with people you trust.
                                        </div>
                                        <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                                            <button
                                                type="button"
                                                onClick={() => setConfirmAutoAccept(false)}
                                                style={makeButtonStyle("secondary")}
                                            >
                                                Cancel
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setConfirmAutoAccept(false);
                                                    void setIncomingPolicy({ autoAccept: true, autoReject: false }).then(() => {
                                                        transport.emitChange();
                                                        showToast("Auto-Accept enabled.", "message");
                                                    });
                                                }}
                                                style={makeButtonStyle("danger")}
                                            >
                                                Enable Auto-Accept
                                            </button>
                                        </div>
                                    </div>
                                )}

                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
                                    <div>
                                        <div style={{ color: "#f2f3f5", fontSize: "13px", fontWeight: 600 }}>
                                            Auto-Reject Requests
                                        </div>
                                        <div style={{ color: "#b5bac1", fontSize: "11px" }}>
                                            Automatically decline all incoming requests immediately.
                                        </div>
                                    </div>
                                    <input
                                        type="checkbox"
                                        checked={policy.autoReject}
                                        onChange={e => {
                                            setConfirmAutoAccept(false);
                                            const nextReject = e.target.checked;
                                            void setIncomingPolicy({
                                                autoReject: nextReject,
                                                autoAccept: nextReject ? false : policy.autoAccept
                                            }).then(() => {
                                                transport.emitChange();
                                                showToast(
                                                    nextReject ? "Auto-Reject enabled." : "Auto-Reject disabled.",
                                                    "message"
                                                );
                                            });
                                        }}
                                        style={{ width: "18px", height: "18px", cursor: "pointer" }}
                                    />
                                </div>
                            </div>
                        </>
                    )}
                </div>
            </ModalContent>
        </ModalRoot>
    );
}
