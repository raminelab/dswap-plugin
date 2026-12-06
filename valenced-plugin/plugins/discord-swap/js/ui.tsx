import Page from "@valenced/components/Page";
import { AlertActionCreators } from "@valenced/discord/actions";
import { Design } from "@valenced/discord/design";
import { Clipboard } from "@valenced/externals/react-native-clipboard";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import {
    detectCurrentDmTarget,
    getActiveIdentity,
    getIncomingPolicy,
    getLockRecord,
    getSavedSessionCount,
    getWorkerUrl,
    hasSavedCustomSessions,
    isCooldownActive,
    isSessionLocked,
    openOrCreateDmChannel,
    setIncomingPolicy,
    setWorkerUrl,
    showToast
} from "./storage";
import type { ValencedSwapTransport } from "./transport";
import {
    clampLockMinutes,
    DEFAULT_WORKER_URL,
    formatRemainingTime,
    generateRoomCode,
    type IncomingSwapRequest,
    LOCK_PRESETS,
    MODE_COPY,
    type OnlineDirectoryUser,
    type SwapMode
} from "./types";

const { AlertActionButton, AlertModal, Button, Card, Stack, TableRowGroup, TableSwitchRow, Text, TextInput } =
    Design;

const SECTION_CARD_STYLE = {
    padding: 14,
    borderRadius: 12,
    backgroundColor: "#232428",
    borderColor: "#35373c",
    borderWidth: 1
};

function SectionCard({ children, accentBorder }: { children: ReactNode; accentBorder?: string }) {
    return (
        <Card
            border="normal"
            variant="secondary"
            style={accentBorder ? { ...SECTION_CARD_STYLE, borderColor: accentBorder } : SECTION_CARD_STYLE}
        >
            <Stack spacing={10}>{children}</Stack>
        </Card>
    );
}

function StatusPill({
    text,
    tone
}: {
    text: string;
    tone: "green" | "red" | "amber" | "blurple" | "muted";
}) {
    const palette =
        tone === "green"
            ? { bg: "rgba(35, 165, 90, 0.20)", fg: "#3ba55d" }
            : tone === "red"
              ? { bg: "rgba(242, 63, 67, 0.20)", fg: "#f23f43" }
              : tone === "amber"
                ? { bg: "rgba(240, 178, 50, 0.20)", fg: "#f0b232" }
                : tone === "blurple"
                  ? { bg: "rgba(88, 101, 242, 0.24)", fg: "#949cf7" }
                  : { bg: "rgba(181, 186, 193, 0.14)", fg: "#b5bac1" };
    return (
        <View
            style={{
                backgroundColor: palette.bg,
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 999
            }}
        >
            <Text variant="text-xs/semibold" style={{ color: palette.fg }}>
                {text}
            </Text>
        </View>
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
        const timer = setInterval(() => {
            const left = Math.max(0, request.expiresAt - Date.now());
            setRemainingMs(left);
            if (left <= 0) {
                clearInterval(timer);
                AlertActionCreators.dismissAlert(alertKey);
            }
        }, 250);
        return () => clearInterval(timer);
    }, [request.expiresAt, alertKey]);

    const copy = MODE_COPY[request.mode];
    const lockLine =
        request.lockMinutes > 0
            ? `Timed Lockout: ${request.lockMinutes}m (locks Switch Accounts & Log Out until timer ends or Force Stop).`
            : "Timer: No Timer (you can return anytime).";

    const handleAccept = async () => {
        if (busy) return;
        setBusy(true);
        try {
            await transport.acceptIncomingRequest(request.reqId);
            AlertActionCreators.dismissAlert(alertKey);
        } catch (err) {
            showToast((err as Error)?.message || "Failed to accept request.", "failure");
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
            title={`${copy.noun} (${Math.ceil(remainingMs / 1000)}s)`}
            content={copy.incomingTitle(request.fromName)}
            extraContent={
                <Stack spacing={8}>
                    <Text variant="text-sm/normal" style={{ color: "#b5bac1" }}>
                        {copy.incomingDesc(request.fromName)}
                    </Text>
                    <Text variant="text-xs/semibold" style={{ color: "#f0b232" }}>
                        {lockLine}
                    </Text>
                </Stack>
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
            // Dismiss callback intentionally keeps pending request reachable if closed accidentally before timeout.
        },
        { dismissable: true }
    );
}

