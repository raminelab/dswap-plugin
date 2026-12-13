/*
 * Discord Swap — Vencord Userplugin Entry Point
 */

import { definePluginSettings } from "@api/Settings";
import { openModal } from "@utils/modal";
import definePlugin, { OptionType } from "@utils/types";
import { ChannelStore, React, SelectedChannelStore, UserStore } from "@webpack/common";

import { IncomingRequestModal, SwapDashboardModal } from "./modals";
import { playIncomingNotificationSound } from "./notification";
import {
    formatUserLabel,
    getActiveIdentity,
    getActiveToken,
    getLockRecord,
    getSavedSessionCount,
    getSyncConfig,
    hasSavedCustomSessions,
    installProtectionHooks,
    isInternalTokenSwitchActive,
    isSessionLocked,
    loadPersistedState,
    removeProtectionHooks,
    setInvalidTokenReturnHandler,
    setSyncConfig,
    showToast
} from "./storage";
import { SwapTransportManager } from "./transport";
import {
    DEFAULT_WORKER_URL,
    formatRemainingTime,
    type IncomingSwapRequest,
    type PartnerTarget
} from "./types";

const LAUNCHER_ID = "dswap-vencord-launcher";

const settings = definePluginSettings({
    workerUrl: {
        type: OptionType.STRING,
        description: "Cloudflare Worker WebSocket URL (wss://...workers.dev)",
        default: DEFAULT_WORKER_URL,
        onChange: () => {
            transport.reconnectInboxNow();
            transport.reconnectSyncNow();
        }
    },
    showFloatingButton: {
        type: OptionType.BOOLEAN,
        description: "Show floating Discord Swap launcher button on screen (can drag to reposition)",
        default: true,
        onChange: (value: boolean) => {
            if (value) {
                mountLauncherButton();
            } else {
                unmountLauncherButton();
            }
        }
    },
    autoOpenIncomingModal: {
        type: OptionType.BOOLEAN,
        description: "Automatically pop open the confirmation modal when someone sends a Swap/Possess request",
        default: true
    }
});

const transport = new SwapTransportManager(() => settings.store.workerUrl || DEFAULT_WORKER_URL);

let lockoutTickTimer: ReturnType<typeof setInterval> | null = null;
let launcherUnsub: (() => void) | null = null;
let keydownHandler: ((ev: KeyboardEvent) => void) | null = null;
let lastKnownUserId: string | null = null;
let autoDisconnectingSync = false;
let accountMismatchTicks = 0;

function detectCurrentDmTarget(): PartnerTarget | null {
    try {
        const channelId =
            SelectedChannelStore?.getChannelId?.() ??
            (SelectedChannelStore as unknown as { getCurrentlySelectedChannelId?: () => string | null })
                ?.getCurrentlySelectedChannelId?.();
        if (!channelId) return null;

        const channel = ChannelStore?.getChannel?.(channelId) as
            | {
                  type?: number;
                  isDM?: () => boolean;
                  getRecipientId?: () => string | null;
                  recipients?: string[];
              }
            | undefined;
        if (!channel) return null;

        const isDm = typeof channel.isDM === "function" ? channel.isDM() : channel.type === 1;
        if (!isDm) return null;

        const recipientId = channel.getRecipientId?.() ?? channel.recipients?.[0] ?? null;
        if (!recipientId) return null;

        const user = UserStore?.getUser?.(recipientId) as
            | { globalName?: string | null; username?: string | null }
            | undefined;
        const name = user ? formatUserLabel(user.globalName, user.username) : recipientId;
        return { userId: String(recipientId), name, source: "dm" };
    } catch {
        return null;
    }
}

function openIncomingModal(req: IncomingSwapRequest): void {
    openModal(modalProps => (
        <IncomingRequestModal modalProps={modalProps} transport={transport} request={req} />
    ));
}

function openDashboardModal(): void {
    openModal(modalProps => (
        <SwapDashboardModal
            modalProps={modalProps}
            transport={transport}
            detectCurrentDmTarget={detectCurrentDmTarget}
            onOpenIncomingModal={openIncomingModal}
            currentWorkerUrl={settings.store.workerUrl || DEFAULT_WORKER_URL}
            onUpdateWorkerUrl={nextUrl => {
                settings.store.workerUrl = nextUrl;
                transport.reconnectInboxNow();
                transport.reconnectSyncNow();
            }}
        />
    ));
}

