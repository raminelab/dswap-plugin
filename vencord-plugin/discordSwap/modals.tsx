/*
 * Discord Swap — React Modals (Unified Extension-Parity GUI)
 */

import { ModalContent, type ModalProps, ModalRoot, ModalSize } from "@utils/modal";
import { React } from "@webpack/common";

import {
    getActiveIdentity,
    blockRequestUser,
    getBlockedRequestUsers,
    getIncomingPolicy,
    getLockRecord,
    hasSavedCustomSessions,
    isCooldownActive,
    isSessionLocked,
    openOrCreateDmChannel,
    setIncomingPolicy,
    unblockRequestUser
} from "./storage";
import type { SwapTransportManager } from "./transport";
import {
    clampLockMinutes,
    DEFAULT_WORKER_URL,
    formatLockDuration,
    type IncomingSwapRequest,
    MODE_COPY,
    type OnlineDirectoryUser,
    type PartnerTarget,
    type SwapMode
} from "./types";

const LOCK_SELECT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
    { value: "0", label: "Off (No limit)" },
    { value: "5", label: "5 minutes" },
    { value: "15", label: "15 minutes" },
    { value: "30", label: "30 minutes" },
    { value: "60", label: "1 hour" },
    { value: "180", label: "3 hours" },
    { value: "360", label: "6 hours" },
    { value: "720", label: "12 hours" },
    { value: "1440", label: "24 hours (Max)" },
    { value: "custom", label: "Custom (1-1440 min)" }
];

const MODE_PROMPTS: Record<
    SwapMode,
    {
        title: string;
        desc: (name: string, id: string, timerText: string) => string;
        sent: (name: string) => string;
    }
> = {
    swap: {
        title: "Confirm Swap Request",
        desc: (name, id, timerText) =>
            `Send swap request to ${name} (${id})? Both sessions will be exchanged.${timerText}`,
        sent: name => `Swap request sent to ${name}. Waiting for partner response (30s timeout)...`
    },
    request_possess: {
        title: "Confirm Request Possess",
        desc: (name, id, timerText) => `Request to use ${name}'s (${id}) Discord session?${timerText}`,
        sent: name => `Possess request sent to ${name}. Waiting for partner response (30s timeout)...`
    },
    invite_possess: {
        title: "Confirm Invite Possess",
        desc: (name, id, timerText) => `Invite ${name} (${id}) to use your Discord session?${timerText}`,
        sent: name => `Possess invite sent to ${name}. Waiting for partner response (30s timeout)...`
    }
};

function formatDurationPadded(ms: number): string {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    return [hrs, mins, secs].map(n => String(n).padStart(2, "0")).join(":");
}

function formatMinutesLabel(minutes: number): string {
    if (!minutes) return "";
    if (minutes >= 60 && minutes % 60 === 0) {
        const hrs = minutes / 60;
        return ` (Timed Lockout: ${hrs} ${hrs === 1 ? "hour" : "hours"})`;
    }
    return ` (Timed Lockout: ${minutes} ${minutes === 1 ? "minute" : "minutes"})`;
}

function normalizeAndValidateWorkerUrl(rawUrl: string): string {
    let trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
    if (!trimmed) throw new Error("Worker URL cannot be empty.");
    if (/^https:\/\//i.test(trimmed)) trimmed = "wss://" + trimmed.slice("https://".length);
    else if (/^http:\/\//i.test(trimmed)) trimmed = "ws://" + trimmed.slice("http://".length);
    else if (!/^[a-z]+:\/\//i.test(trimmed)) trimmed = "wss://" + trimmed;
    trimmed = trimmed.replace(/\/+$/, "");

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error("Invalid Worker URL format.");
    }
    if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
        throw new Error("Worker URL must use wss://, ws://, https://, or http://.");
    }
    if (!parsed.hostname) {
        throw new Error("Worker URL must include a valid hostname.");
    }
    return trimmed;
}

function generateRoomCode(): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 6; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
}

type BtnVariant = "primary" | "secondary" | "possessReq" | "possessInv" | "danger";

function btnStyle(variant: BtnVariant, options: { compact?: boolean; disabled?: boolean; flex?: number } = {}): React.CSSProperties {
    const bg: Record<BtnVariant, string> = {
        primary: "#5865f2",
        secondary: "#3a3c41",
        possessReq: "#248046",
        possessInv: "#7c3aed",
        danger: "#da373c"
    };
    const fg: Record<BtnVariant, string> = {
        primary: "#ffffff",
        secondary: "#dbdee1",
        possessReq: "#ffffff",
        possessInv: "#ffffff",
        danger: "#ffffff"
    };

    return {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: options.compact ? "auto" : "100%",
        flex: options.flex,
        padding: options.compact ? "6px 10px" : variant === "danger" ? "8px" : "10px",
        border: "none",
        borderRadius: "6px",
        fontSize: options.compact ? "11px" : variant === "danger" ? "12px" : "13px",
        fontWeight: 600,
        cursor: options.disabled ? "not-allowed" : "pointer",
        opacity: options.disabled ? 0.5 : 1,
        background: bg[variant],
        color: fg[variant],
        transition: "opacity 0.15s",
        boxSizing: "border-box"
    };
}

function badgeStyle(connected: boolean): React.CSSProperties {
    return {
        fontSize: "10px",
        padding: "2px 7px",
        borderRadius: "4px",
        background: connected ? "#248046" : "#3a3c41",
        color: connected ? "#ffffff" : "#b5bac1",
        fontWeight: 600,
        whiteSpace: "nowrap"
    };
}

const INPUT_STYLE: React.CSSProperties = {
    background: "#1e1f22",
    color: "#dbdee1",
    border: "1px solid #3f4147",
    borderRadius: "4px",
    padding: "7px 8px",
    fontSize: "11px",
    boxSizing: "border-box"
};

function renderPillSwitch(
    checked: boolean,
    onToggle: (next: boolean) => void,
    options: { warn?: boolean; disabled?: boolean } = {}
) {
    const trackBg = checked ? (options.warn ? "#da373c" : "#248046") : "#4e5058";
    return (
        <button
            type="button"
            role="switch"
            aria-checked={checked}
            disabled={options.disabled}
            onClick={() => !options.disabled && onToggle(!checked)}
            style={{
                position: "relative",
                width: "36px",
                height: "20px",
                borderRadius: "999px",
                border: "none",
                background: trackBg,
                cursor: options.disabled ? "not-allowed" : "pointer",
                opacity: options.disabled ? 0.5 : 1,
                flexShrink: 0,
                padding: 0,
                transition: "background 0.15s"
            }}
        >
            <span
                style={{
                    position: "absolute",
                    width: "14px",
                    height: "14px",
                    left: "3px",
                    top: "3px",
                    borderRadius: "50%",
                    background: "#ffffff",
                    transform: checked ? "translateX(16px)" : "translateX(0px)",
                    transition: "transform 0.15s"
                }}
            />
        </button>
    );
}

// ─── Incoming Request Modal ──────────────────────────────────────────────────

interface IncomingModalProps {
    modalProps: ModalProps;
    transport: SwapTransportManager;
    request: IncomingSwapRequest;
}

const INCOMING_MODAL_COPY: Record<
    SwapMode,
    {
        title: (name: string) => string;
        body: string;
        role: "sender" | "receiver";
    }
> = {
    swap: {
        title: name => `${name} wants to swap`,
        body: "Click Accept to accept and swap your Discord session with this user.",
        role: "receiver"
    },
    request_possess: {
        title: name => `${name} wants to possess your session`,
        body: "Click Accept to let this user use your Discord session. Your own session will remain unchanged.",
        role: "receiver"
    },
    invite_possess: {
        title: name => `${name} invites you to possess their session`,
        body: "Click Accept to enter this user's Discord session. Your current session will switch to theirs.",
        role: "receiver"
    }
};

