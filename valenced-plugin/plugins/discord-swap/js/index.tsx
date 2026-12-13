import "@valenced/plugins/types";
import "@valenced/json-storage/types";
import { lookupModule } from "@valenced/modules/finders";
import { withProps } from "@valenced/modules/finders/filters";
import { reloadApp } from "@valenced/modules/native/app";
import { RootNavigationRef } from "@valenced/discord/modules/main_tabs_v2";
import { addSettingsItemToSection, onSettingsModulesLoaded, registerSettingsItem } from "@valenced/discord/modules/settings";
import { registerChatBarSwapButton } from "./chatButton";
import {
    bindJsonStorage,
    DEFAULT_PERSISTED_STATE,
    getActiveIdentity,
    getActiveToken,
    getSyncConfig,
    hasSavedCustomSessions,
    installProtectionHooks,
    isInternalTokenSwitchActive,
    isSessionLocked,
    loadPersistedState,
    removeProtectionHooks,
    setInvalidTokenReturnHandler,
    setLogoutReturnHandler,
    setSyncConfig,
    showToast
} from "./storage";
import type { PersistedPluginState } from "./types";
import { ValencedSwapTransport } from "./transport";
import { DiscordSwapPage, openIncomingSwapAlert } from "./ui";
import { playIncomingNotificationSound } from "./notification";

const SETTINGS_ITEM_KEY = "DISCORD_SWAP_PANEL";

const transport = new ValencedSwapTransport();
let tickTimer: ReturnType<typeof setInterval> | null = null;
let lastKnownUserId: string | null = null;
let autoDisconnectingSync = false;
let accountMismatchTicks = 0;

export default plugin<{ jsonStorage: PersistedPluginState }>({
    jsonStorage: {
        file: "discord-swap.json",
        default: DEFAULT_PERSISTED_STATE
    },

    async start(api) {
        bindJsonStorage(api.jsonStorage);
        await loadPersistedState();
        transport.emitChange();
        setLogoutReturnHandler(async () => {
            if (isSessionLocked() || !hasSavedCustomSessions()) {
                await transport.performLocalForceStop();
                return { ok: true };
            }
            return transport.performLocalGoBackOriginal();
        });
        setInvalidTokenReturnHandler(async () => {
            const result = await transport.performLocalGoBackOriginal();
            if (result.ok) reloadApp();
            return result;
        });
        installProtectionHooks();
        api.cleanup(
            registerChatBarSwapButton(() => {
                const pluginId = api.plugin?.manifest?.id || "com.discordswap.valenced";
                const settingsApi = (
                    api as unknown as {
                        pluginSettings?: { openPluginSettings?: (id: string) => void };
                    }
                ).pluginSettings;

                const nav = (() => {
                    try {
                        return RootNavigationRef?.getRootNavigationRef?.() as
                            | {
                                  navigate?: (route: string, params?: Record<string, unknown>) => void;
                                  getCurrentRoute?: () => { name?: string } | undefined;
                                  getRootState?: () => { routeNames?: string[] } | undefined;
                              }
                            | undefined;
                    } catch {
                        return undefined;
                    }
                })();

                const getRouteName = () => {
                    try {
                        return nav?.getCurrentRoute?.()?.name;
                    } catch {
                        return undefined;
                    }
                };
                const routeBefore = getRouteName();

                const tryNavigateToDiscordSwapSettings = (): boolean => {
                    try {
                        const routeNames = nav?.getRootState?.()?.routeNames;
                        if (Array.isArray(routeNames)) {
                            if (routeNames.includes("DiscordSwapRoute")) {
                                nav?.navigate?.("DiscordSwapRoute");
                                return true;
                            }
                            const settingsRoute =
                                routeNames.find(r => r === "Settings" || r === "UserSettings") ??
                                routeNames.find(r => /settings/i.test(r));
                            if (settingsRoute) {
                                nav?.navigate?.(settingsRoute, { screen: "DiscordSwapRoute" });
                                return true;
                            }
                        }
                    } catch {}

                    try {
                        const [userSettingsMod] = lookupModule(withProps<any>("openUserSettings"));
                        if (typeof userSettingsMod?.openUserSettings === "function") {
                            userSettingsMod.openUserSettings(SETTINGS_ITEM_KEY);
                            return true;
                        }
                    } catch {}

                    try {
                        const [settingsMod] = lookupModule(withProps<any>("openSettings"));
                        if (typeof settingsMod?.openSettings === "function") {
                            settingsMod.openSettings(SETTINGS_ITEM_KEY);
                            return true;
                        }
                    } catch {}

                    return false;
                };

                let didOpenSettings = false;
                try {
                    if (typeof settingsApi?.openPluginSettings === "function") {
                        settingsApi.openPluginSettings(pluginId);
                        didOpenSettings = true;
                    }
                } catch {}

                if (!didOpenSettings) {
                    const jumped = tryNavigateToDiscordSwapSettings();
                    if (!jumped) {
                        showToast("Open Settings -> Valenced -> Discord Swap.", "message");
                    }
                    return;
                }

                setTimeout(() => {
                    try {
                        const routeAfter = getRouteName();
                        if (!routeBefore || routeAfter === routeBefore) {
                            const jumped = tryNavigateToDiscordSwapSettings();
                            if (!jumped) {
                                showToast("Open Settings -> Valenced -> Discord Swap.", "message");
                            }
                        }
                    } catch {}
                }, 140);
            })
        );

        transport.setIncomingModalHandler(req => {
            playIncomingNotificationSound();
            openIncomingSwapAlert(transport, req);
        });

        transport.start();
        await transport.checkLockExpiryAndSync();

        lastKnownUserId = getActiveIdentity().userId;
        autoDisconnectingSync = false;
        accountMismatchTicks = 0;

        tickTimer = setInterval(() => {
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
        }, 1000);

        const unsubSettings = onSettingsModulesLoaded(() => {
            try {
                const cleanupItem = registerSettingsItem(SETTINGS_ITEM_KEY, {
                    type: "route",
                    parent: null,
                    useTitle: () => "Discord Swap",
                    useDescription: () => "Swap / Possess, Group Swap & Multi-Device Sync (v3.2.9)",
                    screen: {
                        route: "DiscordSwapRoute",
                        getComponent: () => () => <DiscordSwapPage transport={transport} />
                    }
                });
                api.cleanup(cleanupItem);
                try {
                    const cleanupSection = addSettingsItemToSection("VALENCED", SETTINGS_ITEM_KEY);
                    api.cleanup(cleanupSection);
                } catch {
                    // Section key differs across client versions; SettingsComponent remains accessible from Plugins.
                }
            } catch {
                // Fallback safely to Plugin SettingsComponent.
            }
        });

        api.cleanup(unsubSettings);
    },

    stop() {
        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
        }
        autoDisconnectingSync = false;
        accountMismatchTicks = 0;
        transport.stop();
        setInvalidTokenReturnHandler(null);
        removeProtectionHooks();
        transport.emitChange();
    },

    SettingsComponent() {
        return <DiscordSwapPage transport={transport} />;
    }
});