function updateLauncherBadge(btn: HTMLButtonElement): void {
    const snap = transport.getSnapshot();
    const savedCount = getSavedSessionCount();
    const lock = getLockRecord();
    const now = Date.now();
    const locked = isSessionLocked(now);
    const pendingCount = snap.pendingIncomingList.length;

    let label = "Swap";
    let dotColor = snap.inboxConnected ? "#23a55a" : "#f23f43";

    if (pendingCount > 0) {
        label = `Swap (${pendingCount}!)`;
        dotColor = "#5865f2";
    } else if (locked && lock) {
        label = `Locked ${formatRemainingTime(lock.lockedUntil - now)}`;
        dotColor = "#f23f43";
    } else if (savedCount > 0) {
        label = `Swapped (${savedCount})`;
        dotColor = "#f0b232";
    } else if (snap.groupState.roomCode) {
        label = `Room ${snap.groupState.roomCode}`;
        dotColor = "#5865f2";
    }

    let dotSpan = btn.querySelector<HTMLSpanElement>("[data-dswap-dot]");
    let textSpan = btn.querySelector<HTMLSpanElement>("[data-dswap-label]");
    if (!dotSpan || !textSpan) {
        btn.textContent = "";
        dotSpan = document.createElement("span");
        dotSpan.dataset.dswapDot = "1";
        Object.assign(dotSpan.style, {
            display: "inline-block",
            width: "8px",
            height: "8px",
            borderRadius: "50%",
            flexShrink: "0"
        });
        textSpan = document.createElement("span");
        textSpan.dataset.dswapLabel = "1";
        btn.append(dotSpan, textSpan);
    }

    dotSpan.style.background = dotColor;
    textSpan.textContent = label;
}

function mountLauncherButton(): void {
    if (!settings.store.showFloatingButton || typeof document === "undefined") return;
    if (document.getElementById(LAUNCHER_ID)) return;

    const btn = document.createElement("button");
    btn.id = LAUNCHER_ID;
    btn.type = "button";
    btn.title = "Open Discord Swap (Alt+Shift+S) — Drag to move";
    Object.assign(btn.style, {
        position: "fixed",
        right: "18px",
        bottom: "74px",
        zIndex: "9999",
        display: "inline-flex",
        alignItems: "center",
        gap: "7px",
        padding: "7px 12px",
        borderRadius: "999px",
        border: "1px solid #4e5058",
        background: "#1e1f22",
        color: "#ffffff",
        fontSize: "12px",
        fontWeight: "700",
        boxShadow: "0 4px 14px rgba(0,0,0,0.4)",
        cursor: "grab",
        userSelect: "none"
    });

    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let startLeft = 0;
    let startTop = 0;

    btn.addEventListener("pointerdown", e => {
        if (e.button !== 0) return;
        dragging = true;
        moved = false;
        const rect = btn.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        startLeft = rect.left;
        startTop = rect.top;
        btn.style.cursor = "grabbing";
        btn.setPointerCapture(e.pointerId);
    });

    btn.addEventListener("pointermove", e => {
        if (!dragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
            moved = true;
        }
        if (!moved) return;

        const maxLeft = Math.max(8, window.innerWidth - btn.offsetWidth - 8);
        const maxTop = Math.max(8, window.innerHeight - btn.offsetHeight - 8);
        const nextLeft = Math.max(8, Math.min(maxLeft, startLeft + dx));
        const nextTop = Math.max(8, Math.min(maxTop, startTop + dy));

        btn.style.right = "auto";
        btn.style.bottom = "auto";
        btn.style.left = `${nextLeft}px`;
        btn.style.top = `${nextTop}px`;
    });

    btn.addEventListener("pointerup", e => {
        if (!dragging) return;
        dragging = false;
        btn.style.cursor = "grab";
        try {
            btn.releasePointerCapture(e.pointerId);
        } catch {
            // Ignore.
        }
        if (!moved) {
            openDashboardModal();
        }
    });

    document.body.appendChild(btn);
    updateLauncherBadge(btn);

    launcherUnsub?.();
    launcherUnsub = transport.subscribe(() => {
        const el = document.getElementById(LAUNCHER_ID) as HTMLButtonElement | null;
        if (el) updateLauncherBadge(el);
    });
}

