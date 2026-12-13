import Page from "@valenced/components/Page";
import { AlertActionCreators } from "@valenced/discord/actions";
import { Design } from "@valenced/discord/design";
import { Clipboard } from "@valenced/externals/react-native-clipboard";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import {
    detectCurrentDmTarget,
    blockRequestUser,
    getActiveIdentity,
    getBlockedRequestUsers,
    getIncomingPolicy,
    getLockRecord,
    getWorkerUrl,
    hasSavedCustomSessions,
    isCooldownActive,
    isSessionLocked,
    openOrCreateDmChannel,
    setIncomingPolicy,
    setWorkerUrl,
    unblockRequestUser
} from "./storage";
import type { ValencedSwapTransport } from "./transport";
import {
    clampLockMinutes,
    DEFAULT_WORKER_URL,
    generateRoomCode,
    type IncomingSwapRequest,
    MODE_COPY,
    type OnlineDirectoryUser,
    type SwapMode
} from "./types";

const { AlertActionButton, AlertModal, Text, TextInput } = Design;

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
    possess: {
        title: "Confirm Request Possess",
        desc: (name, id, timerText) => `Request to use ${name}'s (${id}) Discord session?${timerText}`,
        sent: name => `Possess request sent to ${name}. Waiting for partner response (30s timeout)...`
    },
    possess_invite: {
        title: "Confirm Invite Possess",
        desc: (name, id, timerText) => `Invite ${name} (${id}) to use your Discord session?${timerText}`,
        sent: name => `Possess invite sent to ${name}. Waiting for partner response (30s timeout)...`
    }
};

const INCOMING_MODAL_COPY: Record<
    SwapMode,
    {
        title: (name: string) => string;
        body: string;
        lockToReceiver: boolean;
    }
> = {
    swap: {
        title: name => `${name} wants to swap`,
        body: "Tap Accept to accept and swap your Discord session with this user.",
        lockToReceiver: true
    },
    possess: {
        title: name => `${name} wants to possess your session`,
        body: "Tap Accept to let this user use your Discord session. Your own session will remain unchanged.",
        lockToReceiver: false
    },
    possess_invite: {
        title: name => `${name} invites you to possess their session`,
        body: "Tap Accept to enter this user's Discord session. Your current session will switch to theirs.",
        lockToReceiver: true
    }
};

function formatDurationPadded(ms: number): string {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    return [hrs, mins, secs].map(n => String(n).padStart(2, "0")).join(":");
}

function formatLockDurationText(minutes: number): string {
    if (!minutes) return "";
    if (minutes >= 60 && minutes % 60 === 0) {
        const hrs = minutes / 60;
        return `${hrs} ${hrs === 1 ? "hour" : "hours"}`;
    }
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

function formatMinutesLabel(minutes: number): string {
    if (!minutes) return "";
    return ` (Timed Lockout: ${formatLockDurationText(minutes)})`;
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

type ExtBtnVariant = "primary" | "secondary" | "possessReq" | "possessInv" | "danger";

function ExtButton({
    text,
    variant,
    onPress,
    disabled = false,
    compact = false,
    grow = false,
    paddingVertical,
    fontSize
}: {
    text: string;
    variant: ExtBtnVariant;
    onPress: () => void;
    disabled?: boolean;
    compact?: boolean;
    grow?: boolean;
    paddingVertical?: number;
    fontSize?: number;
}) {
    const bgMap: Record<ExtBtnVariant, string> = {
        primary: "#5865f2",
        secondary: "#3a3c41",
        possessReq: "#248046",
        possessInv: "#7c3aed",
        danger: "#da373c"
    };
    const fgMap: Record<ExtBtnVariant, string> = {
        primary: "#ffffff",
        secondary: "#dbdee1",
        possessReq: "#ffffff",
        possessInv: "#ffffff",
        danger: "#ffffff"
    };

    const padV = paddingVertical ?? (compact ? 6 : variant === "danger" ? 8 : 10);
    const padH = compact ? 10 : 12;
    const fSize = fontSize ?? (compact ? 11 : variant === "danger" ? 12 : 13);

    return (
        <Pressable
            disabled={disabled}
            onPress={onPress}
            style={{
                backgroundColor: bgMap[variant],
                borderRadius: 6,
                paddingVertical: padV,
                paddingHorizontal: padH,
                alignItems: "center",
                justifyContent: "center",
                opacity: disabled ? 0.5 : 1,
                flex: grow ? 1 : undefined
            }}
        >
            <Text variant="text-sm/semibold" numberOfLines={1} style={{ color: fgMap[variant], fontSize: fSize }}>
                {text}
            </Text>
        </Pressable>
    );
}

function StatusBadge({ text, connected }: { text: string; connected: boolean }) {
    return (
        <View
            style={{
                backgroundColor: connected ? "#248046" : "#3a3c41",
                borderRadius: 4,
                paddingVertical: 2,
                paddingHorizontal: 7
            }}
        >
            <Text variant="text-xs/semibold" style={{ color: connected ? "#ffffff" : "#b5bac1", fontSize: 10 }}>
                {text}
            </Text>
        </View>
    );
}

function PillToggle({
    checked,
    onToggle,
    warn = false
}: {
    checked: boolean;
    onToggle: (next: boolean) => void;
    warn?: boolean;
}) {
    const trackColor = checked ? (warn ? "#da373c" : "#248046") : "#4e5058";
    return (
        <Pressable
            onPress={() => onToggle(!checked)}
            style={{
                width: 36,
                height: 20,
                borderRadius: 999,
                backgroundColor: trackColor,
                justifyContent: "center",
                paddingHorizontal: 3
            }}
        >
            <View
                style={{
                    width: 14,
                    height: 14,
                    borderRadius: 7,
                    backgroundColor: "#ffffff",
                    alignSelf: checked ? "flex-end" : "flex-start"
                }}
            />
        </Pressable>
    );
}

function IncomingAlertContent({
    transport,
    request,
    alertKey
}: {
    transport: ValencedSwapTransport;
    request: IncomingSwapRequest;
    alertKey: string;
}) {
    const [remainingMs, setRemainingMs] = useState(() => Math.max(0, request.expiresAt - Date.now()));
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        const unsub = transport.subscribe(() => {
            const snap = transport.getSnapshot();
            if (!snap.pendingIncomingList.some(r => r.reqId === request.reqId)) {
                AlertActionCreators.dismissAlert(alertKey);
            }
        });
        const timer = setInterval(() => {
            const left = Math.max(0, request.expiresAt - Date.now());
            setRemainingMs(left);
            if (left <= 0) {
                clearInterval(timer);
                AlertActionCreators.dismissAlert(alertKey);
            }
        }, 250);
        return () => {
            unsub();
            clearInterval(timer);
        };
    }, [request.reqId, request.expiresAt, alertKey, transport]);

    const copy = INCOMING_MODAL_COPY[request.mode] || INCOMING_MODAL_COPY.swap;
    const mins = clampLockMinutes(request.lockMinutes);

    const handleAccept = async () => {
        if (busy) return;
        setBusy(true);
        try {
            await transport.acceptIncomingRequest(request.reqId);
            AlertActionCreators.dismissAlert(alertKey);
        } catch {
            setBusy(false);
        }
    };

    const handleDecline = async () => {
        if (busy) return;
        setBusy(true);
        try {
            await transport.declineIncomingRequest(request.reqId);
        } finally {
            AlertActionCreators.dismissAlert(alertKey);
        }
    };

    return (
        <AlertModal
            title={copy.title(request.fromName)}
            content={copy.body}
            extraContent={
                <View style={{ gap: 6 }}>
                    {mins > 0 && (
                        <Text variant="text-xs/semibold" style={{ color: "#f0b232" }}>
                            {copy.lockToReceiver
                                ? `Timed Lockout (${formatLockDurationText(mins)}): you will be locked from outgoing requests and Discord Switch Accounts until the timer ends or you Force Stop.`
                                : `Requester Timed Lockout (${formatLockDurationText(mins)}): only the requester is locked.`}
                        </Text>
                    )}
                    <Text variant="text-xs/normal" style={{ color: "#949ba4" }}>
                        Expires in {Math.ceil(remainingMs / 1000)}s
                    </Text>
                </View>
            }
            actions={
                <>
                    <AlertActionButton
                        variant="primary"
                        text={busy ? "Working..." : "Accept"}
                        disabled={busy}
                        onPress={() => void handleAccept()}
                    />
                    <AlertActionButton
                        variant="secondary"
                        text="Decline"
                        disabled={busy}
                        onPress={() => void handleDecline()}
                    />
                </>
            }
        />
    );
}

