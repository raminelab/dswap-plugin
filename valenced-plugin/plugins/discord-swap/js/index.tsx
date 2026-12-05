import "@valenced/plugins/types";
import "@valenced/json-storage/types";
import { addSettingsItemToSection, onSettingsModulesLoaded, registerSettingsItem } from "@valenced/discord/modules/settings";
import { ReactNativeSafeAreaContext } from "@valenced/externals/react-native-safe-area-context";
import { afterJSX } from "@valenced/react/jsx-runtime";
import { cloneElement, type ReactNode } from "react";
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
    setSyncConfig,
    showToast
} from "./storage";
import type { PersistedPluginState } from "./types";
import { ValencedSwapTransport } from "./transport";
import { DiscordSwapFloatingButton, DiscordSwapPage, openIncomingSwapAlert } from "./ui";

const SETTINGS_ITEM_KEY = "DISCORD_SWAP_PANEL";

const transport = new ValencedSwapTransport();
let tickTimer: ReturnType<typeof setInterval> | null = null;
let lastKnownUserId: string | null = null;
let autoDisconnectingSync = false;
let pluginActive = false;

export default plugin<{ jsonStorage: PersistedPluginState }>({
    jsonStorage: {
        file: "discord-swap.json",
        default: DEFAULT_PERSISTED_STATE
    },

    init(api) {
        try {
            const SafeAreaProvider = ReactNativeSafeAreaContext?.SafeAreaProvider;
            if (SafeAreaProvider) {
                const unpatchJsx = afterJSX(SafeAreaProvider, element => {
                    try {
                        if (!element || !element.props) return element;
                        return cloneElement(
                            element,
                            undefined,
                            (element.props as { children?: ReactNode }).children,
                            <DiscordSwapFloatingButton
                                key="dswap-floating-btn"
                                transport={transport}
                                isActive={() => pluginActive}
                            />
                        );
                    } catch {
                        return element;
                    }
                });
                api.cleanup(unpatchJsx);
            }
        } catch {
            // Ignore if SafeAreaProvider hook is unavailable on this client build.
        }
    },

    async start(api) {
        pluginActive = true;
        bindJsonStorage(api.jsonStorage);
        await loadPersistedState();
        transport.emitChange();
        installProtectionHooks();

        transport.setIncomingModalHandler(req => {
            openIncomingSwapAlert(transport, req);
        });

        transport.start();
        await transport.checkLockExpiryAndSync();

        lastKnownUserId = getActiveIdentity().userId;
        autoDisconnectingSync = false;

        tickTimer = setInterval(() => {
            void transport.checkLockExpiryAndSync();

            const curId = getActiveIdentity().userId;
            if (curId && curId !== lastKnownUserId) {
                lastKnownUserId = curId;
                transport.ensureInboxConnected();
            } else if (curId && !transport.getSnapshot().inboxConnected) {
                transport.ensureInboxConnected();
            }

            if (curId && !hasSavedCustomSessions() && !isSessionLocked() && !isInternalTokenSwitchActive()) {
                const syncCfg = getSyncConfig();
                if (syncCfg?.codeHash && syncCfg.ownerUserId && curId !== syncCfg.ownerUserId) {
                    if (!autoDisconnectingSync) {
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
                    const curTok = getActiveToken();
                    if (syncCfg?.codeHash && curTok && syncCfg.ownerUserId === curId && syncCfg.originToken !== curTok) {
                        void setSyncConfig({ ...syncCfg, originToken: curTok });
                    }
                }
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
                    useDescription: () => "Swap / Possess, Group Swap & Multi-Device Sync (v3.2.0)",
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
        pluginActive = false;
        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
        }
        autoDisconnectingSync = false;
        transport.stop();
        removeProtectionHooks();
        transport.emitChange();
    },

    SettingsComponent() {
        return <DiscordSwapPage transport={transport} />;
    }
});