export function IncomingRequestModal({ modalProps, transport, request }: IncomingModalProps) {
    const [now, setNow] = React.useState(() => Date.now());
    const [busy, setBusy] = React.useState(false);
    const closedRef = React.useRef(false);

    const copy = INCOMING_MODAL_COPY[request.mode] || INCOMING_MODAL_COPY.swap;
    const remainingSec = Math.max(0, Math.ceil((request.expiresAt - now) / 1000));
    const lockMins = clampLockMinutes(request.lockMinutes);
    const lockAppliesToReceiver = request.mode === "swap" || request.mode === "invite_possess";

    React.useEffect(() => {
        const checkState = () => {
            const snap = transport.getSnapshot();
            if (!snap.pendingIncomingList.some(r => r.reqId === request.reqId) && !closedRef.current) {
                closedRef.current = true;
                modalProps.onClose();
            }
        };

        const unsub = transport.subscribe(checkState);
        const timer = setInterval(() => {
            const cur = Date.now();
            setNow(cur);
            if (cur >= request.expiresAt && !closedRef.current) {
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
            <ModalContent style={{ padding: 0, background: "#2b2d31", borderRadius: "10px", border: "1px solid #3f4147" }}>
                <div style={{ padding: "18px 20px", color: "#dbdee1", fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" }}>
                    <div style={{ fontSize: "16px", fontWeight: 700, color: "#ffffff", marginBottom: "8px" }}>
                        {copy.title(request.fromName)}
                    </div>
                    <div style={{ fontSize: "13px", color: "#b5bac1", lineHeight: 1.45, marginBottom: "10px" }}>
                        {copy.body}
                    </div>
                    {lockMins > 0 && (
                        <div
                            style={{
                                fontSize: "12px",
                                color: "#f0b232",
                                background: "rgba(240, 178, 50, 0.12)",
                                border: "1px solid rgba(240, 178, 50, 0.35)",
                                borderRadius: "6px",
                                padding: "8px 10px",
                                marginBottom: "10px",
                                lineHeight: 1.4
                            }}
                        >
                            {lockAppliesToReceiver
                                ? `Timed Lockout (${formatLockDuration(lockMins)}): you will be locked from outgoing requests and Discord Switch Accounts until the timer ends or you Force Stop.`
                                : `Requester Timed Lockout (${formatLockDuration(lockMins)}): only the requester is locked.`}
                        </div>
                    )}
                    <div style={{ fontSize: "12px", color: "#949ba4", marginBottom: "14px" }}>
                        Expires in {remainingSec}s
                    </div>
                    <div style={{ display: "flex", gap: "8px" }}>
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDecline()}
                            style={btnStyle("secondary", { disabled: busy, flex: 1 })}
                        >
                            Decline
                        </button>
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleAccept()}
                            style={btnStyle("possessReq", { disabled: busy, flex: 1 })}
                        >
                            Accept
                        </button>
                    </div>
                </div>
            </ModalContent>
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

type ConfirmKind = "request" | "force_stop" | "group_start" | "enable_auto_accept_swap" | "enable_auto_accept_possess" | "possess_panic";

export function SwapDashboardModal({
    modalProps,
    transport,
    detectCurrentDmTarget,
    onOpenIncomingModal,
    currentWorkerUrl,
    onUpdateWorkerUrl
}: DashboardModalProps) {
    const [, setTick] = React.useState(0);
    const [activeTab, setActiveTab] = React.useState<"one" | "online" | "group">("one");

    const detected = React.useMemo(() => detectCurrentDmTarget(), [detectCurrentDmTarget]);
    const [targetId, setTargetId] = React.useState<string>(detected?.userId || "");
    const [targetName, setTargetName] = React.useState<string>(detected?.name || "User");
    const [isTargetOnline, setIsTargetOnline] = React.useState<boolean | null>(null);

    const [lockSelectVal, setLockSelectVal] = React.useState<string>("0");
    const [customMinutes, setCustomMinutes] = React.useState<string>("10");
    const [groupCodeInput, setGroupCodeInput] = React.useState<string>("");
    const [busyAction, setBusyAction] = React.useState(false);

    const [onlineUsers, setOnlineUsers] = React.useState<OnlineDirectoryUser[]>([]);
    const [onlineLoaded, setOnlineLoaded] = React.useState(false);
    const [onlineError, setOnlineError] = React.useState<string | null>(null);
    const [onlineFilter, setOnlineFilter] = React.useState("");
    const [openingDmUserId, setOpeningDmUserId] = React.useState<string | null>(null);
    const [refreshingOnline, setRefreshingOnline] = React.useState(false);

    const [settingsOpen, setSettingsOpen] = React.useState(false);
    const [workerInput, setWorkerInput] = React.useState(currentWorkerUrl || DEFAULT_WORKER_URL);
    const [settingsError, setSettingsError] = React.useState<string>("");
    const [settingsBusy, setSettingsBusy] = React.useState(false);
    const [syncJoinInput, setSyncJoinInput] = React.useState("");
    const [syncBusy, setSyncBusy] = React.useState(false);

    const [confirmOpen, setConfirmOpen] = React.useState(false);
    const [confirmKind, setConfirmKind] = React.useState<ConfirmKind>("request");
    const [pendingActionMode, setPendingActionMode] = React.useState<SwapMode>("swap");

    const [statusState, setStatusState] = React.useState<{
        text: string;
        variant: "info" | "success" | "error";
    } | null>(null);

    const snap = transport.getSnapshot();
    const identity = getActiveIdentity();
    const myUserId = identity.userId;
    const myName = identity.name;
    const hasCustomTokens = hasSavedCustomSessions();
    const lockRecord = getLockRecord();
    const policy = getIncomingPolicy();
    const blockedRequestUsers = getBlockedRequestUsers();
    const targetIsBlocked = blockedRequestUsers.some(user => user.userId === targetId);
    const now = Date.now();
    const locked = isSessionLocked(now);
    const cooldown = isCooldownActive(now);
    const lockActive = locked || cooldown;

    const showLocalStatus = React.useCallback((text: string, variant: "info" | "success" | "error" = "info") => {
        setStatusState({ text, variant });
    }, []);

    const checkTargetStatus = React.useCallback(
        async (uid: string) => {
            const clean = uid.trim();
            if (!/^\d{15,22}$/.test(clean)) {
                setIsTargetOnline(null);
                return;
            }
            const res = await transport.checkPartnerOnline(clean);
            setIsTargetOnline(res.online);
        },
        [transport]
    );

    const loadOnlineUsers = React.useCallback(
        async (silent = false) => {
            setRefreshingOnline(true);
            if (!silent) setOnlineError(null);
            try {
                const res = await transport.fetchOnlineUsers();
                if (!res.ok) throw new Error(res.error || "Failed to load online users.");
                setOnlineUsers(res.users);
                setOnlineLoaded(true);
                setOnlineError(null);
            } catch (err) {
                if (!silent) {
                    setOnlineError((err as Error)?.message || "Failed to load online users.");
                }
            } finally {
                setRefreshingOnline(false);
            }
        },
        [transport]
    );

    React.useEffect(() => {
        const unsub = transport.subscribe(() => setTick(t => t + 1));
        const interval = setInterval(() => setTick(t => t + 1), 500);
        void loadOnlineUsers(true);
        return () => {
            unsub();
            clearInterval(interval);
        };
    }, [transport, loadOnlineUsers]);

    React.useEffect(() => {
        if (detected?.userId) {
            setTargetId(detected.userId);
            setTargetName(detected.name || "User");
            void checkTargetStatus(detected.userId);
        }
    }, [detected?.userId, detected?.name, checkTargetStatus]);

    React.useEffect(() => {
        if (snap.groupState.roomCode) {
            setActiveTab("group");
        }
    }, [snap.groupState.roomCode]);

    React.useEffect(() => {
        if (snap.banner) {
            setStatusState({
                text: snap.banner.text,
                variant:
                    snap.banner.kind === "error"
                        ? "error"
                        : snap.banner.kind === "success"
                          ? "success"
                          : "info"
            });
        }
    }, [snap.banner?.timestamp, snap.banner?.text, snap.banner?.kind]);

    React.useEffect(() => {
        if (activeTab === "one" && isTargetOnline === false && targetId && !lockActive && !statusState) {
            showLocalStatus(
                `${targetName} is currently offline (extension/plugin not active or disconnected). Requests cannot be sent.`,
                "error"
            );
        }
    }, [activeTab, isTargetOnline, targetId, targetName, lockActive, statusState, showLocalStatus]);

    const getSelectedLockMinutes = () => {
        if (lockSelectVal === "custom") {
            const parsed = Number.parseInt(customMinutes, 10);
            if (!Number.isFinite(parsed) || parsed < 1) return 1;
            return Math.min(1440, parsed);
        }
        return clampLockMinutes(lockSelectVal);
    };

    const showTimerSection =
        !lockActive &&
        (activeTab === "one" || (activeTab === "group" && Boolean(snap.groupState.connected && snap.groupState.isHost)));

    const otherOnlineUsers = onlineUsers.filter(u => !myUserId || String(u.userId) !== String(myUserId));
    const filteredOnlineUsers = onlineFilter.trim()
        ? otherOnlineUsers.filter(u => {
              const q = onlineFilter.trim().toLowerCase();
              return (
                  String(u.name || "").toLowerCase().includes(q) ||
                  String(u.userId || "").toLowerCase().includes(q)
              );
          })
        : otherOnlineUsers;

    const handleSelectTab = (next: "one" | "online" | "group") => {
        setActiveTab(next);
        if (next === "group" && statusState?.text.includes("currently offline")) {
            setStatusState(null);
        }
        if (next === "online") {
            void loadOnlineUsers(false);
        }
    };

    const handleOpenDmWithUser = async (user: OnlineDirectoryUser) => {
        if (openingDmUserId) return;
        setOpeningDmUserId(user.userId);
        try {
            const res = await openOrCreateDmChannel(user.userId, user.name);
            setTargetId(res.targetUserId);
            setTargetName(res.targetName || user.name || "User");
            setIsTargetOnline(true);
            setActiveTab("one");
            showLocalStatus(`Opened DM with ${res.targetName}. Ready to Swap or Possess.`, "success");
        } catch (err) {
            showLocalStatus(`Error: ${(err as Error)?.message || "Failed to open DM."}`, "error");
        } finally {
            setOpeningDmUserId(null);
        }
    };

    const handleGoBack = async (target: "previous" | "original") => {
        const res =
            target === "previous"
                ? await transport.performLocalGoBackPrevious()
                : await transport.performLocalGoBackOriginal();
        if (!res.ok) {
            showLocalStatus(`Error: ${res.error || "Failed to return to session."}`, "error");
            return;
        }
        showLocalStatus(
            target === "original" ? "Restoring your original session..." : "Restoring your previous session...",
            "info"
        );
    };

    const handleCreateRoom = async () => {
        if (busyAction || lockActive || !myUserId) return;
        setBusyAction(true);
        try {
            const code = generateRoomCode();
            await transport.joinGroupRoom(code, true);
            showLocalStatus(`Created group room ${code}. Share the code with partners!`, "success");
        } catch (err) {
            showLocalStatus(`Error: ${(err as Error)?.message || "Failed to create group room."}`, "error");
        } finally {
            setBusyAction(false);
        }
    };

    const handleJoinRoom = async () => {
        const code = groupCodeInput.trim();
        if (!code) {
            showLocalStatus("Enter a room code to join.", "error");
            return;
        }
        if (busyAction || lockActive || !myUserId) return;
        setBusyAction(true);
        try {
            await transport.joinGroupRoom(code, false);
            setGroupCodeInput("");
            showLocalStatus(`Joined group room ${code.toUpperCase()}.`, "success");
        } catch (err) {
            showLocalStatus(`Error: ${(err as Error)?.message || "Failed to join group room."}`, "error");
        } finally {
            setBusyAction(false);
        }
    };

    const handleOpenConfirm = (kind: ConfirmKind, mode: SwapMode = "swap") => {
        if (kind === "request") {
            if (lockActive || !targetId || !snap.inboxConnected || Boolean(snap.outgoingRequest) || isTargetOnline === false) {
                return;
            }
            setPendingActionMode(mode);
        } else if (kind === "force_stop") {
            if (!locked) return;
        } else if (kind === "group_start") {
            if (lockActive || !snap.groupState.connected || !snap.groupState.isHost || snap.groupState.members.length < 2) {
                return;
            }
        } else if (kind === "possess_panic") {
            if (!snap.possessState.isOwner || !snap.possessState.connected || snap.possessState.count < 1) return;
        }
        setConfirmKind(kind);
        setConfirmOpen(true);
    };

    const handleConfirmAction = async () => {
        setConfirmOpen(false);
        if (confirmKind === "force_stop") {
            try {
                await transport.performLocalForceStop();
                showLocalStatus(
                    "Force stopped. Returned to your normal session; remaining cooldown still prevents outgoing requests.",
                    "info"
                );
            } catch (err) {
                showLocalStatus(`Error: ${(err as Error)?.message || "Failed to force stop lockout."}`, "error");
            }
            return;
        }

        if (confirmKind === "possess_panic") {
            try {
                await transport.panicPossessors();
                showLocalStatus("Panic signal sent. Possess users are returning to their original sessions.", "info");
            } catch (err) {
                showLocalStatus(`Error: ${(err as Error)?.message || "Failed to return possess users."}`, "error");
            }
            return;
        }

        if (confirmKind === "enable_auto_accept_swap") {
            await applyAutoPolicy({ autoAcceptSwap: true, autoReject: false });
            return;
        }

        if (confirmKind === "enable_auto_accept_possess") {
            await applyAutoPolicy({ autoAcceptPossess: true, autoReject: false });
            return;
        }

        if (confirmKind === "group_start") {
            setBusyAction(true);
            try {
                await transport.startGroupSwap(getSelectedLockMinutes());
                showLocalStatus("Waiting for the room to collect everyone's sessions...", "info");
            } catch (err) {
                showLocalStatus(`Error: ${(err as Error)?.message || "Failed to start group swap."}`, "error");
            } finally {
                setBusyAction(false);
            }
            return;
        }

        // 1-on-1 request
        setBusyAction(true);
        try {
            await transport.sendSwapRequest({
                targetUserId: targetId,
                targetName: targetName || targetId,
                mode: pendingActionMode,
                lockMinutes: getSelectedLockMinutes()
            });
            showLocalStatus(MODE_PROMPTS[pendingActionMode].sent(targetName), "info");
        } catch (err) {
            showLocalStatus(`Error: ${(err as Error)?.message || "Failed to send request."}`, "error");
        } finally {
            setBusyAction(false);
        }
    };

    const applyAutoPolicy = async (payload: { autoAcceptSwap?: boolean; autoAcceptPossess?: boolean; autoAccept?: boolean; autoReject?: boolean }) => {
        setSettingsError("");
        try {
            const updated = await setIncomingPolicy(payload);
            transport.emitChange();
            if (updated.autoAcceptSwap && updated.autoAcceptPossess) {
                showLocalStatus("Auto-Accept enabled for Swap and Possess requests.", "info");
            } else if (updated.autoAcceptSwap) {
                showLocalStatus("Auto-Accept Swap enabled.", "info");
            } else if (updated.autoAcceptPossess) {
                showLocalStatus("Auto-Accept Possess enabled.", "info");
            } else if (updated.autoReject) {
                showLocalStatus("Auto-Reject enabled. Incoming requests will be declined automatically.", "info");
            } else {
                showLocalStatus("Auto-Accept / Auto-Reject disabled. Requests will prompt normally.", "info");
            }
        } catch (err) {
            setSettingsError((err as Error)?.message || "Failed to update incoming request policy.");
        }
    };

    const blockTargetRequestUser = async () => {
        try {
            await blockRequestUser(targetId, targetName);
            showLocalStatus(`Requests from ${targetName} will be declined automatically.`, "info");
            setTick(value => value + 1);
        } catch (err) {
            showLocalStatus((err as Error)?.message || "Failed to update blocked users.", "error");
        }
    };

    const handleUnblockRequestUser = async (userId: string, name: string) => {
        try {
            await unblockRequestUser(userId);
            showLocalStatus(`Unblocked requests from ${name}.`, "info");
            setTick(value => value + 1);
        } catch (err) {
            setSettingsError((err as Error)?.message || "Failed to unblock user.");
        }
    };

    const handleOpenSettings = () => {
        setSettingsError("");
        setWorkerInput(currentWorkerUrl || DEFAULT_WORKER_URL);
        setSettingsOpen(true);
    };

    const handleSaveWorkerUrl = (reset = false) => {
        setSettingsError("");
        setSettingsBusy(true);
        try {
            const nextUrl = reset ? DEFAULT_WORKER_URL : normalizeAndValidateWorkerUrl(workerInput);
            setWorkerInput(nextUrl);
            onUpdateWorkerUrl(nextUrl);
            setSettingsOpen(false);
            setTimeout(() => void loadOnlineUsers(true), 400);
            showLocalStatus(
                reset ? `Worker URL reset to default (${nextUrl}).` : `Worker URL updated to ${nextUrl}.`,
                "success"
            );
        } catch (err) {
            setSettingsError((err as Error)?.message || "Failed to update Worker URL.");
        } finally {
            setSettingsBusy(false);
        }
    };

    const handleGenerateSyncCode = async () => {
        setSettingsError("");
        setSyncBusy(true);
        try {
            const st = await transport.createSyncCode();
            try {
                await navigator.clipboard?.writeText(st.code || "");
                showLocalStatus(`Sync Code generated & copied: ${st.code}`, "success");
            } catch {
                showLocalStatus(`Sync Code generated: ${st.code}`, "success");
            }
        } catch (err) {
            setSettingsError((err as Error)?.message || "Failed to generate Sync Code.");
        } finally {
            setSyncBusy(false);
        }
    };

    const handleJoinSyncCode = async () => {
        setSettingsError("");
        const clean = syncJoinInput.trim();
        if (!clean) {
            setSettingsError("Enter a Sync Code to join.");
            return;
        }
        setSyncBusy(true);
        try {
            const st = await transport.joinSyncCode(clean);
            setSyncJoinInput("");
            showLocalStatus(`Synced with code ${st.code}.`, "success");
        } catch (err) {
            setSettingsError((err as Error)?.message || "Failed to join Sync Code.");
        } finally {
            setSyncBusy(false);
        }
    };

    const handleCopySyncCode = async () => {
        if (!snap.syncState.code) return;
        try {
            await navigator.clipboard?.writeText(snap.syncState.code);
            showLocalStatus(`Sync Code copied: ${snap.syncState.code}`, "success");
        } catch {
            showLocalStatus(`Sync Code: ${snap.syncState.code}`, "info");
        }
    };

    const handleDisconnectSync = async (revoke: boolean) => {
        setSettingsError("");
        setSyncBusy(true);
        try {
            await transport.disconnectSyncCode(revoke);
            showLocalStatus(revoke ? "Sync Code revoked for all devices." : "Disconnected from Sync room.", "info");
        } catch (err) {
            setSettingsError((err as Error)?.message || "Failed to update Sync state.");
        } finally {
            setSyncBusy(false);
        }
    };

    const actionDisabled =
        lockActive ||
        busyAction ||
        !targetId ||
        !snap.inboxConnected ||
        Boolean(snap.outgoingRequest) ||
        isTargetOnline === false;

    const targetBoxText = targetId
        ? `Target: ${targetName} (${targetId})${isTargetOnline === true ? " • Online" : isTargetOnline === false ? " • Offline" : ""}`
        : myUserId
          ? `Listening (ID: ${myUserId}). Open a DM to start.`
          : "Open a logged-in Discord session.";

    const confirmModalMeta = (() => {
        const mins = getSelectedLockMinutes();
        if (confirmKind === "force_stop") {
            return {
                title: "Force Stop Timed Lockout?",
                desc: "You will return to your original Discord session immediately, but the remaining timer will still prevent sending Request Swap, Request Possess, Invite Possess, and Group Swap until it expires.",
                btnText: "Force Stop",
                btnVariant: "danger" as BtnVariant
            };
        }
        if (confirmKind === "enable_auto_accept_swap") {
            return {
                title: "Enable Auto-Accept Swap?",
                desc: "Anyone who sends a Swap request while Discord is open will be accepted automatically without asking for confirmation. Only enable this with people you trust.",
                btnText: "Enable Auto-Accept Swap",
                btnVariant: "danger" as BtnVariant
            };
        }
        if (confirmKind === "enable_auto_accept_possess") {
            return {
                title: "Enable Auto-Accept Possess?",
                desc: "Anyone who sends a Possess request or invite while Discord is open will be accepted automatically without asking for confirmation. Only enable this with people you trust.",
                btnText: "Enable Auto-Accept Possess",
                btnVariant: "danger" as BtnVariant
            };
        }
        if (confirmKind === "group_start") {
            return {
                title: "Start Random Group Swap?",
                desc: `Randomly swap Discord sessions among all ${snap.groupState.members.length} members in room ${snap.groupState.roomCode}?${formatMinutesLabel(mins)}`,
                btnText: "Start Swap",
                btnVariant: "primary" as BtnVariant
            };
        }
        if (confirmKind === "possess_panic") {
            return {
                title: "Return all possess users?",
                desc: `This will force ${snap.possessState.count} active user${snap.possessState.count === 1 ? "" : "s"} of your session back to their original Discord account.`,
                btnText: "Panic: Back all",
                btnVariant: "danger" as BtnVariant
            };
        }
        const prompt = MODE_PROMPTS[pendingActionMode] || MODE_PROMPTS.swap;
        return {
            title: prompt.title,
            desc: prompt.desc(targetName, targetId, formatMinutesLabel(mins)),
            btnText: "Confirm",
            btnVariant: "primary" as BtnVariant
        };
    })();

    return (
        <ModalRoot {...modalProps} size={ModalSize.SMALL}>
            <ModalContent style={{ padding: 0, background: "#1e1f22", borderRadius: "8px", position: "relative" }}>
                <div
                    style={{
                        padding: "16px",
                        background: "#1e1f22",
                        color: "#dbdee1",
                        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
                        minHeight: settingsOpen ? "520px" : undefined,
                        position: "relative"
                    }}
                >
                    {/* Header matching extension */}
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "10px" }}>
                        <h2 style={{ fontSize: "14px", fontWeight: 700, color: "#ffffff", margin: 0 }}>Discord Swap</h2>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                            <button
                                type="button"
                                title="Settings"
                                aria-label="Settings"
                                onClick={handleOpenSettings}
                                style={{
                                    background: "#2b2d31",
                                    color: "#b5bac1",
                                    border: "1px solid #3f4147",
                                    borderRadius: "4px",
                                    width: "24px",
                                    height: "22px",
                                    display: "inline-flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    fontSize: "13px",
                                    lineHeight: 1,
                                    cursor: "pointer"
                                }}
                            >
                                ⚙
                            </button>
                            <button
                                type="button"
                                title={snap.inboxConnected ? "Worker Inbox Connected" : "Click to Reconnect"}
                                onClick={() => !snap.inboxConnected && transport.reconnectInboxNow()}
                                style={{
                                    ...badgeStyle(snap.inboxConnected),
                                    border: "none",
                                    cursor: snap.inboxConnected ? "default" : "pointer"
                                }}
                            >
                                {snap.inboxConnected ? "Connected" : "Offline"}
                            </button>
                        </div>
                    </div>

                    {/* Auto-Accept / Auto-Reject Banner */}
                    {(policy.autoAcceptSwap || policy.autoAcceptPossess || policy.autoReject) && (
                        <button
                            type="button"
                            onClick={handleOpenSettings}
                            style={{
                                display: "block",
                                width: "100%",
                                textAlign: "left",
                                background: "#2b2d31",
                                border: `1px solid ${policy.autoReject ? "#da373c" : "#f0b232"}`,
                                color: policy.autoReject ? "#ff7b7f" : "#f0b232",
                                borderRadius: "6px",
                                padding: "6px 10px",
                                fontSize: "11px",
                                fontWeight: 600,
                                marginBottom: "10px",
                                cursor: "pointer"
                            }}
                        >
                            {policy.autoReject
                                ? "Auto-Reject is ON — Incoming requests decline automatically (Click to change)"
                                : policy.autoAcceptSwap && policy.autoAcceptPossess
                                ? "Auto-Accept is ON for Swap and Possess (Click to change)"
                                : policy.autoAcceptSwap
                                ? "Auto-Accept Swap is ON (Click to change)"
                                : policy.autoAcceptPossess
                                ? "Auto-Accept Possess is ON (Click to change)"
                                : "Auto-Reject is ON — Incoming requests decline automatically (Click to change)"}
                        </button>
                    )}

                    {/* Pending Incoming Alert */}
                    {snap.pendingIncomingList.map(req => (
                        <div
                            key={req.reqId}
                            style={{
                                background: "#2b2d31",
                                border: "1px solid #5865f2",
                                borderRadius: "6px",
                                padding: "8px 10px",
                                marginBottom: "10px",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: "8px"
                            }}
                        >
                            <span style={{ fontSize: "11px", color: "#ffffff", fontWeight: 600 }}>
                                Incoming {MODE_COPY[req.mode].noun} from {req.fromName} (
                                {Math.max(0, Math.ceil((req.expiresAt - now) / 1000))}s)
                            </span>
                            <button
                                type="button"
                                onClick={() => onOpenIncomingModal(req)}
                                style={btnStyle("primary", { compact: true })}
                            >
                                Review
                            </button>
                        </div>
                    ))}

                    {/* 3 Navigation Tabs matching extension */}
                    <div
                        style={{
                            display: "flex",
                            gap: "6px",
                            background: "#2b2d31",
                            padding: "4px",
                            borderRadius: "6px",
                            marginBottom: "10px"
                        }}
                    >
                        {(
                            [
                                { id: "one", label: "1-on-1" },
                                { id: "online", label: onlineLoaded ? `Online (${otherOnlineUsers.length})` : "Online" },
                                { id: "group", label: "Group Swap" }
                            ] as const
                        ).map(item => {
                            const active = activeTab === item.id;
                            return (
                                <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => handleSelectTab(item.id)}
                                    style={{
                                        flex: 1,
                                        border: "none",
                                        borderRadius: "4px",
                                        padding: "6px 8px",
                                        fontSize: "11px",
                                        fontWeight: 600,
                                        cursor: "pointer",
                                        background: active ? "#5865f2" : "transparent",
                                        color: active ? "#ffffff" : "#949ba4"
                                    }}
                                >
                                    {item.label}
                                </button>
                            );
                        })}
                    </div>

                    {/* Lock / Cooldown Banner */}
                    {lockActive && lockRecord && (
                        <div
                            style={{
                                background: "#2b2d31",
                                border: `1px solid ${locked ? "#da373c" : "#f0b232"}`,
                                borderRadius: "6px",
                                padding: "10px",
                                marginBottom: "10px"
                            }}
                        >
                            <div style={{ fontSize: "12px", fontWeight: 700, color: "#ffffff", marginBottom: "4px" }}>
                                {locked
                                    ? `Timed Lockout Active — ${formatDurationPadded(lockRecord.lockedUntil - now)}`
                                    : `Cooldown Active — ${formatDurationPadded(lockRecord.lockedUntil - now)}`}
                            </div>
                            <div style={{ fontSize: "11px", color: "#b5bac1", lineHeight: 1.4, marginBottom: locked ? "8px" : 0 }}>
                                {locked
                                    ? "Outgoing requests and Discord Switch Accounts are locked until the timer ends or you Force Stop."
                                    : "Returned to your normal session. Outgoing requests stay disabled until the timer ends (you can still Accept/Decline incoming requests)."}
                            </div>
                            {locked && (
                                <button
                                    type="button"
                                    onClick={() => handleOpenConfirm("force_stop")}
                                    style={btnStyle("danger")}
                                >
                                    Force Stop
                                </button>
                            )}
                        </div>
                    )}

                    {/* Go Back Row */}
                    {snap.possessState.isOwner && (
                        <div
                            style={{
                                background: "#2b2d31",
                                border: "1px solid #3f4147",
                                borderRadius: "6px",
                                padding: "8px",
                                marginBottom: "10px"
                            }}
                        >
                            <div style={{ color: "#b5bac1", fontSize: "11px", marginBottom: "6px" }}>
                                Using your session: {snap.possessState.connected ? snap.possessState.count : "…"}
                            </div>
                            <button
                                type="button"
                                disabled={!snap.possessState.connected || snap.possessState.count === 0 || busyAction}
                                onClick={() => handleOpenConfirm("possess_panic")}
                                style={btnStyle("danger", {
                                    disabled: !snap.possessState.connected || snap.possessState.count === 0 || busyAction
                                })}
                            >
                                Panic: Back all
                            </button>
                        </div>
                    )}
                    {hasCustomTokens && !locked && (
                        <div style={{ display: "flex", gap: "8px", marginBottom: "10px" }}>
                            <button
                                type="button"
                                onClick={() => void handleGoBack("previous")}
                                style={{ ...btnStyle("secondary", { flex: 1 }), padding: "9px 6px", fontSize: "12px" }}
                            >
                                Back (Previous)
                            </button>
                            <button
                                type="button"
                                onClick={() => void handleGoBack("original")}
                                style={{ ...btnStyle("secondary", { flex: 1 }), padding: "9px 6px", fontSize: "12px" }}
                            >
                                Back (Original)
                            </button>
                        </div>
                    )}

                    {/* Timed Lockout Dropdown */}
                    {showTimerSection && (
                        <div style={{ background: "#2b2d31", borderRadius: "6px", padding: "8px 10px", marginBottom: "10px" }}>
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", fontSize: "11px", color: "#b5bac1" }}>
                                <label htmlFor="dswap-lock-select">Timed Lockout</label>
                                <select
                                    id="dswap-lock-select"
                                    value={lockSelectVal}
                                    onChange={e => setLockSelectVal(e.target.value)}
                                    style={{
                                        background: "#1e1f22",
                                        color: "#dbdee1",
                                        border: "1px solid #3f4147",
                                        borderRadius: "4px",
                                        padding: "4px 6px",
                                        fontSize: "11px",
                                        width: "155px"
                                    }}
                                >
                                    {LOCK_SELECT_OPTIONS.map(opt => (
                                        <option key={opt.value} value={opt.value}>
                                            {opt.label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                            {lockSelectVal === "custom" && (
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", fontSize: "11px", color: "#b5bac1", marginTop: "8px" }}>
                                    <label htmlFor="dswap-custom-mins">Minutes (1-1440)</label>
                                    <input
                                        id="dswap-custom-mins"
                                        type="number"
                                        min={1}
                                        max={1440}
                                        value={customMinutes}
                                        onChange={e => setCustomMinutes(e.target.value)}
                                        onBlur={() => setCustomMinutes(String(getSelectedLockMinutes()))}
                                        style={{
                                            background: "#1e1f22",
                                            color: "#dbdee1",
                                            border: "1px solid #3f4147",
                                            borderRadius: "4px",
                                            padding: "4px 6px",
                                            fontSize: "11px",
                                            width: "90px"
                                        }}
                                    />
                                </div>
                            )}
                        </div>
                    )}

                    {/* Panel 1: 1-on-1 */}
                    {activeTab === "one" && (
                        <div>
                            <div
                                style={{
                                    fontSize: "11px",
                                    color: "#949ba4",
                                    background: "#2b2d31",
                                    padding: "8px 10px",
                                    borderRadius: "6px",
                                    marginBottom: "10px",
                                    wordBreak: "break-word"
                                }}
                            >
                                {targetBoxText}
                            </div>

                            {snap.outgoingRequest ? (
                                <div style={{ background: "#2b2d31", border: "1px solid #5865f2", borderRadius: "6px", padding: "10px" }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px", fontSize: "12px", color: "#ffffff" }}>
                                        <span>
                                            Waiting for <strong>{snap.outgoingRequest.targetName}</strong>...
                                        </span>
                                        <span style={{ fontSize: "11px", color: "#949ba4" }}>
                                            {Math.max(0, Math.ceil((snap.outgoingRequest.expiresAt - now) / 1000))}s
                                        </span>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => void transport.cancelOutgoingRequest()}
                                        style={btnStyle("danger")}
                                    >
                                        Cancel Request
                                    </button>
                                </div>
                            ) : (
                                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                                    <button
                                        type="button"
                                        disabled={actionDisabled}
                                        onClick={() => handleOpenConfirm("request", "swap")}
                                        style={btnStyle("primary", { disabled: actionDisabled })}
                                    >
                                        Request Swap
                                    </button>
                                    <div style={{ display: "flex", gap: "8px" }}>
                                        <button
                                            type="button"
                                            disabled={actionDisabled}
                                            onClick={() => handleOpenConfirm("request", "request_possess")}
                                            style={{
                                                ...btnStyle("possessReq", { disabled: actionDisabled, flex: 1 }),
                                                padding: "9px 6px",
                                                fontSize: "12px"
                                            }}
                                        >
                                            Request Possess
                                        </button>
                                        <button
                                            type="button"
                                            disabled={actionDisabled}
                                            onClick={() => handleOpenConfirm("request", "invite_possess")}
                                            style={{
                                                ...btnStyle("possessInv", { disabled: actionDisabled, flex: 1 }),
                                                padding: "9px 6px",
                                                fontSize: "12px"
                                            }}
                                        >
                                            Invite Possess
                                        </button>
                                    </div>
                                    <button
                                        type="button"
                                        disabled={!/^\d{15,22}$/.test(targetId) || targetId === myUserId || targetIsBlocked || busyAction}
                                        onClick={() => void blockTargetRequestUser()}
                                        style={btnStyle(targetIsBlocked ? "secondary" : "danger", {
                                            disabled: !/^\d{15,22}$/.test(targetId) || targetId === myUserId || targetIsBlocked || busyAction
                                        })}
                                    >
                                        {targetIsBlocked ? "Blocked" : "Block Request"}
                                    </button>
                                </div>
                            )}
                        </div>
                    )}

                    {/* Panel 2: Online Users */}
                    {activeTab === "online" && (
                        <div>
                            <div style={{ display: "flex", gap: "6px", marginBottom: "8px" }}>
                                <input
                                    type="text"
                                    placeholder="Search name or User ID..."
                                    value={onlineFilter}
                                    onChange={e => setOnlineFilter(e.target.value)}
                                    style={{ ...INPUT_STYLE, flex: 1, padding: "6px 8px" }}
                                />
                                <button
                                    type="button"
                                    title="Refresh Online Users"
                                    disabled={refreshingOnline}
                                    onClick={() => void loadOnlineUsers(false)}
                                    style={btnStyle("secondary", { compact: true, disabled: refreshingOnline })}
                                >
                                    ↻
                                </button>
                            </div>

                            <div
                                style={{
                                    background: "#2b2d31",
                                    borderRadius: "6px",
                                    padding: "6px",
                                    maxHeight: "205px",
                                    overflowY: "auto",
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: "6px"
                                }}
                            >
                                {onlineError ? (
                                    <div style={{ fontSize: "11px", color: "#ff7b7f", textAlign: "center", padding: "16px 8px" }}>
                                        {onlineError}
                                    </div>
                                ) : !onlineLoaded ? (
                                    <div style={{ fontSize: "11px", color: "#949ba4", textAlign: "center", padding: "16px 8px" }}>
                                        Loading online users...
                                    </div>
                                ) : filteredOnlineUsers.length === 0 ? (
                                    <div style={{ fontSize: "11px", color: "#949ba4", textAlign: "center", padding: "16px 8px" }}>
                                        {otherOnlineUsers.length === 0
                                            ? "No other users are online right now."
                                            : "No online users match your search."}
                                    </div>
                                ) : (
                                    filteredOnlineUsers.map(u => {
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
                                                    border: "1px solid #3f4147",
                                                    borderRadius: "6px",
                                                    padding: "7px 8px"
                                                }}
                                            >
                                                <div style={{ minWidth: 0, flex: 1 }}>
                                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px", fontWeight: 600, color: "#ffffff" }}>
                                                        <span
                                                            style={{
                                                                width: "7px",
                                                                height: "7px",
                                                                borderRadius: "50%",
                                                                background: "#23a55a",
                                                                flexShrink: 0
                                                            }}
                                                        />
                                                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                                            {u.name || "Discord User"}
                                                        </span>
                                                    </div>
                                                    <div style={{ fontSize: "10px", color: "#949ba4", marginTop: "2px" }}>
                                                        {u.userId}
                                                    </div>
                                                </div>
                                                <button
                                                    type="button"
                                                    disabled={Boolean(openingDmUserId)}
                                                    onClick={() => void handleOpenDmWithUser(u)}
                                                    style={btnStyle("primary", { compact: true, disabled: Boolean(openingDmUserId) })}
                                                >
                                                    {isOpening ? "Opening..." : "Open DM"}
                                                </button>
                                            </div>
                                        );
                                    })
                                )}
                            </div>

                            <div style={{ fontSize: "11px", color: "#949ba4", lineHeight: 1.4, marginTop: "6px" }}>
                                {myUserId && snap.inboxConnected
                                    ? `You are visible online as ${myName || myUserId}.`
                                    : myUserId
                                      ? "Inbox disconnected. Check connection or Worker URL."
                                      : "Open a logged-in Discord session to appear in the online list."}
                            </div>
                        </div>
                    )}

                    {/* Panel 3: Group Swap */}
                    {activeTab === "group" &&
                        (!snap.groupState.connected ? (
                            <div>
                                <button
                                    type="button"
                                    disabled={lockActive || !myUserId || busyAction}
                                    onClick={() => void handleCreateRoom()}
                                    style={btnStyle("primary", { disabled: lockActive || !myUserId || busyAction })}
                                >
                                    Create Group Room
                                </button>
                                <div style={{ display: "flex", gap: "6px", marginTop: "8px" }}>
                                    <input
                                        type="text"
                                        maxLength={24}
                                        placeholder="Room code (e.g. A7K9M2)"
                                        value={groupCodeInput}
                                        onChange={e => setGroupCodeInput(e.target.value.toUpperCase())}
                                        style={{ ...INPUT_STYLE, flex: 1, padding: "8px", fontSize: "12px", textTransform: "uppercase" }}
                                    />
                                    <button
                                        type="button"
                                        disabled={lockActive || !myUserId || busyAction}
                                        onClick={() => void handleJoinRoom()}
                                        style={btnStyle("secondary", { compact: true, disabled: lockActive || !myUserId || busyAction })}
                                    >
                                        Join
                                    </button>
                                </div>
                                <div style={{ fontSize: "11px", color: "#949ba4", lineHeight: 1.4, marginTop: "6px" }}>
                                    Joining a room lets the host randomly swap Discord sessions among all members in the room.
                                </div>
                            </div>
                        ) : (
                            <div>
                                <div
                                    style={{
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        background: "#2b2d31",
                                        borderRadius: "6px",
                                        padding: "8px 10px",
                                        marginBottom: "8px",
                                        fontSize: "12px"
                                    }}
                                >
                                    <div>
                                        Room: <span style={{ fontWeight: 700, color: "#ffffff", letterSpacing: "0.8px" }}>{snap.groupState.roomCode}</span>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={async () => {
                                            try {
                                                await navigator.clipboard?.writeText(snap.groupState.roomCode || "");
                                                showLocalStatus(`Copied room code ${snap.groupState.roomCode}.`, "success");
                                            } catch {
                                                showLocalStatus(`Room code: ${snap.groupState.roomCode}`, "info");
                                            }
                                        }}
                                        style={btnStyle("secondary", { compact: true })}
                                    >
                                        Copy
                                    </button>
                                </div>

                                <div
                                    style={{
                                        background: "#2b2d31",
                                        borderRadius: "6px",
                                        padding: "8px 10px",
                                        marginBottom: "10px",
                                        maxHeight: "120px",
                                        overflowY: "auto"
                                    }}
                                >
                                    <div style={{ fontSize: "11px", color: "#949ba4", fontWeight: 600, marginBottom: "6px" }}>
                                        Members ({snap.groupState.members.length})
                                    </div>
                                    {snap.groupState.members.map(m => {
                                        const tags: string[] = [];
                                        if (m.isHost) tags.push("Host");
                                        if (myUserId && String(m.userId) === String(myUserId)) tags.push("You");
                                        return (
                                            <div
                                                key={m.userId}
                                                style={{
                                                    fontSize: "12px",
                                                    color: "#dbdee1",
                                                    padding: "2px 0",
                                                    display: "flex",
                                                    alignItems: "center",
                                                    justifyContent: "space-between",
                                                    gap: "6px"
                                                }}
                                            >
                                                <span>{m.name || "Discord User"}</span>
                                                <span style={{ fontSize: "10px", color: "#949ba4" }}>{tags.join(" • ")}</span>
                                            </div>
                                        );
                                    })}
                                </div>

                                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                                    {snap.groupState.isHost ? (
                                        <button
                                            type="button"
                                            disabled={lockActive || busyAction || snap.groupState.members.length < 2}
                                            onClick={() => handleOpenConfirm("group_start")}
                                            style={btnStyle("primary", { disabled: lockActive || busyAction || snap.groupState.members.length < 2 })}
                                        >
                                            Start Random Swap
                                        </button>
                                    ) : (
                                        <div style={{ fontSize: "11px", color: "#949ba4", lineHeight: 1.4 }}>
                                            Waiting for host to start random swap...
                                        </div>
                                    )}
                                    <button
                                        type="button"
                                        onClick={() => {
                                            transport.leaveGroupRoom(true);
                                            showLocalStatus("Left the group room.", "info");
                                        }}
                                        style={btnStyle("secondary")}
                                    >
                                        Leave Room
                                    </button>
                                </div>
                            </div>
                        ))}

                    {/* Status Msg matching extension #statusMsg */}
                    {statusState && (
                        <div
                            style={{
                                marginTop: "10px",
                                fontSize: "11px",
                                padding: "8px",
                                borderRadius: "6px",
                                background: "#2b2d31",
                                lineHeight: 1.4,
                                color:
                                    statusState.variant === "success"
                                        ? "#57f287"
                                        : statusState.variant === "error"
                                          ? "#ff7b7f"
                                          : "#dbdee1"
                            }}
                        >
                            {statusState.text}
                        </div>
                    )}

                    {/* Settings Modal Overlay matching extension #settingsModal */}
                    {settingsOpen && (
                        <div
                            style={{
                                position: "absolute",
                                inset: 0,
                                background: "rgba(0, 0, 0, 0.72)",
                                display: "flex",
                                justifyContent: "center",
                                overflowY: "auto",
                                padding: "10px",
                                zIndex: 100,
                                borderRadius: "8px"
                            }}
                        >
                            <div
                                style={{
                                    width: "100%",
                                    margin: "auto",
                                    background: "#2b2d31",
                                    border: "1px solid #3f4147",
                                    borderRadius: "8px",
                                    padding: "12px"
                                }}
                            >
                                <div style={{ fontSize: "13px", fontWeight: 700, color: "#ffffff", marginBottom: "8px" }}>
                                    Settings
                                </div>

                                {/* Worker URL */}
                                <div style={{ marginBottom: "10px" }}>
                                    <label
                                        htmlFor="dswap-worker-url"
                                        style={{ display: "block", fontSize: "11px", color: "#b5bac1", fontWeight: 600, marginBottom: "5px" }}
                                    >
                                        Worker URL (wss:// or https://)
                                    </label>
                                    <input
                                        id="dswap-worker-url"
                                        type="text"
                                        value={workerInput}
                                        onChange={e => setWorkerInput(e.target.value)}
                                        onKeyDown={e => {
                                            if (e.key === "Enter") {
                                                e.preventDefault();
                                                handleSaveWorkerUrl(false);
                                            }
                                        }}
                                        placeholder={DEFAULT_WORKER_URL}
                                        spellCheck={false}
                                        autoComplete="off"
                                        style={{ ...INPUT_STYLE, width: "100%" }}
                                    />
                                    <div style={{ fontSize: "10px", color: "#949ba4", marginTop: "4px", lineHeight: 1.35, wordBreak: "break-all" }}>
                                        Accepts wss:// or https://. Default: {DEFAULT_WORKER_URL}
                                    </div>
                                    {settingsError && (
                                        <div style={{ fontSize: "11px", color: "#ff7b7f", marginTop: "6px", lineHeight: 1.35 }}>
                                            {settingsError}
                                        </div>
                                    )}
                                </div>

                                <div style={{ borderTop: "1px solid #3f4147", margin: "10px 0" }} />

                                {/* Multi-Device Sync */}
                                <div style={{ marginBottom: "10px" }}>
                                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" }}>
                                        <div style={{ fontSize: "11px", color: "#b5bac1", fontWeight: 600 }}>Multi-Device Sync</div>
                                        <span style={badgeStyle(snap.syncState.paired && snap.syncState.connected)}>
                                            {snap.syncState.paired
                                                ? snap.syncState.connected
                                                    ? `Synced (${snap.syncState.deviceCount || 1})`
                                                    : "Reconnecting..."
                                                : "Not Linked"}
                                        </span>
                                    </div>

                                    {!snap.syncState.paired ? (
                                        <div>
                                            <div style={{ display: "flex", gap: "6px", marginBottom: "6px" }}>
                                                <button
                                                    type="button"
                                                    disabled={syncBusy}
                                                    onClick={() => void handleGenerateSyncCode()}
                                                    style={{ ...btnStyle("primary", { disabled: syncBusy }), padding: "7px", fontSize: "11px" }}
                                                >
                                                    Generate Sync Code
                                                </button>
                                            </div>
                                            <div style={{ display: "flex", gap: "6px" }}>
                                                <input
                                                    type="text"
                                                    maxLength={24}
                                                    placeholder="Enter code (e.g. K7M9-X4P2-Q8WN)"
                                                    value={syncJoinInput}
                                                    onChange={e => setSyncJoinInput(e.target.value.toUpperCase())}
                                                    onKeyDown={e => {
                                                        if (e.key === "Enter") {
                                                            e.preventDefault();
                                                            void handleJoinSyncCode();
                                                        }
                                                    }}
                                                    style={{ ...INPUT_STYLE, flex: 1, padding: "6px 8px", textTransform: "uppercase" }}
                                                />
                                                <button
                                                    type="button"
                                                    disabled={syncBusy}
                                                    onClick={() => void handleJoinSyncCode()}
                                                    style={btnStyle("secondary", { compact: true, disabled: syncBusy })}
                                                >
                                                    Join
                                                </button>
                                            </div>
                                        </div>
                                    ) : (
                                        <div>
                                            <div
                                                style={{
                                                    display: "flex",
                                                    alignItems: "center",
                                                    justifyContent: "space-between",
                                                    marginBottom: "6px",
                                                    padding: "6px 8px",
                                                    background: "#1e1f22",
                                                    borderRadius: "4px",
                                                    border: "1px solid #3f4147"
                                                }}
                                            >
                                                <span style={{ fontSize: "11px", fontWeight: 700, color: "#ffffff", letterSpacing: "0.8px" }}>
                                                    {snap.syncState.code}
                                                </span>
                                                <button
                                                    type="button"
                                                    onClick={handleCopySyncCode}
                                                    style={btnStyle("secondary", { compact: true })}
                                                >
                                                    Copy
                                                </button>
                                            </div>
                                            <div style={{ fontSize: "10px", color: "#949ba4", lineHeight: 1.35, marginBottom: "4px" }}>
                                                {snap.syncState.connected
                                                    ? snap.syncState.devices.length > 0
                                                        ? `Connected devices: ${snap.syncState.devices.map(d => d.deviceLabel || d.deviceId).join(", ")}`
                                                        : "Connected to Multi-Device Sync room."
                                                    : "Waiting for Sync room connection..."}
                                            </div>
                                            <div style={{ fontSize: "10px", color: "#f0b232", lineHeight: 1.35, marginBottom: "6px" }}>
                                                Tip: Avoid active simultaneous swaps across Desktop Browser &amp; Mobile, as Discord may force-logout cross-platform tokens.
                                            </div>
                                            <div style={{ display: "flex", gap: "6px" }}>
                                                <button
                                                    type="button"
                                                    disabled={syncBusy}
                                                    onClick={() => void handleDisconnectSync(false)}
                                                    style={{ ...btnStyle("secondary", { disabled: syncBusy, flex: 1 }), padding: "6px", fontSize: "11px" }}
                                                >
                                                    Disconnect
                                                </button>
                                                <button
                                                    type="button"
                                                    disabled={syncBusy}
                                                    onClick={() => void handleDisconnectSync(true)}
                                                    style={{ ...btnStyle("danger", { disabled: syncBusy, flex: 1 }), padding: "6px", fontSize: "11px" }}
                                                >
                                                    Revoke
                                                </button>
                                            </div>
                                        </div>
                                    )}
                                </div>

                                <div style={{ borderTop: "1px solid #3f4147", margin: "10px 0" }} />

                                {/* Incoming Requests */}
                                <div style={{ marginBottom: "10px" }}>
                                    <div style={{ fontSize: "11px", color: "#b5bac1", fontWeight: 600, marginBottom: "5px" }}>
                                        Incoming Requests
                                    </div>
                                    <div style={{ marginBottom: "10px" }}>
                                        <div style={{ fontSize: "12px", fontWeight: 600, color: "#ffffff", marginBottom: "5px" }}>
                                            Blocked Request Users
                                        </div>
                                        <div style={{ background: "#2b2d31", borderRadius: "6px", padding: "6px", maxHeight: "140px", overflowY: "auto" }}>
                                            {blockedRequestUsers.length === 0 ? (
                                                <div style={{ fontSize: "11px", color: "#949ba4", textAlign: "center", padding: "12px 8px" }}>
                                                    No users blocked.
                                                </div>
                                            ) : blockedRequestUsers.map(user => (
                                                <div key={user.userId} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", background: "#1e1f22", border: "1px solid #3f4147", borderRadius: "6px", padding: "7px 8px", marginBottom: "5px" }}>
                                                    <div style={{ minWidth: 0, flex: 1 }}>
                                                        <div style={{ fontSize: "12px", color: "#ffffff", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{user.name}</div>
                                                        <div style={{ fontSize: "10px", color: "#949ba4" }}>{user.userId}</div>
                                                    </div>
                                                    <button
                                                        type="button"
                                                        onClick={() => void handleUnblockRequestUser(user.userId, user.name)}
                                                        style={btnStyle("secondary", { compact: true })}
                                                    >
                                                        Unblock
                                                    </button>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", padding: "4px 0" }}>
                                        <div style={{ flex: 1 }}>
                                            <div style={{ fontSize: "12px", fontWeight: 600, color: "#ffffff", marginBottom: "2px" }}>
                                                        Auto-Accept Swap
                                            </div>
                                            <div style={{ fontSize: "10px", color: "#949ba4", lineHeight: 1.35 }}>
                                                        Automatically accept Swap requests without confirmation.
                                            </div>
                                        </div>
                                                {renderPillSwitch(policy.autoAcceptSwap, next => {
                                            if (next) {
                                                        handleOpenConfirm("enable_auto_accept_swap");
                                            } else {
                                                        void applyAutoPolicy({ autoAcceptSwap: false });
                                            }
                                        })}
                                    </div>
                                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", padding: "4px 0" }}>
                                                <div style={{ flex: 1 }}>
                                                    <div style={{ fontSize: "12px", fontWeight: 600, color: "#ffffff", marginBottom: "2px" }}>
                                                        Auto-Accept Possess
                                                    </div>
                                                    <div style={{ fontSize: "10px", color: "#949ba4", lineHeight: 1.35 }}>
                                                        Automatically accept Possess requests and invites without confirmation.
                                                    </div>
                                                </div>
                                                {renderPillSwitch(policy.autoAcceptPossess, next => {
                                                    if (next) {
                                                        handleOpenConfirm("enable_auto_accept_possess");
                                                    } else {
                                                        void applyAutoPolicy({ autoAcceptPossess: false });
                                                    }
                                                })}
                                            </div>
                                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", padding: "4px 0" }}>
                                        <div style={{ flex: 1 }}>
                                            <div style={{ fontSize: "12px", fontWeight: 600, color: "#ffffff", marginBottom: "2px" }}>
                                                Auto-Reject Requests
                                            </div>
                                            <div style={{ fontSize: "10px", color: "#949ba4", lineHeight: 1.35 }}>
                                                Automatically decline all incoming requests immediately.
                                            </div>
                                        </div>
                                        {renderPillSwitch(
                                            policy.autoReject,
                                            next => {
                                                void applyAutoPolicy({
                                                    autoReject: next,
                                                });
                                            },
                                            { warn: true }
                                        )}
                                    </div>
                                </div>

                                {/* Footer */}
                                <div style={{ display: "flex", gap: "8px" }}>
                                    <button
                                        type="button"
                                        title="Reset to default Worker URL"
                                        disabled={settingsBusy}
                                        onClick={() => handleSaveWorkerUrl(true)}
                                        style={btnStyle("secondary", { compact: true, disabled: settingsBusy })}
                                    >
                                        Reset
                                    </button>
                                    <button
                                        type="button"
                                        disabled={settingsBusy}
                                        onClick={() => setSettingsOpen(false)}
                                        style={{ ...btnStyle("secondary", { disabled: settingsBusy, flex: 1 }), padding: "8px", fontSize: "12px" }}
                                    >
                                        Close
                                    </button>
                                    <button
                                        type="button"
                                        disabled={settingsBusy}
                                        onClick={() => handleSaveWorkerUrl(false)}
                                        style={{ ...btnStyle("primary", { disabled: settingsBusy, flex: 1 }), padding: "8px", fontSize: "12px" }}
                                    >
                                        Save URL
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Confirm Modal Overlay matching extension #confirmModal */}
                    {confirmOpen && (
                        <div
                            style={{
                                position: "absolute",
                                inset: 0,
                                background: "rgba(0, 0, 0, 0.72)",
                                display: "flex",
                                justifyContent: "center",
                                overflowY: "auto",
                                padding: "10px",
                                zIndex: 200,
                                borderRadius: "8px"
                            }}
                        >
                            <div
                                style={{
                                    width: "100%",
                                    margin: "auto",
                                    background: "#2b2d31",
                                    border: "1px solid #3f4147",
                                    borderRadius: "8px",
                                    padding: "12px"
                                }}
                            >
                                <div style={{ fontSize: "13px", fontWeight: 700, color: "#ffffff", marginBottom: "6px" }}>
                                    {confirmModalMeta.title}
                                </div>
                                <div style={{ fontSize: "12px", color: "#b5bac1", marginBottom: "12px", lineHeight: 1.4 }}>
                                    {confirmModalMeta.desc}
                                </div>
                                <div style={{ display: "flex", gap: "8px" }}>
                                    <button
                                        type="button"
                                        onClick={() => setConfirmOpen(false)}
                                        style={{ ...btnStyle("secondary", { flex: 1 }), padding: "8px", fontSize: "12px" }}
                                    >
                                        Cancel
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => void handleConfirmAction()}
                                        style={{ ...btnStyle(confirmModalMeta.btnVariant, { flex: 1 }), padding: "8px", fontSize: "12px" }}
                                    >
                                        {confirmModalMeta.btnText}
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            </ModalContent>
        </ModalRoot>
    );
}
