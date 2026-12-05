import Page from "@valenced/components/Page";
import { ActionSheetActionCreators, AlertActionCreators } from "@valenced/discord/actions";
import { Design } from "@valenced/discord/design";
import { RootNavigationRef } from "@valenced/discord/modules/main_tabs_v2";
import { Clipboard } from "@valenced/externals/react-native-clipboard";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Dimensions, PanResponder, ScrollView, View } from "react-native";
import {
    detectCurrentDmTarget,
    getActiveIdentity,
    getIncomingPolicy,
    getLockRecord,
    getSavedSessionCount,
    getShowFloatingButton,
    getWorkerUrl,
    hasSavedCustomSessions,
    isCooldownActive,
    isSessionLocked,
    openOrCreateDmChannel,
    setIncomingPolicy,
    setShowFloatingButton,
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

const { AlertActionButton, AlertModal, Button, Card, Stack, TableRow, TableRowGroup, TableSwitchRow, Text, TextInput } =
    Design;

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
                    <Text variant="text-sm/normal" color="text-muted">
                        {copy.incomingDesc(request.fromName)}
                    </Text>
                    <Text variant="text-xs/semibold" color="text-warning">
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
    const [confirmAutoAccept, setConfirmAutoAccept] = useState(false);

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
                    <Text variant="text-xs/normal" color="text-muted">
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

    const otherOnlineUsers = onlineUsers.filter(u => u.userId !== identity.userId);
    const filteredOnlineUsers = onlineSearch.trim()
        ? otherOnlineUsers.filter(
              u =>
                  u.name.toLowerCase().includes(onlineSearch.trim().toLowerCase()) ||
                  u.userId.includes(onlineSearch.trim())
          )
        : otherOnlineUsers;

    return (
        <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
            <Stack spacing={12}>
                {/* Header & Active Account */}
                <Card border="normal" variant="secondary" style={{ padding: 12 }}>
                    <Stack spacing={8}>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                            <Text variant="heading-md/bold">Discord Swap v3.2.0</Text>
                            <Text
                                variant="text-xs/semibold"
                                color={snap.inboxConnected ? "text-positive" : "text-danger"}
                            >
                                {snap.inboxConnected ? "Inbox Ready" : "Reconnecting..."}
                            </Text>
                        </View>

                        <View>
                            <Text variant="eyebrow" color="text-muted">
                                Active Account
                            </Text>
                            <Text variant="text-md/semibold">{identity.name}</Text>
                            <Text variant="text-xs/normal" color="text-muted">
                                {identity.userId ? `ID: ${identity.userId}` : "No active session"}
                                {hasCustomTokens ? ` · ${savedCount} session(s) in stack` : ""}
                            </Text>
                        </View>

                        {snap.syncState.paired && (
                            <Text
                                variant="text-xs/semibold"
                                color={snap.syncState.connected ? "text-positive" : "text-warning"}
                            >
                                Multi-Device Sync:{" "}
                                {snap.syncState.connected
                                    ? `Synced (${snap.syncState.deviceCount} device${snap.syncState.deviceCount === 1 ? "" : "s"})`
                                    : "Reconnecting..."}
                            </Text>
                        )}

                        {locked && lockRecord && (
                            <Text variant="text-xs/semibold" color="text-danger">
                                Timed Lockout active: {formatRemainingTime(lockRecord.lockedUntil - now)} left
                            </Text>
                        )}

                        {!locked && cooldown && lockRecord && (
                            <Text variant="text-xs/semibold" color="text-warning">
                                Cooldown active: {formatRemainingTime(lockRecord.lockedUntil - now)} left
                            </Text>
                        )}

                        {(hasCustomTokens || locked) && (
                            <Stack direction="horizontal" spacing={8} style={{ flexWrap: "wrap" }}>
                                {!locked && hasCustomTokens && (
                                    <>
                                        <Button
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
                                        size="sm"
                                        variant="destructive"
                                        text="Force Stop & Return"
                                        onPress={() => void transport.performLocalForceStop()}
                                    />
                                )}
                            </Stack>
                        )}
                    </Stack>
                </Card>

                {/* Pending Incoming Alerts */}
                {snap.pendingIncomingList.map(req => (
                    <Card key={req.reqId} border="strong" variant="primary" style={{ padding: 12 }}>
                        <Stack spacing={8}>
                            <Text variant="text-sm/semibold">
                                Pending {MODE_COPY[req.mode].noun} from {req.fromName} (
                                {Math.max(0, Math.ceil((req.expiresAt - now) / 1000))}s)
                            </Text>
                            <Button
                                size="sm"
                                variant="primary"
                                text="Respond"
                                onPress={() => openIncomingSwapAlert(transport, req)}
                            />
                        </Stack>
                    </Card>
                ))}

                {snap.banner && (
                    <Card border="faint" variant="secondary" style={{ padding: 10 }}>
                        <Text
                            variant="text-xs/semibold"
                            color={
                                snap.banner.kind === "error"
                                    ? "text-danger"
                                    : snap.banner.kind === "success"
                                      ? "text-positive"
                                      : "text-normal"
                            }
                        >
                            {snap.banner.text}
                        </Text>
                    </Card>
                )}

                {/* Navigation Tabs */}
                <Stack direction="horizontal" spacing={6}>
                    {(
                        [
                            { id: "solo", label: "1-on-1" },
                            { id: "online", label: `Online (${otherOnlineUsers.length})` },
                            { id: "group", label: snap.groupState.roomCode ? "Group*" : "Group" },
                            { id: "settings", label: "Settings" }
                        ] as const
                    ).map(item => (
                        <Button
                            key={item.id}
                            grow
                            size="sm"
                            variant={tab === item.id ? "primary" : "secondary"}
                            text={item.label}
                            onPress={() => setTab(item.id)}
                        />
                    ))}
                </Stack>

                {/* 1-on-1 Tab */}
                {tab === "solo" && (
                    <Stack spacing={12}>
                        <Card border="normal" variant="secondary" style={{ padding: 12 }}>
                            <Stack spacing={8}>
                                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                    <Text variant="eyebrow">Target Partner</Text>
                                    <Text
                                        variant="text-xs/semibold"
                                        color={
                                            partnerOnline === true
                                                ? "text-positive"
                                                : partnerOnline === false
                                                  ? "text-danger"
                                                  : "text-muted"
                                        }
                                    >
                                        {checkingOnline
                                            ? "Checking..."
                                            : partnerOnline === true
                                              ? "Online"
                                              : partnerOnline === false
                                                ? "Offline"
                                                : "Unknown"}
                                    </Text>
                                </View>

                                <TextInput
                                    label="Target User ID"
                                    placeholder="Discord User ID (15-22 digits)"
                                    value={targetId}
                                    onChange={val => {
                                        setTargetId(val);
                                        setPartnerOnline(null);
                                    }}
                                />

                                <TextInput
                                    label="Partner Label (Optional)"
                                    placeholder="DisplayName (username)"
                                    value={targetName}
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
                            </Stack>
                        </Card>

                        <Card border="normal" variant="secondary" style={{ padding: 12 }}>
                            <Stack spacing={8}>
                                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                    <Text variant="eyebrow">Timed Lockout</Text>
                                    <Text variant="text-xs/semibold" color="text-muted">
                                        {effectiveLockMinutes > 0 ? `${effectiveLockMinutes}m lock` : "No Timer"}
                                    </Text>
                                </View>
                                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                                    {LOCK_PRESETS.map(p => {
                                        const active = customMinutes.trim() === "" && lockMinutes === p.minutes;
                                        return (
                                            <Button
                                                key={p.minutes}
                                                size="sm"
                                                variant={active ? "primary" : "secondary"}
                                                text={p.label}
                                                onPress={() => {
                                                    setLockMinutes(p.minutes);
                                                    setCustomMinutes("");
                                                }}
                                            />
                                        );
                                    })}
                                </View>
                                <TextInput
                                    label="Custom Minutes (1 - 1440)"
                                    placeholder="Leave empty for preset"
                                    value={customMinutes}
                                    onChange={setCustomMinutes}
                                />
                            </Stack>
                        </Card>

                        {snap.outgoingRequest && (
                            <Card border="strong" variant="secondary" style={{ padding: 12 }}>
                                <Stack spacing={8}>
                                    <Text variant="text-sm/semibold">
                                        Waiting for {snap.outgoingRequest.targetName} (
                                        {Math.max(0, Math.ceil((snap.outgoingRequest.expiresAt - now) / 1000))}s)
                                    </Text>
                                    <Button
                                        size="sm"
                                        variant="destructive"
                                        text="Cancel Request"
                                        onPress={() => transport.cancelOutgoingRequest()}
                                    />
                                </Stack>
                            </Card>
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
                    <Stack spacing={10}>
                        <Stack direction="horizontal" spacing={8}>
                            <View style={{ flex: 1 }}>
                                <TextInput
                                    placeholder="Search DisplayName, username, or ID..."
                                    value={onlineSearch}
                                    onChange={setOnlineSearch}
                                />
                            </View>
                            <Button size="sm" variant="secondary" text="Refresh" onPress={() => void refreshOnlineDirectory()} />
                        </Stack>

                        {onlineError ? (
                            <Text variant="text-sm/normal" color="text-danger">
                                {onlineError}
                            </Text>
                        ) : filteredOnlineUsers.length === 0 ? (
                            <Text variant="text-sm/normal" color="text-muted">
                                {otherOnlineUsers.length === 0
                                    ? "No other users are currently online on this Worker."
                                    : "No online users match your search."}
                            </Text>
                        ) : (
                            <TableRowGroup title="Connected Users">
                                {filteredOnlineUsers.map(u => (
                                    <TableRow
                                        key={u.userId}
                                        label={u.name || "Discord User"}
                                        subLabel={u.userId}
                                        trailing={
                                            <Button
                                                size="sm"
                                                variant="primary"
                                                text={openingDmUserId === u.userId ? "Opening..." : "Open DM"}
                                                disabled={Boolean(openingDmUserId)}
                                                onPress={() => void handleOpenDmFromOnline(u)}
                                            />
                                        }
                                    />
                                ))}
                            </TableRowGroup>
                        )}
                    </Stack>
                )}

                {/* Group Tab */}
                {tab === "group" &&
                    (snap.groupState.roomCode ? (
                        <Stack spacing={12}>
                            <Card border="normal" variant="secondary" style={{ padding: 12 }}>
                                <Stack spacing={8}>
                                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                        <View>
                                            <Text variant="eyebrow" color="text-muted">
                                                Room Code
                                            </Text>
                                            <Text variant="heading-lg/bold">{snap.groupState.roomCode}</Text>
                                        </View>
                                        <Button
                                            size="sm"
                                            variant="secondary"
                                            text="Leave Room"
                                            onPress={() => transport.leaveGroupRoom()}
                                        />
                                    </View>

                                    <Text variant="eyebrow" color="text-muted">
                                        Members ({snap.groupState.members.length})
                                    </Text>
                                    {snap.groupState.members.map(m => (
                                        <Text key={m.userId} variant="text-sm/semibold">
                                            • {m.name} {m.isHost ? "(Host)" : ""} {m.userId === identity.userId ? "[You]" : ""}
                                        </Text>
                                    ))}
                                </Stack>
                            </Card>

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
                        <Card border="normal" variant="secondary" style={{ padding: 12 }}>
                            <Stack spacing={10}>
                                <Text variant="eyebrow">Group Swap Room</Text>
                                <Text variant="text-xs/normal" color="text-muted">
                                    Create a room or join with a code to randomly swap Discord accounts among 2+ users.
                                </Text>
                                <Button
                                    variant="primary"
                                    text="Create Room"
                                    disabled={busyAction || locked || cooldown}
                                    onPress={() => void handleCreateRoom()}
                                />
                                <TextInput
                                    label="Join Room Code"
                                    placeholder="e.g. K7M9X4"
                                    value={joinCodeInput}
                                    onChange={setJoinCodeInput}
                                />
                                <Button
                                    variant="secondary"
                                    text="Join Room"
                                    disabled={busyAction || locked || cooldown || joinCodeInput.trim().length < 3}
                                    onPress={() => void handleJoinRoom()}
                                />
                            </Stack>
                        </Card>
                    ))}

                {/* Settings Tab */}
                {tab === "settings" && (
                    <Stack spacing={12}>
                        <Card border="normal" variant="secondary" style={{ padding: 12 }}>
                            <Stack spacing={8}>
                                <Text variant="eyebrow">Worker URL (wss:// or https://)</Text>
                                <TextInput
                                    value={workerInput}
                                    placeholder={DEFAULT_WORKER_URL}
                                    onChange={setWorkerInput}
                                />
                                <Stack direction="horizontal" spacing={8}>
                                    <Button grow size="sm" variant="primary" text="Save URL" onPress={() => void handleSaveWorkerUrl()} />
                                    <Button
                                        grow
                                        size="sm"
                                        variant="secondary"
                                        text="Reset Default"
                                        onPress={() => void handleResetWorkerUrl()}
                                    />
                                </Stack>
                            </Stack>
                        </Card>

                        <Card border="normal" variant="secondary" style={{ padding: 12 }}>
                            <Stack spacing={8}>
                                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                    <Text variant="eyebrow">Multi-Device Sync</Text>
                                    <Text
                                        variant="text-xs/semibold"
                                        color={
                                            snap.syncState.paired
                                                ? snap.syncState.connected
                                                    ? "text-positive"
                                                    : "text-warning"
                                                : "text-muted"
                                        }
                                    >
                                        {snap.syncState.paired
                                            ? snap.syncState.connected
                                                ? `Synced (${snap.syncState.deviceCount})`
                                                : "Reconnecting..."
                                            : "Not Linked"}
                                    </Text>
                                </View>

                                <Text variant="text-xs/normal" color="text-muted">
                                    Link your Browser, Vencord Desktop, or Valenced Mobile devices using one Sync Code. Switching account via Discord Account Switcher outside Swap automatically disconnects Sync.
                                </Text>

                                {!snap.syncState.paired ? (
                                    <Stack spacing={8}>
                                        <Button
                                            variant="primary"
                                            text={syncBusy ? "Working..." : "Generate Sync Code"}
                                            disabled={syncBusy}
                                            onPress={() => void handleCreateSyncCode()}
                                        />
                                        <TextInput
                                            label="Join Existing Sync Code"
                                            placeholder="K7M9-X4P2-Q8WN"
                                            value={syncJoinInput}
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
                                        <Card border="faint" variant="primary" style={{ padding: 10 }}>
                                            <Text variant="heading-md/bold">{snap.syncState.code}</Text>
                                            {snap.syncState.devices.length > 0 && (
                                                <Text variant="text-xs/normal" color="text-muted">
                                                    Connected: {snap.syncState.devices.map(d => d.label).join(", ")}
                                                </Text>
                                            )}
                                        </Card>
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
                            </Stack>
                        </Card>

                        <TableRowGroup title="Display & Requests Policy">
                            <TableSwitchRow
                                label="Floating Icon Button"
                                subLabel="Show compact draggable icon button on screen for quick access."
                                value={getShowFloatingButton()}
                                onValueChange={checked => {
                                    void setShowFloatingButton(checked).then(() => {
                                        transport.emitChange();
                                        showToast(
                                            checked ? "Floating icon button enabled." : "Floating icon button hidden.",
                                            "message"
                                        );
                                    });
                                }}
                            />
                            <TableSwitchRow
                                label="Auto-Accept Requests"
                                subLabel="Automatically accept incoming Swap/Possess requests."
                                value={policy.autoAccept}
                                onValueChange={checked => {
                                    if (checked) {
                                        setConfirmAutoAccept(true);
                                    } else {
                                        setConfirmAutoAccept(false);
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
                                    setConfirmAutoAccept(false);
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

                        {confirmAutoAccept && (
                            <Card border="strong" variant="primary" style={{ padding: 12 }}>
                                <Stack spacing={8}>
                                    <Text variant="text-xs/semibold" color="text-warning">
                                        Warning: Auto-Accept immediately exchanges sessions without confirmation. Enable?
                                    </Text>
                                    <Stack direction="horizontal" spacing={8}>
                                        <Button
                                            grow
                                            size="sm"
                                            variant="destructive"
                                            text="Enable Auto-Accept"
                                            onPress={() => {
                                                setConfirmAutoAccept(false);
                                                void setIncomingPolicy({ autoAccept: true, autoReject: false }).then(() => {
                                                    transport.emitChange();
                                                    showToast("Auto-Accept enabled.", "success");
                                                });
                                            }}
                                        />
                                        <Button
                                            grow
                                            size="sm"
                                            variant="secondary"
                                            text="Cancel"
                                            onPress={() => setConfirmAutoAccept(false)}
                                        />
                                    </Stack>
                                </Stack>
                            </Card>
                        )}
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

function DiscordSwapActionSheet({ transport }: { transport: ValencedSwapTransport }) {
    const { ActionSheet, BottomSheetTitleHeader } = Design;
    const sheetMaxHeight = Math.max(420, Math.round(Dimensions.get("window").height * 0.72));
    return (
        <ActionSheet scrollable={false} startExpanded>
            <BottomSheetTitleHeader
                title="Discord Swap v3.2.0"
                trailing={
                    <Button
                        size="sm"
                        variant="secondary"
                        text="Close"
                        onPress={() => ActionSheetActionCreators.hideActionSheet("discord-swap-sheet")}
                    />
                }
            />
            <View style={{ maxHeight: sheetMaxHeight }}>
                <DiscordSwapDashboard transport={transport} />
            </View>
        </ActionSheet>
    );
}

export function openDashboardSheet(transport: ValencedSwapTransport): void {
    try {
        if (typeof ActionSheetActionCreators?.openLazy === "function") {
            ActionSheetActionCreators.openLazy(
                Promise.resolve({ default: DiscordSwapActionSheet }),
                "discord-swap-sheet",
                { transport },
                "replaceAll"
            );
            return;
        }
    } catch {
        // Fallback to navigation route below.
    }

    try {
        const nav = RootNavigationRef?.getRootNavigationRef?.();
        nav?.navigate?.("DiscordSwapRoute" as never);
    } catch {
        showToast("Open Discord Swap via Settings -> Valenced -> Plugins.", "message");
    }
}

function SwapArrowIcon() {
    return (
        <View style={{ width: 22, height: 22, justifyContent: "center", alignItems: "center" }}>
            {/* Top arrow pointing right */}
            <View style={{ width: 16, height: 8, justifyContent: "center", marginBottom: 1 }}>
                <View style={{ width: 12, height: 2.2, borderRadius: 1.5, backgroundColor: "#ffffff" }} />
                <View
                    style={{
                        position: "absolute",
                        right: 1,
                        width: 6,
                        height: 6,
                        borderTopWidth: 2.2,
                        borderRightWidth: 2.2,
                        borderColor: "#ffffff",
                        transform: [{ rotate: "45deg" }]
                    }}
                />
            </View>
            {/* Bottom arrow pointing left */}
            <View style={{ width: 16, height: 8, justifyContent: "center", alignItems: "flex-end", marginTop: 1 }}>
                <View style={{ width: 12, height: 2.2, borderRadius: 1.5, backgroundColor: "#ffffff" }} />
                <View
                    style={{
                        position: "absolute",
                        left: 1,
                        width: 6,
                        height: 6,
                        borderBottomWidth: 2.2,
                        borderLeftWidth: 2.2,
                        borderColor: "#ffffff",
                        transform: [{ rotate: "45deg" }]
                    }}
                />
            </View>
        </View>
    );
}

let nextFloatingId = 1;
let activeFloatingOwnerId: number | null = null;

export function DiscordSwapFloatingButton({
    transport,
    isActive
}: {
    transport: ValencedSwapTransport;
    isActive: () => boolean;
}) {
    const [, setTick] = useState(0);
    const instanceId = useRef<number>(nextFloatingId++).current;
    const [isOwner, setIsOwner] = useState(() => {
        if (activeFloatingOwnerId === null) {
            activeFloatingOwnerId = instanceId;
            return true;
        }
        return false;
    });

    useEffect(() => {
        if (activeFloatingOwnerId === null) {
            activeFloatingOwnerId = instanceId;
            setIsOwner(true);
        }
        const unsub = transport.subscribe(() => setTick(t => t + 1));
        return () => {
            unsub();
            if (activeFloatingOwnerId === instanceId) {
                activeFloatingOwnerId = null;
            }
        };
    }, [transport, instanceId]);

    const win = Dimensions.get("window");
    const buttonSize = 44;
    const clampPos = (x: number, y: number) => {
        const w = Dimensions.get("window").width;
        const h = Dimensions.get("window").height;
        return {
            x: Math.max(8, Math.min(w - buttonSize - 8, x)),
            y: Math.max(48, Math.min(h - buttonSize - 64, y))
        };
    };

    const posRef = useRef({
        x: Math.max(8, win.width - buttonSize - 14),
        y: Math.max(48, win.height - 170)
    });
    const pan = useRef(new Animated.ValueXY(posRef.current)).current;
    const dragStartRef = useRef(posRef.current);
    const transportRef = useRef(transport);
    transportRef.current = transport;

    const panResponder = useRef(
        PanResponder.create({
            onStartShouldSetPanResponder: () => true,
            onMoveShouldSetPanResponder: () => true,
            onPanResponderGrant: () => {
                dragStartRef.current = { ...posRef.current };
            },
            onPanResponderMove: (_evt, gesture) => {
                const clamped = clampPos(dragStartRef.current.x + gesture.dx, dragStartRef.current.y + gesture.dy);
                posRef.current = clamped;
                pan.setValue(clamped);
            },
            onPanResponderRelease: (_evt, gesture) => {
                const clamped = clampPos(dragStartRef.current.x + gesture.dx, dragStartRef.current.y + gesture.dy);
                posRef.current = clamped;
                pan.setValue(clamped);
                if (Math.abs(gesture.dx) < 6 && Math.abs(gesture.dy) < 6) {
                    openDashboardSheet(transportRef.current);
                }
            }
        })
    ).current;

    if (!isOwner || !isActive() || !getShowFloatingButton()) {
        return null;
    }

    const snap = transport.getSnapshot();
    const locked = isSessionLocked();
    const swapped = hasSavedCustomSessions();
    const hasPending = snap.pendingIncomingList.length > 0;

    const bgColor = locked ? "#da373c" : swapped ? "#23a55a" : snap.inboxConnected ? "#5865f2" : "#4e5058";
    const badgeColor = hasPending ? "#f0b232" : snap.syncState.paired && snap.syncState.connected ? "#23a55a" : null;

    return (
        <Animated.View
            {...panResponder.panHandlers}
            style={{
                position: "absolute",
                left: 0,
                top: 0,
                width: buttonSize,
                height: buttonSize,
                borderRadius: buttonSize / 2,
                backgroundColor: bgColor,
                borderWidth: 1.5,
                borderColor: "rgba(255,255,255,0.28)",
                justifyContent: "center",
                alignItems: "center",
                elevation: 10,
                shadowColor: "#000000",
                shadowOffset: { width: 0, height: 4 },
                shadowOpacity: 0.4,
                shadowRadius: 6,
                zIndex: 9999,
                transform: [{ translateX: pan.x }, { translateY: pan.y }]
            }}
        >
            <SwapArrowIcon />
            {badgeColor && (
                <View
                    style={{
                        position: "absolute",
                        top: 2,
                        right: 2,
                        width: 10,
                        height: 10,
                        borderRadius: 5,
                        backgroundColor: badgeColor,
                        borderWidth: 1.5,
                        borderColor: "#1e1f22"
                    }}
                />
            )}
        </Animated.View>
    );
}