export function DiscordSwapDashboard({ transport }: { transport: ValencedSwapTransport }) {
    const [, setTick] = useState(0);
    const [tab, setTab] = useState<"solo" | "online" | "group" | "settings">("solo");

    const detected = useMemo(() => detectCurrentDmTarget(), []);
    const [targetId, setTargetId] = useState<string>(detected?.userId || "");
    const [targetName, setTargetName] = useState<string>(detected?.name || "");
    const [partnerOnline, setPartnerOnline] = useState<boolean | null>(null);
    const [checkingOnline, setCheckingOnline] = useState(false);

    const [lockMinutes, setLockMinutes] = useState<number>(0);
    const [customMinutes, setCustomMinutes] = useState<string>("");
    const [joinCodeInput, setJoinCodeInput] = useState<string>("");
    const [busyAction, setBusyAction] = useState(false);

    const [onlineUsers, setOnlineUsers] = useState<OnlineDirectoryUser[]>([]);
    const [onlineLoaded, setOnlineLoaded] = useState(false);
    const [onlineError, setOnlineError] = useState<string | null>(null);
    const [onlineSearch, setOnlineSearch] = useState("");
    const [openingDmUserId, setOpeningDmUserId] = useState<string | null>(null);

    const [workerInput, setWorkerInput] = useState(() => getWorkerUrl());
    const [syncJoinInput, setSyncJoinInput] = useState("");
    const [syncBusy, setSyncBusy] = useState(false);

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
    const hasCustomTokens = hasSavedCustomSessions();
    const savedCount = getSavedSessionCount();
    const lockRecord = getLockRecord();
    const policy = getIncomingPolicy();
    const now = Date.now();
    const locked = isSessionLocked(now);
    const cooldown = isCooldownActive(now);

    const refreshStatus = useCallback(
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

    const refreshOnlineDirectory = useCallback(async () => {
        setOnlineError(null);
        try {
            const users = await transport.fetchOnlineDirectory();
            setOnlineUsers(users);
            setOnlineLoaded(true);
        } catch (err) {
            setOnlineError((err as Error)?.message || "Failed to load online users.");
        }
    }, [transport]);

    useEffect(() => {
        if (tab === "online" && !onlineLoaded) {
            void refreshOnlineDirectory();
        }
    }, [tab, onlineLoaded, refreshOnlineDirectory]);

    useEffect(() => {
        if (detected?.userId) {
            setTargetId(detected.userId);
            setTargetName(detected.name);
            void refreshStatus(detected.userId);
        }
    }, [detected?.userId, detected?.name, refreshStatus]);

    const effectiveLockMinutes =
        customMinutes.trim() !== "" ? clampLockMinutes(customMinutes) : clampLockMinutes(lockMinutes);

    const handleUseCurrentDm = () => {
        const cur = detectCurrentDmTarget();
        if (!cur) {
            showToast("Open a 1-on-1 DM channel first to auto-detect partner.", "failure");
            return;
        }
        setTargetId(cur.userId);
        setTargetName(cur.name);
        void refreshStatus(cur.userId);
    };

    const handleSendSolo = (mode: SwapMode) => {
        if (busyAction) return;
        const cleanId = targetId.trim();
        if (!cleanId) {
            showToast("Open a DM or enter a Target User ID first.", "failure");
            return;
        }
        const partnerLabel = targetName.trim() || cleanId;
        const alertKey = `dswap-confirm-${Date.now()}`;
        const lockNote =
            effectiveLockMinutes > 0
                ? `Timed Lockout (${effectiveLockMinutes}m): outgoing requests and Switch Accounts will be locked.`
                : "No Timer: you can return anytime with Back (Previous) / Back (Original).";

        AlertActionCreators.openAlert(
            alertKey,
            <AlertModal
                title={`Confirm ${MODE_COPY[mode].label}`}
                content={MODE_COPY[mode].requestDesc(partnerLabel)}
                extraContent={
                    <Text variant="text-xs/normal" style={{ color: "#b5bac1" }}>
                        {lockNote}
                    </Text>
                }
                actions={
                    <>
                        <AlertActionButton
                            variant="primary"
                            text="Send Request"
                            onPress={() => {
                                AlertActionCreators.dismissAlert(alertKey);
                                setBusyAction(true);
                                void transport
                                    .sendSwapRequest({
                                        targetUserId: cleanId,
                                        targetName: partnerLabel,
                                        mode,
                                        lockMinutes: effectiveLockMinutes
                                    })
                                    .catch(err => {
                                        const msg = (err as Error)?.message || "Failed to send request.";
                                        transport.setBanner("error", msg);
                                        showToast(msg, "failure");
                                    })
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

    const handleOpenDmFromOnline = async (user: OnlineDirectoryUser) => {
        if (openingDmUserId) return;
        setOpeningDmUserId(user.userId);
        try {
            const res = await openOrCreateDmChannel(user.userId, user.name);
            setTargetId(res.targetUserId);
            setTargetName(res.targetName);
            setPartnerOnline(true);
            setTab("solo");
            showToast(`Opened DM with ${res.targetName}.`, "success");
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
            await transport.joinGroupRoom(generateRoomCode(), true);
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

    const handleSaveWorkerUrl = async () => {
        const trimmed = workerInput.trim();
        if (!trimmed) {
            showToast("Worker URL cannot be empty.", "failure");
            return;
        }
        await setWorkerUrl(trimmed);
        transport.reconnectInboxNow();
        transport.reconnectSyncNow();
        showToast("Worker URL updated! Reconnecting...", "success");
    };

    const handleResetWorkerUrl = async () => {
        setWorkerInput(DEFAULT_WORKER_URL);
        await setWorkerUrl(DEFAULT_WORKER_URL);
        transport.reconnectInboxNow();
        transport.reconnectSyncNow();
        showToast("Worker URL reset to default.", "success");
    };

    const handleCreateSyncCode = async () => {
        if (syncBusy) return;
        setSyncBusy(true);
        try {
            await transport.createSyncCode();
            showToast("Sync Code generated and connected!", "success");
        } catch (err) {
            showToast((err as Error)?.message || "Failed to generate Sync Code.", "failure");
        } finally {
            setSyncBusy(false);
        }
    };

    const handleJoinSyncCode = async () => {
        if (syncBusy) return;
        if (!syncJoinInput.trim()) {
            showToast("Enter a Sync Code first.", "failure");
            return;
        }
        setSyncBusy(true);
        try {
            await transport.joinSyncCode(syncJoinInput);
            setSyncJoinInput("");
            showToast("Linked to Sync Code!", "success");
        } catch (err) {
            showToast((err as Error)?.message || "Failed to join Sync Code.", "failure");
        } finally {
            setSyncBusy(false);
        }
    };

    const handleCopySyncCode = () => {
        const code = snap.syncState.code;
        if (!code) return;
        try {
            Clipboard.setString(code);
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
            showToast(revoke ? "Sync Code revoked." : "Disconnected from Sync Code.", "message");
        } catch (err) {
            showToast((err as Error)?.message || "Failed to update Sync state.", "failure");
        } finally {
            setSyncBusy(false);
        }
    };

    const handleCopyRoomCode = () => {
        const code = snap.groupState.roomCode;
        if (!code) return;
        try {
            Clipboard.setString(code);
            showToast(`Copied room code: ${code}`, "success");
        } catch {
            showToast(`Room Code: ${code}`, "message");
        }
    };

    const handleConfirmAutoAcceptAlert = () => {
        const alertKey = `dswap-autoaccept-${Date.now()}`;
        AlertActionCreators.openAlert(
            alertKey,
            <AlertModal
                title="Enable Auto-Accept?"
                content="Incoming Swap and Possess requests will be accepted automatically without asking for confirmation."
                actions={
                    <>
                        <AlertActionButton
                            variant="destructive"
                            text="Enable Auto-Accept"
                            onPress={() => {
                                AlertActionCreators.dismissAlert(alertKey);
                                void setIncomingPolicy({ autoAccept: true, autoReject: false }).then(() => {
                                    transport.emitChange();
                                    showToast("Auto-Accept enabled.", "success");
                                });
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

    const otherOnlineUsers = onlineUsers.filter(u => u.userId !== identity.userId);
    const filteredOnlineUsers = onlineSearch.trim()
        ? otherOnlineUsers.filter(
              u =>
                  u.name.toLowerCase().includes(onlineSearch.trim().toLowerCase()) ||
                  u.userId.includes(onlineSearch.trim())
          )
        : otherOnlineUsers;

    const isCustomWorkerUrl = workerInput.trim() !== "" && workerInput.trim() !== DEFAULT_WORKER_URL;

    return (
        <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ padding: 14, paddingBottom: 36 }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
        >
            <Stack spacing={12}>
                {/* Header & Active Session Summary */}
                <SectionCard>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
                            <Text variant="heading-md/bold" style={{ color: "#ffffff" }}>
                                Discord Swap
                            </Text>
                            <StatusPill text="v3.2.4" tone="blurple" />
                        </View>
                        <StatusPill
                            text={snap.inboxConnected ? "Inbox Ready" : "Connecting"}
                            tone={snap.inboxConnected ? "green" : "amber"}
                        />
                    </View>

                    <View
                        style={{
                            backgroundColor: "#1a1b1e",
                            borderRadius: 10,
                            padding: 10,
                            borderWidth: 1,
                            borderColor: "#2e3035",
                            gap: 4
                        }}
                    >
                        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                            <Text variant="eyebrow" style={{ color: "#949ba4" }}>
                                Active Account
                            </Text>
                            {hasCustomTokens && <StatusPill text={`${savedCount} in stack`} tone="blurple" />}
                        </View>
                        <Text variant="text-md/semibold" style={{ color: "#ffffff" }}>
                            {identity.name}
                        </Text>
                        <Text variant="text-xs/normal" style={{ color: "#949ba4" }}>
                            {identity.userId ? `User ID: ${identity.userId}` : "No active session"}
                        </Text>
                    </View>

                    {snap.syncState.paired && (
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                            <Text variant="text-xs/semibold" style={{ color: "#b5bac1" }}>
                                Multi-Device Sync
                            </Text>
                            <StatusPill
                                text={
                                    snap.syncState.connected
                                        ? `Synced (${snap.syncState.deviceCount})`
                                        : "Reconnecting..."
                                }
                                tone={snap.syncState.connected ? "green" : "amber"}
                            />
                        </View>
                    )}

                    {locked && lockRecord && (
                        <View
                            style={{
                                backgroundColor: "rgba(242, 63, 67, 0.14)",
                                borderRadius: 8,
                                padding: 8,
                                borderWidth: 1,
                                borderColor: "rgba(242, 63, 67, 0.4)"
                            }}
                        >
                            <Text variant="text-xs/semibold" style={{ color: "#f23f43" }}>
                                Timed Lockout active: {formatRemainingTime(lockRecord.lockedUntil - now)} left
                            </Text>
                        </View>
                    )}

                    {!locked && cooldown && lockRecord && (
                        <View
                            style={{
                                backgroundColor: "rgba(240, 178, 50, 0.14)",
                                borderRadius: 8,
                                padding: 8,
                                borderWidth: 1,
                                borderColor: "rgba(240, 178, 50, 0.4)"
                            }}
                        >
                            <Text variant="text-xs/semibold" style={{ color: "#f0b232" }}>
                                Cooldown active: {formatRemainingTime(lockRecord.lockedUntil - now)} left
                            </Text>
                        </View>
                    )}

                    {(hasCustomTokens || locked) && (
                        <Stack direction="horizontal" spacing={8}>
                            {!locked && hasCustomTokens && (
                                <>
                                    <Button
                                        grow
                                        size="sm"
                                        variant="primary"
                                        text="Back (Previous)"
                                        onPress={() =>
                                            void transport
                                                .performLocalGoBackPrevious()
                                                .then(r => !r.ok && r.error && showToast(r.error, "failure"))
                                        }
                                    />
                                    <Button
                                        grow
                                        size="sm"
                                        variant="secondary"
                                        text="Back (Original)"
                                        onPress={() =>
                                            void transport
                                                .performLocalGoBackOriginal()
                                                .then(r => !r.ok && r.error && showToast(r.error, "failure"))
                                        }
                                    />
                                </>
                            )}
                            {locked && (
                                <Button
                                    grow
                                    size="sm"
                                    variant="destructive"
                                    text="Force Stop & Return"
                                    onPress={() => void transport.performLocalForceStop()}
                                />
                            )}
                        </Stack>
                    )}
                </SectionCard>

                {/* Pending Incoming Alerts */}
                {snap.pendingIncomingList.map(req => (
                    <SectionCard key={req.reqId} accentBorder="#5865f2">
                        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                            <Text variant="text-sm/semibold" style={{ color: "#ffffff", flex: 1 }}>
                                Incoming {MODE_COPY[req.mode].noun} from {req.fromName}
                            </Text>
                            <StatusPill
                                text={`${Math.max(0, Math.ceil((req.expiresAt - now) / 1000))}s`}
                                tone="amber"
                            />
                        </View>
                        <Button
                            size="sm"
                            variant="primary"
                            text="Respond"
                            onPress={() => openIncomingSwapAlert(transport, req)}
                        />
                    </SectionCard>
                ))}

                {snap.banner && (
                    <View
                        style={{
                            backgroundColor:
                                snap.banner.kind === "error"
                                    ? "rgba(242, 63, 67, 0.14)"
                                    : snap.banner.kind === "success"
                                      ? "rgba(35, 165, 90, 0.14)"
                                      : "rgba(88, 101, 242, 0.14)",
                            borderRadius: 10,
                            padding: 10,
                            borderWidth: 1,
                            borderColor:
                                snap.banner.kind === "error"
                                    ? "rgba(242, 63, 67, 0.35)"
                                    : snap.banner.kind === "success"
                                      ? "rgba(35, 165, 90, 0.35)"
                                      : "rgba(88, 101, 242, 0.35)"
                        }}
                    >
                        <Text
                            variant="text-xs/semibold"
                            style={{
                                color:
                                    snap.banner.kind === "error"
                                        ? "#f23f43"
                                        : snap.banner.kind === "success"
                                          ? "#3ba55d"
                                          : "#f2f3f5"
                            }}
                        >
                            {snap.banner.text}
                        </Text>
                    </View>
                )}

                {/* Segmented Pill Navigation Bar */}
                <View
                    style={{
                        flexDirection: "row",
                        backgroundColor: "#1a1b1e",
                        borderRadius: 10,
                        padding: 4,
                        borderWidth: 1,
                        borderColor: "#313338",
                        gap: 4
                    }}
                >
                    {(
                        [
                            { id: "solo", label: "Solo" },
                            { id: "online", label: `Online (${otherOnlineUsers.length})` },
                            { id: "group", label: snap.groupState.roomCode ? "Group •" : "Group" },
                            { id: "settings", label: "Settings" }
                        ] as const
                    ).map(item => {
                        const active = tab === item.id;
                        return (
                            <Pressable
                                key={item.id}
                                onPress={() => setTab(item.id)}
                                style={{
                                    flex: 1,
                                    height: 34,
                                    borderRadius: 7,
                                    backgroundColor: active ? "#5865f2" : "transparent",
                                    justifyContent: "center",
                                    alignItems: "center",
                                    paddingHorizontal: 4
                                }}
                            >
                                <Text
                                    variant="text-xs/semibold"
                                    numberOfLines={1}
                                    style={{ color: active ? "#ffffff" : "#b5bac1" }}
                                >
                                    {item.label}
                                </Text>
                            </Pressable>
                        );
                    })}
                </View>

                {/* Solo Tab */}
                {tab === "solo" && (
                    <Stack spacing={12}>
                        <SectionCard>
                            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                <Text variant="eyebrow" style={{ color: "#ffffff" }}>
                                    Target Partner
                                </Text>
                                <StatusPill
                                    text={
                                        checkingOnline
                                            ? "Checking..."
                                            : partnerOnline === true
                                              ? "Online"
                                              : partnerOnline === false
                                                ? "Offline"
                                                : "Unknown"
                                    }
                                    tone={
                                        checkingOnline
                                            ? "amber"
                                            : partnerOnline === true
                                              ? "green"
                                              : partnerOnline === false
                                                ? "red"
                                                : "muted"
                                    }
                                />
                            </View>

                            <TextInput
                                label="Target User ID"
                                placeholder="Discord User ID (15-22 digits)"
                                value={targetId}
                                clearable
                                onClear={() => {
                                    setTargetId("");
                                    setPartnerOnline(null);
                                }}
                                onChange={val => {
                                    setTargetId(val);
                                    setPartnerOnline(null);
                                }}
                            />

                            <TextInput
                                label="Partner Label (Optional)"
                                placeholder="DisplayName (username)"
                                value={targetName}
                                clearable
                                onClear={() => setTargetName("")}
                                onChange={setTargetName}
                            />

                            <Stack direction="horizontal" spacing={8}>
                                <Button
                                    grow
                                    size="sm"
                                    variant="secondary"
                                    text="Detect Active DM"
                                    onPress={handleUseCurrentDm}
                                />
                                <Button
                                    grow
                                    size="sm"
                                    variant="secondary"
                                    text="Check Status"
                                    disabled={checkingOnline}
                                    onPress={() => void refreshStatus(targetId)}
                                />
                            </Stack>
                        </SectionCard>

                        <SectionCard>
                            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                <Text variant="eyebrow" style={{ color: "#ffffff" }}>
                                    Timed Lockout
                                </Text>
                                <StatusPill
                                    text={effectiveLockMinutes > 0 ? `${effectiveLockMinutes}m lock` : "No Timer"}
                                    tone={effectiveLockMinutes > 0 ? "amber" : "muted"}
                                />
                            </View>

                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                                {LOCK_PRESETS.map(p => {
                                    const active = customMinutes.trim() === "" && lockMinutes === p.minutes;
                                    return (
                                        <Pressable
                                            key={p.minutes}
                                            onPress={() => {
                                                setLockMinutes(p.minutes);
                                                setCustomMinutes("");
                                            }}
                                            style={{
                                                flexBasis: "31%",
                                                flexGrow: 1,
                                                height: 34,
                                                borderRadius: 8,
                                                backgroundColor: active ? "#5865f2" : "#1a1b1e",
                                                borderWidth: 1,
                                                borderColor: active ? "#5865f2" : "#35373c",
                                                justifyContent: "center",
                                                alignItems: "center"
                                            }}
                                        >
                                            <Text
                                                variant="text-xs/semibold"
                                                numberOfLines={1}
                                                style={{ color: active ? "#ffffff" : "#b5bac1" }}
                                            >
                                                {p.label}
                                            </Text>
                                        </Pressable>
                                    );
                                })}
                            </View>

                            <TextInput
                                label="Custom Minutes (1 - 1440)"
                                placeholder="Leave empty to use preset"
                                value={customMinutes}
                                clearable
                                onClear={() => setCustomMinutes("")}
                                onChange={setCustomMinutes}
                            />
                        </SectionCard>

                        {snap.outgoingRequest && (
                            <SectionCard accentBorder="#f0b232">
                                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                    <Text variant="text-sm/semibold" style={{ color: "#ffffff", flex: 1 }}>
                                        Waiting for {snap.outgoingRequest.targetName}
                                    </Text>
                                    <StatusPill
                                        text={`${Math.max(0, Math.ceil((snap.outgoingRequest.expiresAt - now) / 1000))}s`}
                                        tone="amber"
                                    />
                                </View>
                                <Button
                                    size="sm"
                                    variant="destructive"
                                    text="Cancel Request"
                                    onPress={() => transport.cancelOutgoingRequest()}
                                />
                            </SectionCard>
                        )}

                        <Stack spacing={8}>
                            <Button
                                variant="primary"
                                text="Request Swap"
                                disabled={busyAction || locked || cooldown}
                                onPress={() => handleSendSolo("swap")}
                            />
                            <Stack direction="horizontal" spacing={8}>
                                <Button
                                    grow
                                    variant="secondary"
                                    text="Request Possess"
                                    disabled={busyAction || locked || cooldown}
                                    onPress={() => handleSendSolo("possess")}
                                />
                                <Button
                                    grow
                                    variant="secondary"
                                    text="Invite Possess"
                                    disabled={busyAction || locked || cooldown}
                                    onPress={() => handleSendSolo("possess_invite")}
                                />
                            </Stack>
                        </Stack>
                    </Stack>
                )}

                {/* Online Tab */}
                {tab === "online" && (
                    <Stack spacing={12}>
                        <SectionCard>
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                                <View style={{ flex: 1 }}>
                                    <TextInput
                                        placeholder="Search DisplayName, username, or ID..."
                                        value={onlineSearch}
                                        clearable
                                        onClear={() => setOnlineSearch("")}
                                        onChange={setOnlineSearch}
                                    />
                                </View>
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    text="Refresh"
                                    onPress={() => void refreshOnlineDirectory()}
                                />
                            </View>

                            {onlineError ? (
                                <Text variant="text-sm/normal" style={{ color: "#f23f43" }}>
                                    {onlineError}
                                </Text>
                            ) : filteredOnlineUsers.length === 0 ? (
                                <Text variant="text-sm/normal" style={{ color: "#949ba4" }}>
                                    {otherOnlineUsers.length === 0
                                        ? "No other users are currently online on this Worker."
                                        : "No online users match your search."}
                                </Text>
                            ) : (
                                <Stack spacing={8}>
                                    <Text variant="eyebrow" style={{ color: "#b5bac1" }}>
                                        Connected Users ({filteredOnlineUsers.length})
                                    </Text>
                                    {filteredOnlineUsers.map(u => (
                                        <View
                                            key={u.userId}
                                            style={{
                                                flexDirection: "row",
                                                alignItems: "center",
                                                justifyContent: "space-between",
                                                backgroundColor: "#1a1b1e",
                                                borderRadius: 10,
                                                padding: 10,
                                                borderWidth: 1,
                                                borderColor: "#2e3035",
                                                gap: 8
                                            }}
                                        >
                                            <View style={{ flex: 1 }}>
                                                <Text variant="text-sm/semibold" numberOfLines={1} style={{ color: "#ffffff" }}>
                                                    {u.name || "Discord User"}
                                                </Text>
                                                <Text variant="text-xs/normal" numberOfLines={1} style={{ color: "#949ba4" }}>
                                                    {u.userId}
                                                </Text>
                                            </View>
                                            <Button
                                                size="sm"
                                                variant="primary"
                                                text={openingDmUserId === u.userId ? "Opening..." : "Open DM"}
                                                disabled={Boolean(openingDmUserId)}
                                                onPress={() => void handleOpenDmFromOnline(u)}
                                            />
                                        </View>
                                    ))}
                                </Stack>
                            )}
                        </SectionCard>
                    </Stack>
                )}

                {/* Group Tab */}
                {tab === "group" &&
                    (snap.groupState.roomCode ? (
                        <Stack spacing={12}>
                            <SectionCard>
                                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                    <View>
                                        <Text variant="eyebrow" style={{ color: "#949ba4" }}>
                                            Room Code
                                        </Text>
                                        <Text variant="heading-lg/bold" style={{ color: "#ffffff" }}>
                                            {snap.groupState.roomCode}
                                        </Text>
                                    </View>
                                    <Stack direction="horizontal" spacing={8}>
                                        <Button size="sm" variant="secondary" text="Copy" onPress={handleCopyRoomCode} />
                                        <Button
                                            size="sm"
                                            variant="destructive"
                                            text="Leave"
                                            onPress={() => transport.leaveGroupRoom()}
                                        />
                                    </Stack>
                                </View>

                                <View style={{ height: 1, backgroundColor: "#313338" }} />

                                <Text variant="eyebrow" style={{ color: "#b5bac1" }}>
                                    Members ({snap.groupState.members.length})
                                </Text>
                                <Stack spacing={6}>
                                    {snap.groupState.members.map(m => (
                                        <View
                                            key={m.userId}
                                            style={{
                                                flexDirection: "row",
                                                alignItems: "center",
                                                justifyContent: "space-between",
                                                backgroundColor: "#1a1b1e",
                                                borderRadius: 8,
                                                paddingHorizontal: 10,
                                                paddingVertical: 8
                                            }}
                                        >
                                            <Text variant="text-sm/semibold" style={{ color: "#f2f3f5" }}>
                                                {m.name}
                                            </Text>
                                            <View style={{ flexDirection: "row", gap: 6 }}>
                                                {m.isHost && <StatusPill text="Host" tone="blurple" />}
                                                {m.userId === identity.userId && <StatusPill text="You" tone="green" />}
                                            </View>
                                        </View>
                                    ))}
                                </Stack>
                            </SectionCard>

                            {snap.groupState.isHost && (
                                <Button
                                    variant="primary"
                                    text="Start Group Swap"
                                    disabled={busyAction || locked || cooldown || snap.groupState.members.length < 2}
                                    onPress={() => void handleStartGroup()}
                                />
                            )}
                        </Stack>
                    ) : (
                        <SectionCard>
                            <Text variant="eyebrow" style={{ color: "#ffffff" }}>
                                Group Swap Room
                            </Text>
                            <Text variant="text-xs/normal" style={{ color: "#949ba4" }}>
                                Create a room or join with a code to randomly swap Discord accounts among 2+ users.
                            </Text>
                            <Button
                                variant="primary"
                                text="Create Room"
                                disabled={busyAction || locked || cooldown}
                                onPress={() => void handleCreateRoom()}
                            />
                            <View style={{ height: 1, backgroundColor: "#313338", marginVertical: 2 }} />
                            <TextInput
                                label="Join Existing Room"
                                placeholder="Room code (e.g. K7M9X4)"
                                value={joinCodeInput}
                                clearable
                                onClear={() => setJoinCodeInput("")}
                                onChange={setJoinCodeInput}
                            />
                            <Button
                                variant="secondary"
                                text="Join Room"
                                disabled={busyAction || locked || cooldown || joinCodeInput.trim().length < 3}
                                onPress={() => void handleJoinRoom()}
                            />
                        </SectionCard>
                    ))}

                {/* Settings Tab */}
                {tab === "settings" && (
                    <Stack spacing={12}>
                        <SectionCard>
                            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                <Text variant="eyebrow" style={{ color: "#ffffff" }}>
                                    Server Connection
                                </Text>
                                <StatusPill
                                    text={isCustomWorkerUrl ? "Custom URL" : "Default"}
                                    tone={isCustomWorkerUrl ? "blurple" : "muted"}
                                />
                            </View>
                            <TextInput
                                label="Relay Worker URL (wss:// or https://)"
                                value={workerInput}
                                placeholder={DEFAULT_WORKER_URL}
                                onChange={setWorkerInput}
                            />
                            <Stack direction="horizontal" spacing={8}>
                                <Button
                                    grow
                                    size="sm"
                                    variant="primary"
                                    text="Save URL"
                                    onPress={() => void handleSaveWorkerUrl()}
                                />
                                <Button
                                    grow
                                    size="sm"
                                    variant="secondary"
                                    text="Reset Default"
                                    onPress={() => void handleResetWorkerUrl()}
                                />
                            </Stack>
                        </SectionCard>

                        <SectionCard>
                            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                <Text variant="eyebrow" style={{ color: "#ffffff" }}>
                                    Multi-Device Sync
                                </Text>
                                <StatusPill
                                    text={
                                        snap.syncState.paired
                                            ? snap.syncState.connected
                                                ? `Synced (${snap.syncState.deviceCount})`
                                                : "Reconnecting..."
                                            : "Not Linked"
                                    }
                                    tone={
                                        snap.syncState.paired
                                            ? snap.syncState.connected
                                                ? "green"
                                                : "amber"
                                            : "muted"
                                    }
                                />
                            </View>

                            <Text variant="text-xs/normal" style={{ color: "#949ba4" }}>
                                Pair Browser, Vencord Desktop, and Valenced Mobile with one Sync Code. Switching account via Discord Account Switcher outside Swap automatically disconnects Sync.
                            </Text>

                            {!snap.syncState.paired ? (
                                <Stack spacing={8}>
                                    <Button
                                        variant="primary"
                                        text={syncBusy ? "Working..." : "Generate Sync Code"}
                                        disabled={syncBusy}
                                        onPress={() => void handleCreateSyncCode()}
                                    />
                                    <View style={{ height: 1, backgroundColor: "#313338", marginVertical: 2 }} />
                                    <TextInput
                                        label="Join Existing Sync Code"
                                        placeholder="K7M9-X4P2-Q8WN"
                                        value={syncJoinInput}
                                        clearable
                                        onClear={() => setSyncJoinInput("")}
                                        onChange={setSyncJoinInput}
                                    />
                                    <Button
                                        variant="secondary"
                                        text="Join Sync Code"
                                        disabled={syncBusy || !syncJoinInput.trim()}
                                        onPress={() => void handleJoinSyncCode()}
                                    />
                                </Stack>
                            ) : (
                                <Stack spacing={8}>
                                    <View
                                        style={{
                                            backgroundColor: "#1a1b1e",
                                            borderRadius: 10,
                                            padding: 12,
                                            borderWidth: 1,
                                            borderColor: "#2e3035",
                                            gap: 4
                                        }}
                                    >
                                        <Text variant="eyebrow" style={{ color: "#949ba4" }}>
                                            Active Sync Code
                                        </Text>
                                        <Text variant="heading-md/bold" style={{ color: "#ffffff" }}>
                                            {snap.syncState.code}
                                        </Text>
                                        {snap.syncState.devices.length > 0 && (
                                            <Text variant="text-xs/normal" style={{ color: "#b5bac1" }}>
                                                Devices: {snap.syncState.devices.map(d => d.label).join(", ")}
                                            </Text>
                                        )}
                                        <Text variant="text-xs/normal" style={{ color: "#f0b232" }}>
                                            Tip: Avoid active simultaneous swaps across Desktop Browser & Mobile, as Discord may force-logout cross-platform tokens.
                                        </Text>
                                    </View>
                                    <Stack direction="horizontal" spacing={8}>
                                        <Button
                                            grow
                                            size="sm"
                                            variant="secondary"
                                            text="Copy Code"
                                            onPress={handleCopySyncCode}
                                        />
                                        <Button
                                            grow
                                            size="sm"
                                            variant="secondary"
                                            text="Disconnect"
                                            disabled={syncBusy}
                                            onPress={() => void handleDisconnectSync(false)}
                                        />
                                    </Stack>
                                    <Button
                                        size="sm"
                                        variant="destructive"
                                        text="Revoke Code"
                                        disabled={syncBusy}
                                        onPress={() => void handleDisconnectSync(true)}
                                    />
                                </Stack>
                            )}
                        </SectionCard>

                        <TableRowGroup title="Requests Policy">
                            <TableSwitchRow
                                label="Auto-Accept Requests"
                                subLabel="Automatically accept incoming Swap/Possess requests."
                                value={policy.autoAccept}
                                onValueChange={checked => {
                                    if (checked) {
                                        handleConfirmAutoAcceptAlert();
                                    } else {
                                        void setIncomingPolicy({ autoAccept: false }).then(() => {
                                            transport.emitChange();
                                            showToast("Auto-Accept disabled.", "message");
                                        });
                                    }
                                }}
                            />
                            <TableSwitchRow
                                label="Auto-Reject Requests"
                                subLabel="Automatically decline all incoming requests."
                                value={policy.autoReject}
                                onValueChange={checked => {
                                    void setIncomingPolicy({
                                        autoReject: checked,
                                        autoAccept: checked ? false : policy.autoAccept
                                    }).then(() => {
                                        transport.emitChange();
                                        showToast(checked ? "Auto-Reject enabled." : "Auto-Reject disabled.", "message");
                                    });
                                }}
                            />
                        </TableRowGroup>
                    </Stack>
                )}
            </Stack>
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
