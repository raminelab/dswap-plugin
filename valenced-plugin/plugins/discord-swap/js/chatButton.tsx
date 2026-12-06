import { getAssetIdByName, registerAsset } from "@valenced/assets";
import { Design } from "@valenced/discord/design";
import { getModules } from "@valenced/modules/finders";
import { withName } from "@valenced/modules/finders/filters";
import { instead } from "@valenced/patcher";
import * as ReactModule from "react";
import type { ReactElement } from "react";
import { Pressable, View } from "react-native";

const SWAP_ICON_DATA_URI =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAjElEQVR4nO3QSw6AIBAEUe9/6XFlYowimun5aL01hGqWBQCAYGZm2Q2v2U52y2N2IrvpMUZUwQiPx1TaD5CMiB7gPoIBmfEqxCuiZs+VjJ8JKR8/CmoTP4pqHX+8F1N5E1HqR2d9Ml6hdbz7gOh49wEZI9wHRI+QDLgaIXtMhRFVMKKK1vGb1vEA8E8r4H9V/8Vn8J8AAAAASUVORK5CYII=";

let cachedSwapAssetId: number | null = null;

function getOrRegisterSwapAssetId(): number | null {
    if (typeof cachedSwapAssetId === "number") return cachedSwapAssetId;
    try {
        const id = registerAsset({
            name: "discord_swap_chat_icon",
            width: 24,
            height: 24,
            type: "png",
            uri: SWAP_ICON_DATA_URI
        });
        if (typeof id === "number") {
            cachedSwapAssetId = id;
            return id;
        }
    } catch {
        // Fallback to built-in icon lookup below.
    }

    try {
        const fallback =
            getAssetIdByName("ArrowsLeftRightIcon") ??
            getAssetIdByName("ArrowLeftRightIcon") ??
            getAssetIdByName("RefreshIcon");
        if (typeof fallback === "number") {
            cachedSwapAssetId = fallback;
            return fallback;
        }
    } catch {
        // Ignore lookup error.
    }
    return null;
}

function FallbackSwapGlyph() {
    return (
        <View style={{ width: 22, height: 22, justifyContent: "center", alignItems: "center" }}>
            <View style={{ width: 15, height: 8, justifyContent: "center", marginBottom: 1 }}>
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
            <View style={{ width: 15, height: 8, justifyContent: "center", alignItems: "flex-end", marginTop: 1 }}>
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

function SwapChatFloatingButton({
    onPress,
    template
}: {
    onPress: () => void;
    template?: ReactElement<Record<string, unknown>> | null;
}) {
    const iconId = getOrRegisterSwapAssetId();

    if (template && typeof template === "object" && typeof iconId === "number") {
        try {
            return ReactModule.cloneElement(template, {
                icon: iconId,
                onPress,
                accessibilityLabel: "Discord Swap"
            });
        } catch {
            // Fall through to standalone IconButton below.
        }
    }

    const IconButton = Design?.IconButton;
    if (IconButton && typeof iconId === "number") {
        return (
            <IconButton
                icon={iconId}
                variant="secondary"
                size="md"
                onPress={onPress}
                accessibilityLabel="Discord Swap"
            />
        );
    }

    return (
        <Pressable
            onPress={onPress}
            accessibilityRole="button"
            accessibilityLabel="Discord Swap"
            style={({ pressed }) => ({
                width: 40,
                height: 40,
                borderRadius: 20,
                backgroundColor: pressed ? "#383a40" : "#2b2d31",
                borderWidth: 1,
                borderColor: "rgba(255, 255, 255, 0.14)",
                justifyContent: "center",
                alignItems: "center",
                elevation: 6
            })}
        >
            <FallbackSwapGlyph />
        </Pressable>
    );
}

export function registerChatBarSwapButton(openMainPanel: () => void): () => void {
    const cleanups: Array<() => void> = [];
    const patchedTargets = new WeakSet<object>();
    let cachedFloatingStyle: unknown = null;
    let cachedJumpBtnTemplate: ReactElement<Record<string, unknown>> | null = null;

    getOrRegisterSwapAssetId();

    const patchJumpTarget = (host: Record<string, any>, propKey: string) => {
        if (!host || typeof host[propKey] !== "function" || patchedTargets.has(host)) return;
        patchedTargets.add(host);
        try {
            cleanups.push(
                instead(host, propKey, ([props], original) => {
                    const ret = original(props) as ReactElement<{ children?: unknown; style?: unknown }> | null;

                    if (ret == null) {
                        const fallbackStyle = cachedFloatingStyle ?? {
                            position: "absolute",
                            bottom: 84,
                            right: 16,
                            zIndex: 100
                        };
                        return (
                            <View pointerEvents="box-none" style={fallbackStyle as any}>
                                <SwapChatFloatingButton template={cachedJumpBtnTemplate} onPress={openMainPanel} />
                            </View>
                        );
                    }

                    const jumpBtn = ret.props?.children as ReactElement<Record<string, unknown>> | undefined;
                    if (!jumpBtn || typeof jumpBtn !== "object") {
                        return ret;
                    }

                    if (ret.props?.style) {
                        cachedFloatingStyle = ret.props.style;
                    }
                    cachedJumpBtnTemplate = jumpBtn;

                    const Stack = Design?.Stack;
                    const wrappedChildren = Stack ? (
                        <Stack spacing={8} align="center">
                            <SwapChatFloatingButton template={jumpBtn} onPress={openMainPanel} />
                            {jumpBtn}
                        </Stack>
                    ) : (
                        <View style={{ gap: 8, alignItems: "center" }}>
                            <SwapChatFloatingButton template={jumpBtn} onPress={openMainPanel} />
                            {jumpBtn}
                        </View>
                    );

                    return ReactModule.cloneElement(ret, undefined, wrappedChildren);
                })
            );
        } catch {}
    };

    try {
        cleanups.push(
            getModules(
                withName<Record<string, any>>("JumpToPresentButton"),
                JTPButton => {
                    if (!JTPButton) return;
                    const ns = JTPButton as Record<string, any>;
                    if (typeof ns.default === "function") {
                        patchJumpTarget(ns, "default");
                    } else if (ns.default && typeof ns.default.type === "function") {
                        patchJumpTarget(ns.default, "type");
                    } else if (typeof ns.type === "function") {
                        patchJumpTarget(ns, "type");
                    }
                },
                { returnNamespace: true }
            )
        );
    } catch {}

    return () => {
        for (const fn of cleanups.splice(0)) {
            try {
                fn();
            } catch {}
        }
    };
}