function unmountLauncherButton(): void {
    launcherUnsub?.();
    launcherUnsub = null;
    document.getElementById(LAUNCHER_ID)?.remove();
}

export default definePlugin({
    name: "DiscordSwap",
    description:
        "Consent-based 1-on-1 Swap / Possess, Online Users & DM opener, Group Swap, Timed Lockout, Auto-Accept / Auto-Reject, and Chained Session Navigation.",
    authors: [{ name: "Discord Swap Contributors", id: 0n }],
    settings,

    toolboxActions: {
        "Open Discord Swap": () => {
            openDashboardModal();
        }
    },

    async start() {
        await loadPersistedState();
        setInvalidTokenReturnHandler(async () => {
            const result = await transport.performLocalGoBackOriginal();
            if (result.ok) window.location.reload();
            return result;
        });
        installProtectionHooks();

        transport.setIncomingModalHandler(req => {
            if (settings.store.autoOpenIncomingModal) {
                playIncomingNotificationSound();
                openIncomingModal(req);
            }
        });

        transport.start();
        await transport.checkLockExpiryAndSync();

        mountLauncherButton();

        lastKnownUserId = getActiveIdentity().userId;
        autoDisconnectingSync = false;
        accountMismatchTicks = 0;
        lockoutTickTimer = setInterval(() => {
            void transport.checkLockExpiryAndSync();
            void transport.ensurePossessConnected().catch(err =>
                console.warn("[DiscordSwap] Possess connection failed:", err)
            );

            const curId = getActiveIdentity().userId;
            if (curId && curId !== lastKnownUserId) {
                lastKnownUserId = curId;
                transport.ensureInboxConnected();
            } else if (curId && !transport.getSnapshot().inboxConnected) {
                transport.ensureInboxConnected();
            }

            if (
                curId &&
                !hasSavedCustomSessions() &&
                !isSessionLocked() &&
                !isInternalTokenSwitchActive() &&
                !transport.isSyncOperationActive()
            ) {
                const syncCfg = getSyncConfig();
                const curTok = getActiveToken();
                if (syncCfg?.codeHash && syncCfg.ownerUserId && curTok && curId !== syncCfg.ownerUserId) {
                    accountMismatchTicks += 1;
                    if (accountMismatchTicks >= 3 && !autoDisconnectingSync) {
                        accountMismatchTicks = 0;
                        autoDisconnectingSync = true;
                        void transport
                            .disconnectSyncCode(false)
                            .then(() => {
                                showToast(
                                    "Account switched via Discord Account Switcher. Multi-Device Sync disconnected.",
                                    "message"
                                );
                            })
                            .finally(() => {
                                autoDisconnectingSync = false;
                            });
                    }
                } else {
                    accountMismatchTicks = 0;
                    if (syncCfg?.codeHash && curTok && syncCfg.ownerUserId === curId && syncCfg.originToken !== curTok) {
                        void setSyncConfig({ ...syncCfg, originToken: curTok });
                    }
                }
            } else {
                accountMismatchTicks = 0;
            }

            const snap = transport.getSnapshot();
            if (snap.syncState.paired && !snap.syncState.connected) {
                transport.ensureSyncConnected();
            }
            if (curId) {
                void transport.flushPendingSyncSnapshot();
            }

            const btn = document.getElementById(LAUNCHER_ID) as HTMLButtonElement | null;
            if (btn) updateLauncherBadge(btn);
        }, 1000);

        keydownHandler = (ev: KeyboardEvent) => {
            if (ev.altKey && ev.shiftKey && ev.code === "KeyS") {
                ev.preventDefault();
                openDashboardModal();
            }
        };
        window.addEventListener("keydown", keydownHandler);
    },

    stop() {
        if (lockoutTickTimer) {
            clearInterval(lockoutTickTimer);
            lockoutTickTimer = null;
        }
        autoDisconnectingSync = false;
        accountMismatchTicks = 0;
        if (keydownHandler) {
            window.removeEventListener("keydown", keydownHandler);
            keydownHandler = null;
        }
        unmountLauncherButton();
        transport.stop();
        setInvalidTokenReturnHandler(null);
        removeProtectionHooks();
    }
});