export function openIncomingSwapAlert(transport: ValencedSwapTransport, req: IncomingSwapRequest): void {
    const alertKey = `dswap-incoming-${req.reqId}`;
    AlertActionCreators.openAlert(
        alertKey,
        <IncomingAlertContent transport={transport} request={req} alertKey={alertKey} />,
        () => {
            // Keep request reachable from dashboard if dismissed early.
        },
        { dismissable: true }
    );
}

export function DiscordSwapDashboard({ transport }: { transport: ValencedSwapTransport }) {
    const [, setTick] = useState(0);
    const [activeTab, setActiveTab] = useState<"one" | "online" | "group">("one");

    const detected = useMemo(() => detectCurrentDmTarget(), []);
    const [targetId, setTargetId] = useState<string>(detected?.userId || "");
    const [targetName, setTargetName] = useState<string>(detected?.name || "User");
    const [isTargetOnline, setIsTargetOnline] = useState<boolean | null>(null);

    const [lockSelectVal, setLockSelectVal] = useState<string>("0");
    const [timerPickerOpen, setTimerPickerOpen] = useState(false);
    const [customMinutes, setCustomMinutes] = useState<string>("10");
    const [joinCodeInput, setJoinCodeInput] = useState<string>("");
    const [busyAction, setBusyAction] = useState(false);

    const [onlineUsers, setOnlineUsers] = useState<OnlineDirectoryUser[]>([]);
    const [onlineLoaded, setOnlineLoaded] = useState(false);
    const [onlineError, setOnlineError] = useState<string | null>(null);
    const [onlineSearch, setOnlineSearch] = useState("");
    const [openingDmUserId, setOpeningDmUserId] = useState<string | null>(null);
    const [refreshingOnline, setRefreshingOnline] = useState(false);

    const [settingsOpen, setSettingsOpen] = useState(false);
    const [workerInput, setWorkerInput] = useState(() => getWorkerUrl());
    const [settingsError, setSettingsError] = useState("");
    const [settingsBusy, setSettingsBusy] = useState(false);
    const [syncJoinInput, setSyncJoinInput] = useState("");
    const [syncBusy, setSyncBusy] = useState(false);

    const [statusState, setStatusState] = useState<{
        text: string;
        variant: "info" | "success" | "error";
    } | null>(null);

    const showStatus = useCallback((text: string, variant: "info" | "success" | "error" = "info") => {
        setStatusState({ text, variant });
    }, []);

    useEffect(() => {
        const unsub = transport.subscribe(() => setTick(t => t + 1));
        const timer = setInterval(() => setTick(t => t + 1), 1000);
        return () => {
            unsub();
            clearInterval(timer);
        };
    }, [transport]);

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

    const refreshTargetOnline = useCallback(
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

    const refreshOnlineDirectory = useCallback(
        async (silent = false) => {
            setRefreshingOnline(true);
            if (!silent) setOnlineError(null);
            try {
                const users = await transport.fetchOnlineDirectory();
                setOnlineUsers(users);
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

    useEffect(() => {
        void refreshOnlineDirectory(true);
    }, [refreshOnlineDirectory]);

    useEffect(() => {
        if (detected?.userId) {
            setTargetId(detected.userId);
            setTargetName(detected.name || "User");
            void refreshTargetOnline(detected.userId);
        }
    }, [detected?.userId, detected?.name, refreshTargetOnline]);

    useEffect(() => {
        if (snap.groupState.connected && snap.groupState.roomCode) {
            setActiveTab("group");
        }
    }, [snap.groupState.connected, snap.groupState.roomCode]);

    useEffect(() => {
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

    useEffect(() => {
        if (activeTab === "one" && isTargetOnline === false && targetId && !lockActive && !statusState) {
            showStatus(
                `${targetName} is currently offline (extension/plugin not active or disconnected). Requests cannot be sent.`,
                "error"
            );
        }
    }, [activeTab, isTargetOnline, targetId, targetName, lockActive, statusState, showStatus]);

    const getSelectedLockMinutes = () => {
        if (lockSelectVal === "custom") {
            const val = Number.parseInt(customMinutes, 10);
            if (!Number.isFinite(val) || val < 1) return 1;
            return Math.min(1440, val);
        }
        return clampLockMinutes(lockSelectVal);
    };

    const showTimerSection =
        !lockActive &&
        (activeTab === "one" || (activeTab === "group" && Boolean(snap.groupState.connected && snap.groupState.isHost)));

    const otherOnlineUsers = onlineUsers.filter(u => !myUserId || String(u.userId) !== String(myUserId));
    const filteredOnlineUsers = onlineSearch.trim()
        ? otherOnlineUsers.filter(u => {
              const q = onlineSearch.trim().toLowerCase();
              return u.name.toLowerCase().includes(q) || u.userId.toLowerCase().includes(q);
          })
        : otherOnlineUsers;

    const handleSelectTab = (tab: "one" | "online" | "group") => {
        setActiveTab(tab);
        if (tab === "group" && statusState?.text.includes("currently offline")) {
            setStatusState(null);
        }
        if (tab === "online") {
            void refreshOnlineDirectory(false);
        }
    };

    const handleOpenDmFromOnline = async (user: OnlineDirectoryUser) => {
        if (openingDmUserId) return;
        setOpeningDmUserId(user.userId);
        try {
            const res = await openOrCreateDmChannel(user.userId, user.name);
            setTargetId(res.targetUserId);
            setTargetName(res.targetName || user.name || "User");
            setIsTargetOnline(true);
            setActiveTab("one");
            showStatus(`Opened DM with ${res.targetName}. Ready to Swap or Possess.`, "success");
        } catch (err) {
            showStatus(`Error: ${(err as Error)?.message || "Failed to open DM."}`, "error");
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
            showStatus(`Error: ${res.error || "Failed to return to session."}`, "error");
            return;
        }
        showStatus(
            target === "original" ? "Restoring your original session..." : "Restoring your previous session...",
            "info"
        );
    };

    const openRequestConfirmModal = (mode: SwapMode) => {
        if (
            lockActive ||
            busyAction ||
            !targetId ||
            !snap.inboxConnected ||
            Boolean(snap.outgoingRequest) ||
            isTargetOnline === false
        ) {
            return;
        }
        const mins = getSelectedLockMinutes();
        const prompt = MODE_PROMPTS[mode];
        const alertKey = `dswap-confirm-${Date.now()}`;

        AlertActionCreators.openAlert(
            alertKey,
            <AlertModal
                title={prompt.title}
                content={prompt.desc(targetName, targetId, formatMinutesLabel(mins))}
                actions={
                    <>
                        <AlertActionButton
                            variant="primary"
                            text="Confirm"
                            onPress={() => {
                                AlertActionCreators.dismissAlert(alertKey);
                                setBusyAction(true);
                                void transport
                                    .sendSwapRequest({
                                        targetUserId: targetId,
                                        targetName: targetName || targetId,
                                        mode,
                                        lockMinutes: mins
                                    })
                                    .then(() => showStatus(prompt.sent(targetName), "info"))
                                    .catch(err => showStatus(`Error: ${(err as Error)?.message || "Failed to send request."}`, "error"))
                                    .finally(() => setBusyAction(false));
                            }}
                        />
                        <AlertActionButton
                            variant="secondary"
                            text="Cancel"
                            onPress={() => AlertActionCreators.dismissAlert(alertKey)}
                        />
                    </>
                }
            />,
            undefined,
            { dismissable: true }
        );
    };

    const openForceStopModal = () => {
        if (!locked) return;
        const alertKey = `dswap-forcestop-${Date.now()}`;
        AlertActionCreators.openAlert(
            alertKey,
            <AlertModal
                title="Force Stop Timed Lockout?"
                content="You will return to your original Discord session immediately, but the remaining timer will still prevent sending Request Swap, Request Possess, Invite Possess, and Group Swap until it expires."
                actions={
                    <>
                        <AlertActionButton
                            variant="destructive"
                            text="Force Stop"
                            onPress={() => {
                                AlertActionCreators.dismissAlert(alertKey);
                                void transport
                                    .performLocalForceStop()
                                    .then(() =>
                                        showStatus(
                                            "Force stopped. Returned to your normal session; remaining cooldown still prevents outgoing requests.",
                                            "info"
                                        )
                                    )
                                    .catch(err =>
                                        showStatus(`Error: ${(err as Error)?.message || "Failed to force stop lockout."}`, "error")
                                    );
                            }}
                        />
                        <AlertActionButton
                            variant="secondary"
                            text="Cancel"
                            onPress={() => AlertActionCreators.dismissAlert(alertKey)}
                        />
                    </>
                }
            />,
            undefined,
            { dismissable: true }
        );
    };

    const openPossessPanicModal = () => {
        const count = snap.possessState.count;
        if (!snap.possessState.isOwner || !snap.possessState.connected || count < 1) return;
        const alertKey = `dswap-possess-panic-${Date.now()}`;
        AlertActionCreators.openAlert(
            alertKey,
            <AlertModal
                title="Return all possess users?"
                content={`This will force ${count} active user${count === 1 ? "" : "s"} of your session back to their original Discord account.`}
                actions={
                    <>
                        <AlertActionButton
                            variant="destructive"
                            text="Panic: Back all"
                            onPress={() => {
                                AlertActionCreators.dismissAlert(alertKey);
                                void transport
                                    .panicPossessors()
                                    .then(() => showStatus("Panic signal sent. Possess users are returning to their original sessions.", "info"))
                                    .catch(err =>
                                        showStatus(`Error: ${(err as Error)?.message || "Failed to return possess users."}`, "error")
                                    );
                            }}
                        />
                        <AlertActionButton
                            variant="secondary"
                            text="Cancel"
                            onPress={() => AlertActionCreators.dismissAlert(alertKey)}
                        />
                    </>
                }
            />,
            undefined,
            { dismissable: true }
        );
    };

    const openGroupStartModal = () => {
        const members = snap.groupState.members;
        if (lockActive || !snap.groupState.connected || !snap.groupState.isHost || members.length < 2) return;
        const mins = getSelectedLockMinutes();
        const alertKey = `dswap-groupstart-${Date.now()}`;
        AlertActionCreators.openAlert(
            alertKey,
            <AlertModal
                title="Start Random Group Swap?"
                content={`Randomly swap Discord sessions among all ${members.length} members in room ${snap.groupState.roomCode}?${formatMinutesLabel(mins)}`}
                actions={
                    <>
                        <AlertActionButton
                            variant="primary"
                            text="Start Swap"
                            onPress={() => {
                                AlertActionCreators.dismissAlert(alertKey);
                                setBusyAction(true);
                                void transport
                                    .startGroupSwap(mins)
                                    .then(() => showStatus("Waiting for the room to collect everyone's sessions...", "info"))
                                    .catch(err =>
                                        showStatus(`Error: ${(err as Error)?.message || "Failed to start group swap."}`, "error")
                                    )
                                    .finally(() => setBusyAction(false));
                            }}
                        />
                        <AlertActionButton
                            variant="secondary"
                            text="Cancel"
                            onPress={() => AlertActionCreators.dismissAlert(alertKey)}
                        />
                    </>
                }
            />,
            undefined,
            { dismissable: true }
        );
    };

    const openEnableAutoAcceptConfirm = (kind: "swap" | "possess") => {
        const alertKey = `dswap-autoaccept-${kind}-${Date.now()}`;
        const isSwap = kind === "swap";
        AlertActionCreators.openAlert(
            alertKey,
            <AlertModal
                title={isSwap ? "Enable Auto-Accept Swap?" : "Enable Auto-Accept Possess?"}
                content={isSwap
                    ? "Anyone who sends a Swap request while Discord is open will be accepted automatically without asking for confirmation. Only enable this with people you trust."
                    : "Anyone who sends a Possess request or invite while Discord is open will be accepted automatically without asking for confirmation. Only enable this with people you trust."}
                actions={
                    <>
                        <AlertActionButton
                            variant="destructive"
                            text={isSwap ? "Enable Auto-Accept Swap" : "Enable Auto-Accept Possess"}
                            onPress={() => {
                                AlertActionCreators.dismissAlert(alertKey);
                                void applyAutoPolicy(isSwap
                                    ? { autoAcceptSwap: true, autoReject: false }
                                    : { autoAcceptPossess: true, autoReject: false });
                            }}
                        />
                        <AlertActionButton
                            variant="secondary"
                            text="Cancel"
                            onPress={() => AlertActionCreators.dismissAlert(alertKey)}
                        />
                    </>
                }
            />,
            undefined,
            { dismissable: true }
        );
    };

    const applyAutoPolicy = async (payload: { autoAcceptSwap?: boolean; autoAcceptPossess?: boolean; autoAccept?: boolean; autoReject?: boolean }) => {
        setSettingsError("");
        try {
            const updated = await setIncomingPolicy(payload);
            transport.emitChange();
            if (updated.autoAcceptSwap && updated.autoAcceptPossess) {
                showStatus("Auto-Accept enabled for Swap and Possess requests.", "info");
            } else if (updated.autoAcceptSwap) {
                showStatus("Auto-Accept Swap enabled.", "info");
            } else if (updated.autoAcceptPossess) {
                showStatus("Auto-Accept Possess enabled.", "info");
            } else if (updated.autoReject) {
                showStatus("Auto-Reject enabled. Incoming requests will be declined automatically.", "info");
            } else {
                showStatus("Auto-Accept / Auto-Reject disabled. Requests will prompt normally.", "info");
            }
        } catch (err) {
            setSettingsError((err as Error)?.message || "Failed to update incoming request policy.");
        }
    };

    const blockTargetRequestUser = async () => {
        try {
            await blockRequestUser(targetId, targetName);
            showStatus(`Requests from ${targetName} will be declined automatically.`, "info");
            setTick(value => value + 1);
        } catch (err) {
            showStatus((err as Error)?.message || "Failed to update blocked users.", "error");
        }
    };

    const handleUnblockRequestUser = async (userId: string, name: string) => {
        try {
            await unblockRequestUser(userId);
            showStatus(`Unblocked requests from ${name}.`, "info");
            setTick(value => value + 1);
        } catch (err) {
            setSettingsError((err as Error)?.message || "Failed to unblock user.");
        }
    };

    const handleCreateRoom = async () => {
        if (busyAction || lockActive || !myUserId) return;
        setBusyAction(true);
        try {
            const code = generateRoomCode();
            await transport.joinGroupRoom(code, true);
            showStatus(`Created group room ${code}. Share the code with partners!`, "success");
        } catch (err) {
            showStatus(`Error: ${(err as Error)?.message || "Failed to create group room."}`, "error");
        } finally {
            setBusyAction(false);
        }
    };

    const handleJoinRoom = async () => {
        const code = joinCodeInput.trim();
        if (!code) {
            showStatus("Enter a room code to join.", "error");
            return;
        }
        if (busyAction || lockActive || !myUserId) return;
        setBusyAction(true);
        try {
            await transport.joinGroupRoom(code, false);
            setJoinCodeInput("");
            showStatus(`Joined group room ${code.toUpperCase()}.`, "success");
        } catch (err) {
            showStatus(`Error: ${(err as Error)?.message || "Failed to join group room."}`, "error");
        } finally {
            setBusyAction(false);
        }
    };

    const handleOpenSettings = () => {
        setSettingsError("");
        setWorkerInput(getWorkerUrl());
        setSettingsOpen(true);
    };

    const handleSaveWorkerUrl = async (reset = false) => {
        setSettingsError("");
        setSettingsBusy(true);
        try {
            const nextUrl = reset ? DEFAULT_WORKER_URL : normalizeAndValidateWorkerUrl(workerInput);
            setWorkerInput(nextUrl);
            await setWorkerUrl(nextUrl);
            transport.reconnectInboxNow();
            transport.reconnectSyncNow();
            setSettingsOpen(false);
            setTimeout(() => void refreshOnlineDirectory(true), 400);
            showStatus(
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
                Clipboard.setString(st.code || "");
                showStatus(`Sync Code generated & copied: ${st.code}`, "success");
            } catch {
                showStatus(`Sync Code generated: ${st.code}`, "success");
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
            showStatus(`Synced with code ${st.code}.`, "success");
        } catch (err) {
            setSettingsError((err as Error)?.message || "Failed to join Sync Code.");
        } finally {
            setSyncBusy(false);
        }
    };

    const handleDisconnectSync = async (revoke: boolean) => {
        setSettingsError("");
        setSyncBusy(true);
        try {
            await transport.disconnectSyncCode(revoke);
            showStatus(revoke ? "Sync Code revoked for all devices." : "Disconnected from Sync room.", "info");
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

    const selectedTimerLabel =
        LOCK_SELECT_OPTIONS.find(o => o.value === lockSelectVal)?.label || "Off (No limit)";

    return (
        <ScrollView
            style={{ flex: 1, backgroundColor: "#1e1f22" }}
            contentContainerStyle={{ padding: 16, paddingBottom: 36 }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
        >
            {settingsOpen ? (
                /* Settings View matching extension #settingsModal */
                <View
                    style={{
                        backgroundColor: "#2b2d31",
                        borderWidth: 1,
                        borderColor: "#3f4147",
                        borderRadius: 8,
                        padding: 12
                    }}
                >
                    <Text variant="text-md/bold" style={{ color: "#ffffff", fontSize: 13, marginBottom: 8 }}>
                        Settings
                    </Text>

                    {/* Worker URL */}
                    <View style={{ marginBottom: 10 }}>
                        <Text variant="text-xs/semibold" style={{ color: "#b5bac1", fontSize: 11, marginBottom: 5 }}>
                            Worker URL (wss:// or https://)
                        </Text>
                        <TextInput
                            placeholder={DEFAULT_WORKER_URL}
                            value={workerInput}
                            onChange={setWorkerInput}
                        />
                        <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 10, marginTop: 4 }}>
                            Accepts wss:// or https://. Default: {DEFAULT_WORKER_URL}
                        </Text>
                        {settingsError !== "" && (
                            <Text variant="text-xs/normal" style={{ color: "#ff7b7f", fontSize: 11, marginTop: 6 }}>
                                {settingsError}
                            </Text>
                        )}
                    </View>

                    <View style={{ borderTopWidth: 1, borderTopColor: "#3f4147", marginVertical: 10 }} />

                    {/* Multi-Device Sync */}
                    <View style={{ marginBottom: 10 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
                            <Text variant="text-xs/semibold" style={{ color: "#b5bac1", fontSize: 11 }}>
                                Multi-Device Sync
                            </Text>
                            <StatusBadge
                                text={
                                    snap.syncState.paired
                                        ? snap.syncState.connected
                                            ? `Synced (${snap.syncState.deviceCount || 1})`
                                            : "Reconnecting..."
                                        : "Not Linked"
                                }
                                connected={snap.syncState.paired && snap.syncState.connected}
                            />
                        </View>

                        {!snap.syncState.paired ? (
                            <View style={{ gap: 6 }}>
                                <ExtButton
                                    variant="primary"
                                    text="Generate Sync Code"
                                    disabled={syncBusy}
                                    paddingVertical={7}
                                    fontSize={11}
                                    onPress={() => void handleGenerateSyncCode()}
                                />
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                    <View style={{ flex: 1 }}>
                                        <TextInput
                                            placeholder="Enter code (e.g. K7M9-X4P2-Q8WN)"
                                            value={syncJoinInput}
                                            clearable
                                            onClear={() => setSyncJoinInput("")}
                                            onChange={v => setSyncJoinInput(v.toUpperCase())}
                                        />
                                    </View>
                                    <ExtButton
                                        variant="secondary"
                                        text="Join"
                                        compact
                                        disabled={syncBusy}
                                        onPress={() => void handleJoinSyncCode()}
                                    />
                                </View>
                            </View>
                        ) : (
                            <View>
                                <View
                                    style={{
                                        flexDirection: "row",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        marginBottom: 6,
                                        paddingVertical: 6,
                                        paddingHorizontal: 8,
                                        backgroundColor: "#1e1f22",
                                        borderRadius: 4,
                                        borderWidth: 1,
                                        borderColor: "#3f4147",
                                        gap: 8
                                    }}
                                >
                                    <Text variant="text-xs/bold" style={{ color: "#ffffff", fontSize: 11, letterSpacing: 0.8 }}>
                                        {snap.syncState.code}
                                    </Text>
                                    <ExtButton
                                        variant="secondary"
                                        text="Copy"
                                        compact
                                        onPress={() => {
                                            if (!snap.syncState.code) return;
                                            try {
                                                Clipboard.setString(snap.syncState.code);
                                                showStatus(`Copied Sync Code: ${snap.syncState.code}`, "success");
                                            } catch {
                                                showStatus(`Sync Code: ${snap.syncState.code}`, "info");
                                            }
                                        }}
                                    />
                                </View>
                                <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 10, marginBottom: 4 }}>
                                    {snap.syncState.connected
                                        ? snap.syncState.devices.length > 0
                                            ? `Connected devices: ${snap.syncState.devices.map(d => d.label).join(", ")}`
                                            : "Connected to Multi-Device Sync room."
                                        : "Waiting for Sync room connection..."}
                                </Text>
                                <Text variant="text-xs/normal" style={{ color: "#f0b232", fontSize: 10, marginBottom: 6 }}>
                                    Tip: Avoid active simultaneous swaps across Desktop Browser & Mobile, as Discord may force-logout cross-platform tokens.
                                </Text>
                                <View style={{ flexDirection: "row", gap: 6 }}>
                                    <ExtButton
                                        variant="secondary"
                                        text="Disconnect"
                                        grow
                                        disabled={syncBusy}
                                        paddingVertical={6}
                                        fontSize={11}
                                        onPress={() => void handleDisconnectSync(false)}
                                    />
                                    <ExtButton
                                        variant="danger"
                                        text="Revoke"
                                        grow
                                        disabled={syncBusy}
                                        paddingVertical={6}
                                        fontSize={11}
                                        onPress={() => void handleDisconnectSync(true)}
                                    />
                                </View>
                            </View>
                        )}
                    </View>

                    <View style={{ borderTopWidth: 1, borderTopColor: "#3f4147", marginVertical: 10 }} />

                    <View style={{ marginBottom: 10 }}>
                        <Text variant="text-xs/semibold" style={{ color: "#b5bac1", fontSize: 11, marginBottom: 5 }}>
                            Blocked Request Users
                        </Text>
                        <View style={{ backgroundColor: "#2b2d31", borderRadius: 6, padding: 6, gap: 6, maxHeight: 180 }}>
                            {blockedRequestUsers.length === 0 ? (
                                <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 11, textAlign: "center", padding: 12 }}>
                                    No users blocked.
                                </Text>
                            ) : blockedRequestUsers.map(user => (
                                <View key={user.userId} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, backgroundColor: "#1e1f22", borderWidth: 1, borderColor: "#3f4147", borderRadius: 6, padding: 8 }}>
                                    <View style={{ flex: 1 }}>
                                        <Text variant="text-xs/semibold" style={{ color: "#ffffff", fontSize: 12 }}>{user.name}</Text>
                                        <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 10 }}>{user.userId}</Text>
                                    </View>
                                    <ExtButton
                                        variant="secondary"
                                        text="Unblock"
                                        compact
                                        onPress={() => void handleUnblockRequestUser(user.userId, user.name)}
                                    />
                                </View>
                            ))}
                        </View>
                    </View>

                    {/* Incoming Requests */}
                    <View style={{ marginBottom: 10 }}>
                        <Text variant="text-xs/semibold" style={{ color: "#b5bac1", fontSize: 11, marginBottom: 5 }}>
                            Incoming Requests
                        </Text>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, paddingVertical: 4 }}>
                            <View style={{ flex: 1 }}>
                                <Text variant="text-xs/semibold" style={{ color: "#ffffff", fontSize: 12, marginBottom: 2 }}>
                                    Auto-Accept Swap
                                </Text>
                                <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 10 }}>
                                    Automatically accept Swap requests without confirmation.
                                </Text>
                            </View>
                            <PillToggle
                                checked={policy.autoAcceptSwap}
                                onToggle={next => {
                                    if (next) {
                                        openEnableAutoAcceptConfirm("swap");
                                    } else {
                                        void applyAutoPolicy({ autoAcceptSwap: false });
                                    }
                                }}
                            />
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, paddingVertical: 4 }}>
                            <View style={{ flex: 1 }}>
                                <Text variant="text-xs/semibold" style={{ color: "#ffffff", fontSize: 12, marginBottom: 2 }}>
                                    Auto-Accept Possess
                                </Text>
                                <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 10 }}>
                                    Automatically accept Possess requests and invites without confirmation.
                                </Text>
                            </View>
                            <PillToggle
                                checked={policy.autoAcceptPossess}
                                onToggle={next => {
                                    if (next) {
                                        openEnableAutoAcceptConfirm("possess");
                                    } else {
                                        void applyAutoPolicy({ autoAcceptPossess: false });
                                    }
                                }}
                            />
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, paddingVertical: 4 }}>
                            <View style={{ flex: 1 }}>
                                <Text variant="text-xs/semibold" style={{ color: "#ffffff", fontSize: 12, marginBottom: 2 }}>
                                    Auto-Reject Requests
                                </Text>
                                <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 10 }}>
                                    Automatically decline all incoming requests immediately.
                                </Text>
                            </View>
                            <PillToggle
                                checked={policy.autoReject}
                                warn
                                onToggle={next => {
                                    void applyAutoPolicy({
                                        autoReject: next
                                    });
                                }}
                            />
                        </View>
                    </View>

                    {/* Footer */}
                    <View style={{ flexDirection: "row", gap: 8 }}>
                        <ExtButton
                            variant="secondary"
                            text="Reset"
                            compact
                            disabled={settingsBusy}
                            onPress={() => void handleSaveWorkerUrl(true)}
                        />
                        <ExtButton
                            variant="secondary"
                            text="Close"
                            grow
                            disabled={settingsBusy}
                            paddingVertical={8}
                            fontSize={12}
                            onPress={() => setSettingsOpen(false)}
                        />
                        <ExtButton
                            variant="primary"
                            text="Save URL"
                            grow
                            disabled={settingsBusy}
                            paddingVertical={8}
                            fontSize={12}
                            onPress={() => void handleSaveWorkerUrl(false)}
                        />
                    </View>
                    <ExtButton
                        variant={targetIsBlocked ? "secondary" : "danger"}
                        text={targetIsBlocked ? "Blocked" : "Block Request"}
                        disabled={!/^\d{15,22}$/.test(targetId) || targetId === myUserId || targetIsBlocked || busyAction}
                        onPress={() => void blockTargetRequestUser()}
                    />
                </View>
            ) : (
                /* Main Extension-Matching Dashboard */
                <View>
                    {/* Header */}
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                        <Text variant="text-md/bold" style={{ color: "#ffffff", fontSize: 14 }}>
                            Discord Swap
                        </Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Pressable
                                onPress={handleOpenSettings}
                                style={{
                                    backgroundColor: "#2b2d31",
                                    borderColor: "#3f4147",
                                    borderWidth: 1,
                                    borderRadius: 4,
                                    width: 24,
                                    height: 22,
                                    alignItems: "center",
                                    justifyContent: "center"
                                }}
                            >
                                <Text variant="text-xs/normal" style={{ color: "#b5bac1", fontSize: 13, lineHeight: 14 }}>
                                    ⚙
                                </Text>
                            </Pressable>
                            <Pressable onPress={() => !snap.inboxConnected && transport.reconnectInboxNow()}>
                                <StatusBadge
                                    text={snap.inboxConnected ? "Connected" : "Offline"}
                                    connected={snap.inboxConnected}
                                />
                            </Pressable>
                        </View>
                    </View>

                    {/* Policy Banner */}
                    {(policy.autoAcceptSwap || policy.autoAcceptPossess || policy.autoReject) && (
                        <Pressable
                            onPress={handleOpenSettings}
                            style={{
                                backgroundColor: "#2b2d31",
                                borderWidth: 1,
                                borderColor: policy.autoReject ? "#da373c" : "#f0b232",
                                borderRadius: 6,
                                paddingVertical: 6,
                                paddingHorizontal: 10,
                                marginBottom: 10
                            }}
                        >
                            <Text
                                variant="text-xs/semibold"
                                style={{ color: policy.autoReject ? "#ff7b7f" : "#f0b232", fontSize: 11 }}
                            >
                                {policy.autoReject
                                    ? "Auto-Reject is ON — Incoming requests decline automatically (Click to change)"
                                    : policy.autoAcceptSwap && policy.autoAcceptPossess
                                        ? "Auto-Accept is ON for Swap and Possess (Click to change)"
                                        : policy.autoAcceptSwap
                                            ? "Auto-Accept Swap is ON (Click to change)"
                                            : "Auto-Accept Possess is ON (Click to change)"}
                            </Text>
                        </Pressable>
                    )}

                    {/* Pending Incoming Request Banner */}
                    {snap.pendingIncomingList.map(req => (
                        <View
                            key={req.reqId}
                            style={{
                                backgroundColor: "#2b2d31",
                                borderWidth: 1,
                                borderColor: "#5865f2",
                                borderRadius: 6,
                                paddingVertical: 8,
                                paddingHorizontal: 10,
                                marginBottom: 10,
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8
                            }}
                        >
                            <Text variant="text-xs/semibold" style={{ color: "#ffffff", fontSize: 11, flex: 1 }}>
                                Incoming {MODE_COPY[req.mode].noun} from {req.fromName} (
                                {Math.max(0, Math.ceil((req.expiresAt - now) / 1000))}s)
                            </Text>
                            <ExtButton
                                variant="primary"
                                text="Review"
                                compact
                                onPress={() => openIncomingSwapAlert(transport, req)}
                            />
                        </View>
                    ))}

                    {/* 3 Navigation Tabs */}
                    <View
                        style={{
                            flexDirection: "row",
                            gap: 6,
                            backgroundColor: "#2b2d31",
                            padding: 4,
                            borderRadius: 6,
                            marginBottom: 10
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
                                <Pressable
                                    key={item.id}
                                    onPress={() => handleSelectTab(item.id)}
                                    style={{
                                        flex: 1,
                                        borderRadius: 4,
                                        paddingVertical: 6,
                                        paddingHorizontal: 8,
                                        backgroundColor: active ? "#5865f2" : "transparent",
                                        alignItems: "center",
                                        justifyContent: "center"
                                    }}
                                >
                                    <Text
                                        variant="text-xs/semibold"
                                        numberOfLines={1}
                                        style={{ color: active ? "#ffffff" : "#949ba4", fontSize: 11 }}
                                    >
                                        {item.label}
                                    </Text>
                                </Pressable>
                            );
                        })}
                    </View>

                    {/* Lock / Cooldown Banner */}
                    {lockActive && lockRecord && (
                        <View
                            style={{
                                backgroundColor: "#2b2d31",
                                borderWidth: 1,
                                borderColor: locked ? "#da373c" : "#f0b232",
                                borderRadius: 6,
                                padding: 10,
                                marginBottom: 10
                            }}
                        >
                            <Text variant="text-xs/bold" style={{ color: "#ffffff", fontSize: 12, marginBottom: 4 }}>
                                {locked
                                    ? `Timed Lockout Active — ${formatDurationPadded(lockRecord.lockedUntil - now)}`
                                    : `Cooldown Active — ${formatDurationPadded(lockRecord.lockedUntil - now)}`}
                            </Text>
                            <Text
                                variant="text-xs/normal"
                                style={{ color: "#b5bac1", fontSize: 11, marginBottom: locked ? 8 : 0 }}
                            >
                                {locked
                                    ? "Outgoing requests and Discord Switch Accounts are locked until the timer ends or you Force Stop."
                                    : "Returned to your normal session. Outgoing requests stay disabled until the timer ends (you can still Accept/Decline incoming requests)."}
                            </Text>
                            {locked && (
                                <ExtButton variant="danger" text="Force Stop" onPress={openForceStopModal} />
                            )}
                        </View>
                    )}

                    {/* Go Back Row */}
                    {snap.possessState.isOwner && (
                        <View
                            style={{
                                backgroundColor: "#2b2d31",
                                borderWidth: 1,
                                borderColor: "#3f4147",
                                borderRadius: 6,
                                padding: 8,
                                marginBottom: 10,
                                gap: 6
                            }}
                        >
                            <Text variant="text-xs/normal" style={{ color: "#b5bac1", fontSize: 11 }}>
                                Using your session: {snap.possessState.connected ? snap.possessState.count : "…"}
                            </Text>
                            <ExtButton
                                variant="danger"
                                text="Panic: Back all"
                                disabled={!snap.possessState.connected || snap.possessState.count === 0 || busyAction}
                                onPress={openPossessPanicModal}
                            />
                        </View>
                    )}
                    {hasCustomTokens && !locked && (
                        <View style={{ flexDirection: "row", gap: 8, marginBottom: 10 }}>
                            <ExtButton
                                variant="secondary"
                                text="Back (Previous)"
                                grow
                                paddingVertical={9}
                                fontSize={12}
                                onPress={() => void handleGoBack("previous")}
                            />
                            <ExtButton
                                variant="secondary"
                                text="Back (Original)"
                                grow
                                paddingVertical={9}
                                fontSize={12}
                                onPress={() => void handleGoBack("original")}
                            />
                        </View>
                    )}

                    {/* Timed Lockout Selector */}
                    {showTimerSection && (
                        <View style={{ backgroundColor: "#2b2d31", borderRadius: 6, paddingVertical: 8, paddingHorizontal: 10, marginBottom: 10 }}>
                            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                                <Text variant="text-xs/normal" style={{ color: "#b5bac1", fontSize: 11 }}>
                                    Timed Lockout
                                </Text>
                                <Pressable
                                    onPress={() => setTimerPickerOpen(v => !v)}
                                    style={{
                                        backgroundColor: "#1e1f22",
                                        borderWidth: 1,
                                        borderColor: "#3f4147",
                                        borderRadius: 4,
                                        paddingVertical: 4,
                                        paddingHorizontal: 8,
                                        minWidth: 145,
                                        flexDirection: "row",
                                        alignItems: "center",
                                        justifyContent: "space-between"
                                    }}
                                >
                                    <Text variant="text-xs/normal" style={{ color: "#dbdee1", fontSize: 11 }}>
                                        {selectedTimerLabel}
                                    </Text>
                                    <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 10, marginLeft: 6 }}>
                                        {timerPickerOpen ? "▲" : "▼"}
                                    </Text>
                                </Pressable>
                            </View>

                            {timerPickerOpen && (
                                <View
                                    style={{
                                        marginTop: 8,
                                        backgroundColor: "#1e1f22",
                                        borderWidth: 1,
                                        borderColor: "#3f4147",
                                        borderRadius: 4,
                                        overflow: "hidden"
                                    }}
                                >
                                    {LOCK_SELECT_OPTIONS.map(opt => {
                                        const selected = opt.value === lockSelectVal;
                                        return (
                                            <Pressable
                                                key={opt.value}
                                                onPress={() => {
                                                    setLockSelectVal(opt.value);
                                                    setTimerPickerOpen(false);
                                                }}
                                                style={{
                                                    paddingVertical: 7,
                                                    paddingHorizontal: 10,
                                                    backgroundColor: selected ? "#5865f2" : "transparent"
                                                }}
                                            >
                                                <Text
                                                    variant="text-xs/normal"
                                                    style={{ color: selected ? "#ffffff" : "#dbdee1", fontSize: 11 }}
                                                >
                                                    {opt.label}
                                                </Text>
                                            </Pressable>
                                        );
                                    })}
                                </View>
                            )}

                            {lockSelectVal === "custom" && (
                                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 8 }}>
                                    <Text variant="text-xs/normal" style={{ color: "#b5bac1", fontSize: 11 }}>
                                        Minutes (1-1440)
                                    </Text>
                                    <View style={{ width: 110 }}>
                                        <TextInput
                                            placeholder="10"
                                            value={customMinutes}
                                            onChange={v => setCustomMinutes(v.replace(/[^0-9]/g, ""))}
                                        />
                                    </View>
                                </View>
                            )}
                        </View>
                    )}

                    {/* Panel 1: 1-on-1 */}
                    {activeTab === "one" && (
                        <View>
                            <View style={{ backgroundColor: "#2b2d31", paddingVertical: 8, paddingHorizontal: 10, borderRadius: 6, marginBottom: 10 }}>
                                <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 11 }}>
                                    {targetBoxText}
                                </Text>
                            </View>

                            {snap.outgoingRequest ? (
                                <View style={{ backgroundColor: "#2b2d31", borderWidth: 1, borderColor: "#5865f2", borderRadius: 6, padding: 10, gap: 8 }}>
                                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                        <Text variant="text-xs/semibold" style={{ color: "#ffffff", fontSize: 12 }}>
                                            Waiting for {snap.outgoingRequest.targetName}...
                                        </Text>
                                        <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 11 }}>
                                            {Math.max(0, Math.ceil((snap.outgoingRequest.expiresAt - now) / 1000))}s
                                        </Text>
                                    </View>
                                    <ExtButton
                                        variant="danger"
                                        text="Cancel Request"
                                        onPress={() => transport.cancelOutgoingRequest()}
                                    />
                                </View>
                            ) : (
                                <View style={{ gap: 8 }}>
                                    <ExtButton
                                        variant="primary"
                                        text="Request Swap"
                                        disabled={actionDisabled}
                                        onPress={() => openRequestConfirmModal("swap")}
                                    />
                                    <View style={{ flexDirection: "row", gap: 8 }}>
                                        <ExtButton
                                            variant="possessReq"
                                            text="Request Possess"
                                            grow
                                            disabled={actionDisabled}
                                            paddingVertical={9}
                                            fontSize={12}
                                            onPress={() => openRequestConfirmModal("possess")}
                                        />
                                        <ExtButton
                                            variant="possessInv"
                                            text="Invite Possess"
                                            grow
                                            disabled={actionDisabled}
                                            paddingVertical={9}
                                            fontSize={12}
                                            onPress={() => openRequestConfirmModal("possess_invite")}
                                        />
                                    </View>
                                </View>
                            )}
                        </View>
                    )}

                    {/* Panel 2: Online Users */}
                    {activeTab === "online" && (
                        <View>
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 8 }}>
                                <View style={{ flex: 1 }}>
                                    <TextInput
                                        placeholder="Search name or User ID..."
                                        value={onlineSearch}
                                        clearable
                                        onClear={() => setOnlineSearch("")}
                                        onChange={setOnlineSearch}
                                    />
                                </View>
                                <ExtButton
                                    variant="secondary"
                                    text="↻"
                                    compact
                                    disabled={refreshingOnline}
                                    onPress={() => void refreshOnlineDirectory(false)}
                                />
                            </View>

                            <View style={{ backgroundColor: "#2b2d31", borderRadius: 6, padding: 6, gap: 6 }}>
                                {onlineError ? (
                                    <Text variant="text-xs/normal" style={{ color: "#ff7b7f", fontSize: 11, textAlign: "center", padding: 12 }}>
                                        {onlineError}
                                    </Text>
                                ) : !onlineLoaded ? (
                                    <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 11, textAlign: "center", padding: 12 }}>
                                        Loading online users...
                                    </Text>
                                ) : filteredOnlineUsers.length === 0 ? (
                                    <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 11, textAlign: "center", padding: 12 }}>
                                        {otherOnlineUsers.length === 0
                                            ? "No other users are online right now."
                                            : "No online users match your search."}
                                    </Text>
                                ) : (
                                    filteredOnlineUsers.map(u => {
                                        const isOpening = openingDmUserId === u.userId;
                                        return (
                                            <View
                                                key={u.userId}
                                                style={{
                                                    flexDirection: "row",
                                                    alignItems: "center",
                                                    justifyContent: "space-between",
                                                    gap: 8,
                                                    backgroundColor: "#1e1f22",
                                                    borderWidth: 1,
                                                    borderColor: "#3f4147",
                                                    borderRadius: 6,
                                                    paddingVertical: 7,
                                                    paddingHorizontal: 8
                                                }}
                                            >
                                                <View style={{ flex: 1 }}>
                                                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                                        <View
                                                            style={{
                                                                width: 7,
                                                                height: 7,
                                                                borderRadius: 4,
                                                                backgroundColor: "#23a55a"
                                                            }}
                                                        />
                                                        <Text variant="text-xs/semibold" numberOfLines={1} style={{ color: "#ffffff", fontSize: 12, flex: 1 }}>
                                                            {u.name || "Discord User"}
                                                        </Text>
                                                    </View>
                                                    <Text variant="text-xs/normal" numberOfLines={1} style={{ color: "#949ba4", fontSize: 10, marginTop: 2 }}>
                                                        {u.userId}
                                                    </Text>
                                                </View>
                                                <ExtButton
                                                    variant="primary"
                                                    text={isOpening ? "Opening..." : "Open DM"}
                                                    compact
                                                    disabled={Boolean(openingDmUserId)}
                                                    onPress={() => void handleOpenDmFromOnline(u)}
                                                />
                                            </View>
                                        );
                                    })
                                )}
                            </View>

                            <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 11, marginTop: 6 }}>
                                {myUserId && snap.inboxConnected
                                    ? `You are visible online as ${myName || myUserId}.`
                                    : myUserId
                                      ? "Inbox disconnected. Check connection or Worker URL."
                                      : "Open a logged-in Discord session to appear in the online list."}
                            </Text>
                        </View>
                    )}

                    {/* Panel 3: Group Swap */}
                    {activeTab === "group" &&
                        (!snap.groupState.connected ? (
                            <View>
                                <ExtButton
                                    variant="primary"
                                    text="Create Group Room"
                                    disabled={lockActive || !myUserId || busyAction}
                                    onPress={() => void handleCreateRoom()}
                                />
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 8 }}>
                                    <View style={{ flex: 1 }}>
                                        <TextInput
                                            placeholder="Room code (e.g. A7K9M2)"
                                            value={joinCodeInput}
                                            clearable
                                            onClear={() => setJoinCodeInput("")}
                                            onChange={v => setJoinCodeInput(v.toUpperCase())}
                                        />
                                    </View>
                                    <ExtButton
                                        variant="secondary"
                                        text="Join"
                                        compact
                                        disabled={lockActive || !myUserId || busyAction}
                                        onPress={() => void handleJoinRoom()}
                                    />
                                </View>
                                <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 11, marginTop: 6 }}>
                                    Joining a room lets the host randomly swap Discord sessions among all members in the room.
                                </Text>
                            </View>
                        ) : (
                            <View>
                                <View
                                    style={{
                                        flexDirection: "row",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        backgroundColor: "#2b2d31",
                                        borderRadius: 6,
                                        paddingVertical: 8,
                                        paddingHorizontal: 10,
                                        marginBottom: 8
                                    }}
                                >
                                    <Text variant="text-xs/semibold" style={{ color: "#dbdee1", fontSize: 12 }}>
                                        Room:{" "}
                                        <Text variant="text-xs/bold" style={{ color: "#ffffff", letterSpacing: 0.8 }}>
                                            {snap.groupState.roomCode}
                                        </Text>
                                    </Text>
                                    <ExtButton
                                        variant="secondary"
                                        text="Copy"
                                        compact
                                        onPress={() => {
                                            const code = snap.groupState.roomCode;
                                            if (!code) return;
                                            try {
                                                Clipboard.setString(code);
                                                showStatus(`Copied room code ${code}.`, "success");
                                            } catch {
                                                showStatus(`Room code: ${code}`, "info");
                                            }
                                        }}
                                    />
                                </View>

                                <View style={{ backgroundColor: "#2b2d31", borderRadius: 6, paddingVertical: 8, paddingHorizontal: 10, marginBottom: 10 }}>
                                    <Text variant="text-xs/semibold" style={{ color: "#949ba4", fontSize: 11, marginBottom: 6 }}>
                                        Members ({snap.groupState.members.length})
                                    </Text>
                                    {snap.groupState.members.map(m => {
                                        const tags: string[] = [];
                                        if (m.isHost) tags.push("Host");
                                        if (myUserId && String(m.userId) === String(myUserId)) tags.push("You");
                                        return (
                                            <View
                                                key={m.userId}
                                                style={{
                                                    flexDirection: "row",
                                                    alignItems: "center",
                                                    justifyContent: "space-between",
                                                    paddingVertical: 2,
                                                    gap: 6
                                                }}
                                            >
                                                <Text variant="text-xs/normal" style={{ color: "#dbdee1", fontSize: 12 }}>
                                                    {m.name || "Discord User"}
                                                </Text>
                                                <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 10 }}>
                                                    {tags.join(" • ")}
                                                </Text>
                                            </View>
                                        );
                                    })}
                                </View>

                                <View style={{ gap: 8 }}>
                                    {snap.groupState.isHost ? (
                                        <ExtButton
                                            variant="primary"
                                            text="Start Random Swap"
                                            disabled={lockActive || busyAction || snap.groupState.members.length < 2}
                                            onPress={openGroupStartModal}
                                        />
                                    ) : (
                                        <Text variant="text-xs/normal" style={{ color: "#949ba4", fontSize: 11 }}>
                                            Waiting for host to start random swap...
                                        </Text>
                                    )}
                                    <ExtButton
                                        variant="secondary"
                                        text="Leave Room"
                                        onPress={() => {
                                            transport.leaveGroupRoom();
                                            showStatus("Left the group room.", "info");
                                        }}
                                    />
                                </View>
                            </View>
                        ))}

                    {/* Status Message Banner matching extension #statusMsg */}
                    {statusState && (
                        <View style={{ marginTop: 10, padding: 8, borderRadius: 6, backgroundColor: "#2b2d31" }}>
                            <Text
                                variant="text-xs/normal"
                                style={{
                                    fontSize: 11,
                                    color:
                                        statusState.variant === "success"
                                            ? "#57f287"
                                            : statusState.variant === "error"
                                              ? "#ff7b7f"
                                              : "#dbdee1"
                                }}
                            >
                                {statusState.text}
                            </Text>
                        </View>
                    )}
                </View>
            )}
        </ScrollView>
    );
}

export function DiscordSwapPage({ transport }: { transport: ValencedSwapTransport }) {
    return (
        <Page>
            <DiscordSwapDashboard transport={transport} />
        </Page>
    );
}
