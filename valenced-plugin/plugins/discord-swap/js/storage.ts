import { ToastActionCreators } from "@valenced/discord/actions";
import { Dispatcher } from "@valenced/discord/common/flux";
import { Stores, onFluxEventDispatched } from "@valenced/discord/flux";
import type { JsonStorage } from "@valenced/json-storage";
import { lookupModule, lookupModules } from "@valenced/modules/finders";
import { withProps } from "@valenced/modules/finders/filters";
import { SettingListRenderer } from "@valenced/discord/modules/settings/renderer";
import { isSettingsModulesLoaded, onSettingsModulesLoaded } from "@valenced/discord/modules/settings";
import { reloadApp } from "@valenced/modules/native/app";
import { instead } from "@valenced/patcher";
import { cloneElement, isValidElement, type ReactNode } from "react";
import {
    type AllModes,
    cleanRawToken,
    clampLockMinutes,
    decodeTokenUserId,
    DEFAULT_WORKER_URL,
    type BlockedRequestUser,
    type IncomingPolicy,
    type LockRecord,
    MAX_SESSION_STACK,
    type PersistedPluginState,
    type PossessMemberSession,
    type PossessOwnerSession,
    type SavedSession,
    type SyncConfig
} from "./types";

export const DEFAULT_PERSISTED_STATE: PersistedPluginState = {
    workerUrl: DEFAULT_WORKER_URL,
    stack: [],
    lockout: null,
    policy: { autoAcceptSwap: false, autoAcceptPossess: false, autoAccept: false, autoReject: false },
    blockedRequestUsers: [],
    syncConfig: null,
    deviceId: "",
    possessOwnerSessions: [],
    possessMemberSessions: []
};

let storageRef: JsonStorage<PersistedPluginState> | null = null;
let cachedState: PersistedPluginState = {
    ...DEFAULT_PERSISTED_STATE,
    stack: [],
    policy: { ...DEFAULT_PERSISTED_STATE.policy }
};

let protectionCleanups: Array<() => void> = [];
let internalTokenSwitchUntil = 0;
let inFlightSwitchToken: string | null = null;
let logoutReturnInProgress = false;
let logoutReturnHandler: (() => Promise<{ ok: boolean; error?: string }>) | null = null;
let invalidTokenReturnInProgress = false;
let invalidTokenReturnHandler: (() => Promise<{ ok: boolean; error?: string }>) | null = null;
const LOGOUT_API_REGEX = /\/api\/(?:v\d+\/)?auth\/logout\b/i;
const PROTECTION_STYLE_ID = "dswap-protection-style";
const PROTECTED_ITEM_ATTR = "data-dswap-protected-item";
const PROTECTED_ACTION_SELECTOR = 'button, a, li, [role="menuitem"], [tabindex="0"], [data-list-item-id], [data-tab-id]';

interface NativeSettingsListProps {
    [key: string]: unknown;
    node?: {
        [key: string]: unknown;
        sections?: Array<{ [key: string]: unknown; settings?: string[] }>;
        ListFooterComponent?: unknown;
    };
}

interface NativeSettingsListComponent {
    type: (props: NativeSettingsListProps) => unknown;
}

interface NativeFooterElementProps {
    children?: ReactNode;
    onPress?: (...args: never[]) => unknown;
}

export function bindJsonStorage(storage: JsonStorage<PersistedPluginState>): void {
    storageRef = storage;
}

export function setLogoutReturnHandler(handler: () => Promise<{ ok: boolean; error?: string }>): void {
    logoutReturnHandler = handler;
}

export function setInvalidTokenReturnHandler(
    handler: (() => Promise<{ ok: boolean; error?: string }>) | null
): void {
    invalidTokenReturnHandler = handler;
}

export function isInternalTokenSwitchActive(): boolean {
    return Date.now() < internalTokenSwitchUntil;
}

function isAuthenticationGatewayCloseCode(code: number | undefined): boolean {
    return code === 4003 || code === 4004;
}

export function markInternalTokenSwitch(durationMs = 8000): void {
    internalTokenSwitchUntil = Math.max(internalTokenSwitchUntil, Date.now() + durationMs);
}

export function formatUserLabel(
    globalName: string | null | undefined,
    username: string | null | undefined,
    fallback = "Discord User"
): string {
    const g = typeof globalName === "string" ? globalName.trim() : "";
    const u = typeof username === "string" ? username.trim() : "";
    if (g && u && g !== u) return `${g} (${u})`;
    return g || u || fallback;
}

export function showToast(message: string, type: "success" | "failure" | "message" = "message"): void {
    try {
        const variant = type === "success" ? "success" : type === "failure" ? "critical" : "default";
        const fn = ToastActionCreators?.open as unknown as ((...args: unknown[]) => void) | undefined;
        if (typeof fn === "function") {
            if (fn.length >= 2) {
                fn(`dswap_${Date.now()}`, { text: message, variant, duration: 3500 });
            } else {
                fn({ key: `dswap_${Date.now()}`, content: message });
            }
            return;
        }
    } catch {
        // Fallback log below.
    }
    console.log(`[DiscordSwap] ${message}`);
}

function getAuthStore(): { getToken?: () => string | null; getId?: () => string | null } | null {
    const store = (Stores as Record<string, any>).AuthenticationStore;
    if (store?.getToken) return store;
    const [found] = lookupModule(withProps<{ getToken: () => string | null; getId?: () => string | null }>("getToken", "getId"));
    return found || null;
}

function getUserStore(): {
    getCurrentUser?: () => { id?: string; username?: string | null; globalName?: string | null } | undefined;
    getUser?: (id: string) => { id?: string; username?: string | null; globalName?: string | null } | undefined;
} | null {
    const store = (Stores as Record<string, any>).UserStore;
    if (store?.getCurrentUser) return store;
    const [found] = lookupModule(withProps<any>("getCurrentUser", "getUser"));
    return found || null;
}

function getChannelStore(): {
    getChannel?: (id: string) => any;
} | null {
    const store = (Stores as Record<string, any>).ChannelStore;
    if (store?.getChannel) return store;
    const [found] = lookupModule(withProps<any>("getChannel", "getDMFromUserId"));
    return found || null;
}

function getSelectedChannelStore(): {
    getChannelId?: () => string | null;
} | null {
    const store = (Stores as Record<string, any>).SelectedChannelStore;
    if (store?.getChannelId) return store;
    const [found] = lookupModule(withProps<any>("getChannelId", "getLastSelectedChannelId"));
    return found || null;
}

export function getActiveToken(): string | null {
    try {
        const token = getAuthStore()?.getToken?.();
        return cleanRawToken(token);
    } catch {
        return null;
    }
}

export function getActiveIdentity(): { userId: string | null; name: string } {
    try {
        const user = getUserStore()?.getCurrentUser?.();
        if (user?.id) {
            return {
                userId: String(user.id),
                name: formatUserLabel(user.globalName, user.username)
            };
        }
    } catch {
        // Ignore store access error.
    }

    const tokId = decodeTokenUserId(getActiveToken());
    if (tokId) return { userId: tokId, name: "Discord User" };
    return { userId: null, name: "Discord User" };
}

export function detectCurrentDmTarget(): { userId: string; name: string; source: "dm" } | null {
    try {
        const channelId = getSelectedChannelStore()?.getChannelId?.();
        if (!channelId) return null;
        const channel = getChannelStore()?.getChannel?.(channelId);
        if (!channel) return null;
        const isDm = typeof channel.isDM === "function" ? channel.isDM() : channel.type === 1;
        if (!isDm) return null;

        const recipientId = channel.getRecipientId?.() ?? channel.recipients?.[0] ?? null;
        if (!recipientId) return null;
        const user = getUserStore()?.getUser?.(String(recipientId));
        const name = user ? formatUserLabel(user.globalName, user.username) : String(recipientId);
        return { userId: String(recipientId), name, source: "dm" };
    } catch {
        return null;
    }
}

export async function loadPersistedState(): Promise<PersistedPluginState> {
    if (!storageRef) return cachedState;
    try {
        const loaded = await storageRef.get();
        const legacyAutoAccept = Boolean(loaded?.policy?.autoAccept);
        const policyAutoAcceptSwap = typeof loaded?.policy?.autoAcceptSwap === "boolean"
            ? loaded.policy.autoAcceptSwap
            : legacyAutoAccept;
        const policyAutoAcceptPossess = typeof loaded?.policy?.autoAcceptPossess === "boolean"
            ? loaded.policy.autoAcceptPossess
            : legacyAutoAccept;
        const policyAutoAccept = policyAutoAcceptSwap && policyAutoAcceptPossess;
        const policyAutoReject = !policyAutoAcceptSwap && !policyAutoAcceptPossess && Boolean(loaded?.policy?.autoReject);
        let deviceId = typeof loaded?.deviceId === "string" ? loaded.deviceId.trim() : "";
        let needsSave = false;
        if (!deviceId) {
            deviceId = `val_${Math.random().toString(36).slice(2, 10)}`;
            needsSave = true;
        }

        cachedState = {
            workerUrl:
                typeof loaded?.workerUrl === "string" && loaded.workerUrl.trim()
                    ? loaded.workerUrl.trim()
                    : DEFAULT_WORKER_URL,
            stack: Array.isArray(loaded?.stack) ? loaded.stack.slice(0, MAX_SESSION_STACK) : [],
            lockout: loaded?.lockout && typeof loaded.lockout === "object" ? loaded.lockout : null,
            policy: {
                autoAcceptSwap: policyAutoAcceptSwap,
                autoAcceptPossess: policyAutoAcceptPossess,
                autoAccept: policyAutoAccept,
                autoReject: policyAutoReject
            },
            blockedRequestUsers: Array.isArray(loaded?.blockedRequestUsers)
                ? loaded.blockedRequestUsers.filter(
                      (user): user is BlockedRequestUser =>
                          Boolean(user && /^\d{15,22}$/.test(user.userId) && typeof user.name === "string")
                  )
                : [],
            syncConfig:
                loaded?.syncConfig && typeof loaded.syncConfig === "object" && loaded.syncConfig.codeHash
                    ? loaded.syncConfig
                    : null,
            deviceId,
            possessOwnerSessions: Array.isArray(loaded?.possessOwnerSessions)
                ? loaded.possessOwnerSessions.filter(
                      (entry): entry is PossessOwnerSession =>
                          Boolean(entry && /^\d{15,22}$/.test(entry.userId) && /^[a-f0-9]{64}$/i.test(entry.roomId) &&
                              /^[a-f0-9]{64}$/i.test(entry.ownerSecret) && /^[a-f0-9]{64}$/i.test(entry.participantSecret))
                  )
                : [],
            possessMemberSessions: Array.isArray(loaded?.possessMemberSessions)
                ? loaded.possessMemberSessions.filter(
                      (entry): entry is PossessMemberSession =>
                          Boolean(entry && /^\d{15,22}$/.test(entry.userId) && /^[a-f0-9]{64}$/i.test(entry.roomId) &&
                              /^[a-f0-9]{64}$/i.test(entry.secret))
                  )
                : []
        };

        if (needsSave) {
            await persistAll();
        }
    } catch {
        // Ignore read failure and retain defaults.
    }
    return cachedState;
}

async function persistAll(): Promise<void> {
    if (!storageRef) return;
    try {
        await storageRef.set(cachedState, true);
    } catch {
        // Ignore write error.
    }
}

export function getWorkerUrl(): string {
    return cachedState.workerUrl || DEFAULT_WORKER_URL;
}

export async function setWorkerUrl(nextUrl: string): Promise<void> {
    const trimmed = nextUrl.trim();
    cachedState = { ...cachedState, workerUrl: trimmed || DEFAULT_WORKER_URL };
    await persistAll();
}

export function getSessionStack(): SavedSession[] {
    return cachedState.stack;
}

export function hasSavedCustomSessions(): boolean {
    return cachedState.stack.length > 0;
}

function hasReturnSessionToken(): boolean {
    return Boolean(cleanRawToken(cachedState.stack[0]?.rawToken || cachedState.lockout?.originalToken));
}

export function getSavedSessionCount(): number {
    return cachedState.stack.length;
}

export function isSwappedSession(): boolean {
    return cachedState.stack.length > 0;
}

export function getLockRecord(): LockRecord | null {
    return cachedState.lockout;
}

export function isSessionLocked(now = Date.now()): boolean {
    return Boolean(cachedState.lockout?.sessionLocked && cachedState.lockout.lockedUntil > now);
}

export function isCooldownActive(now = Date.now()): boolean {
    return Boolean(cachedState.lockout?.lockedUntil && cachedState.lockout.lockedUntil > now);
}

export function getIncomingPolicy(): IncomingPolicy {
    return cachedState.policy;
}

export function getBlockedRequestUsers(): BlockedRequestUser[] {
    return cachedState.blockedRequestUsers;
}

export async function blockRequestUser(userId: string, name: string): Promise<void> {
    const id = userId.trim();
    if (!/^\d{15,22}$/.test(id)) throw new Error("A valid Discord user ID is required.");
    if (id === getActiveIdentity().userId) throw new Error("You cannot block your own account.");
    cachedState = {
        ...cachedState,
        blockedRequestUsers: [
            ...cachedState.blockedRequestUsers.filter(user => user.userId !== id),
            { userId: id, name: name.trim() || id }
        ]
    };
    await persistAll();
}

export async function unblockRequestUser(userId: string): Promise<void> {
    cachedState = {
        ...cachedState,
        blockedRequestUsers: cachedState.blockedRequestUsers.filter(user => user.userId !== userId)
    };
    await persistAll();
}

export function isRequestUserBlocked(userId: string): boolean {
    return cachedState.blockedRequestUsers.some(user => user.userId === userId);
}

export async function setIncomingPolicy(next: Partial<IncomingPolicy>): Promise<IncomingPolicy> {
    let autoAcceptSwap = typeof next.autoAcceptSwap === "boolean"
        ? next.autoAcceptSwap
        : typeof next.autoAccept === "boolean"
            ? next.autoAccept
            : cachedState.policy.autoAcceptSwap;
    let autoAcceptPossess = typeof next.autoAcceptPossess === "boolean"
        ? next.autoAcceptPossess
        : typeof next.autoAccept === "boolean"
            ? next.autoAccept
            : cachedState.policy.autoAcceptPossess;
    let autoReject = typeof next.autoReject === "boolean" ? next.autoReject : cachedState.policy.autoReject;
    if (next.autoAcceptSwap === true || next.autoAcceptPossess === true || next.autoAccept === true) autoReject = false;
    else if (next.autoReject === true) {
        autoAcceptSwap = false;
        autoAcceptPossess = false;
    }
    cachedState = {
        ...cachedState,
        policy: {
            autoAcceptSwap,
            autoAcceptPossess,
            autoAccept: autoAcceptSwap && autoAcceptPossess,
            autoReject: !autoAcceptSwap && !autoAcceptPossess && autoReject
        }
    };
    await persistAll();
    return cachedState.policy;
}

export function getSyncConfig(): SyncConfig | null {
    return cachedState.syncConfig;
}

export function getPossessOwnerSession(userId: string): PossessOwnerSession | null {
    return cachedState.possessOwnerSessions.find(session => session.userId === userId) || null;
}

export async function savePossessOwnerSession(session: PossessOwnerSession): Promise<void> {
    const sessions = cachedState.possessOwnerSessions.filter(item => item.userId !== session.userId);
    cachedState = { ...cachedState, possessOwnerSessions: [...sessions, session].slice(-20) };
    await persistAll();
}

export function getPossessMemberSession(userId: string): PossessMemberSession | null {
    return cachedState.possessMemberSessions.find(session => session.userId === userId) || null;
}

export async function savePossessMemberSession(session: PossessMemberSession): Promise<void> {
    const sessions = cachedState.possessMemberSessions.filter(item => item.userId !== session.userId);
    cachedState = { ...cachedState, possessMemberSessions: [...sessions, session].slice(-20) };
    await persistAll();
}

export async function clearPossessMemberSessions(): Promise<void> {
    cachedState = { ...cachedState, possessMemberSessions: [] };
    await persistAll();
}

export async function setSyncConfig(next: SyncConfig | null): Promise<void> {
    cachedState = { ...cachedState, syncConfig: next };
    await persistAll();
}

export function getSyncDeviceId(): string {
    if (!cachedState.deviceId) {
        cachedState = { ...cachedState, deviceId: `val_${Math.random().toString(36).slice(2, 10)}` };
    }
    return cachedState.deviceId;
}

async function saveStack(stack: SavedSession[]): Promise<void> {
    cachedState = { ...cachedState, stack: stack.slice(0, MAX_SESSION_STACK) };
    await persistAll();
    syncProtectionUi();
}

async function saveLockout(lockout: LockRecord | null): Promise<void> {
    cachedState = { ...cachedState, lockout };
    await persistAll();
    syncProtectionUi();
}

async function applyTokenOnDiscord(cleanToken: string): Promise<void> {
    internalTokenSwitchUntil = Date.now() + 5000;
    try {
        const [authActions] = lookupModule(withProps<{ loginToken: (t: string) => unknown }>("loginToken"));
        if (typeof authActions?.loginToken === "function") {
            try {
                await Promise.resolve(authActions.loginToken(cleanToken));
                for (let i = 0; i < 6; i++) {
                    if (getActiveToken() === cleanToken) return;
                    await new Promise(r => setTimeout(r, 200));
                }
                console.warn("[DiscordSwap] loginToken did not install the requested token; trying fallback.");
            } catch (err) {
                console.warn("[DiscordSwap] loginToken error:", err);
            }
        }

        const [multiActions] = lookupModule(withProps<{ switchAccountToken: (t: string) => unknown }>("switchAccountToken"));
        if (typeof multiActions?.switchAccountToken === "function") {
            try {
                await Promise.resolve(multiActions.switchAccountToken(cleanToken));
                return;
            } catch (err) {
                console.warn("[DiscordSwap] switchAccountToken error:", err);
            }
        }

        await Dispatcher.dispatch({ type: "LOGIN_SUCCESS", token: cleanToken });
        for (let i = 0; i < 5; i++) {
            if (getActiveToken() === cleanToken) return;
            await new Promise(r => setTimeout(r, 200));
        }
        reloadApp();
    } finally {
        markInternalTokenSwitch(8000);
    }
}

export async function switchIntoToken(targetToken: string): Promise<void> {
    const cleanTarget = cleanRawToken(targetToken);
    if (!cleanTarget) {
        showToast("Invalid session token received.", "failure");
        return;
    }

    if (getActiveToken() === cleanTarget || inFlightSwitchToken === cleanTarget) {
        return;
    }

    markInternalTokenSwitch(8000);
    const curToken = getActiveToken();
    if (curToken && curToken !== cleanTarget) {
        const { userId, name } = getActiveIdentity();
        await saveStack([
            ...cachedState.stack,
            {
                rawToken: curToken,
                userId: userId || "unknown",
                name,
                switchedAt: Date.now()
            }
        ]);
    } else if (!curToken && cachedState.stack.length === 0) {
        const originFallback = cleanRawToken(cachedState.syncConfig?.originToken);
        if (originFallback && originFallback !== cleanTarget) {
            await saveStack([
                {
                    rawToken: originFallback,
                    userId: cachedState.syncConfig?.ownerUserId || "unknown",
                    name: cachedState.syncConfig?.ownerUserId || "Original Account",
                    switchedAt: Date.now()
                }
            ]);
        }
    }

    inFlightSwitchToken = cleanTarget;
    try {
        await applyTokenOnDiscord(cleanTarget);
    } finally {
        if (inFlightSwitchToken === cleanTarget) {
            inFlightSwitchToken = null;
        }
    }
}

export async function startTimedLockout(params: {
    lockMinutes: number;
    originalToken: string | null;
    lockedToken: string;
    mode: AllModes;
}): Promise<LockRecord | null> {
    const safeMinutes = clampLockMinutes(params.lockMinutes);
    if (safeMinutes <= 0) return null;
    const record: LockRecord = {
        lockedUntil: Date.now() + safeMinutes * 60_000,
        sessionLocked: true,
        lockMinutes: safeMinutes,
        originalToken: cleanRawToken(params.originalToken),
        lockedToken: cleanRawToken(params.lockedToken),
        mode: params.mode
    };
    await saveLockout(record);
    return record;
}

export async function setExactTimedLockout(params: {
    lockedUntil: number;
    sessionLocked: boolean;
    originalToken: string | null;
    lockedToken: string | null;
    mode: AllModes;
}): Promise<LockRecord | null> {
    if (params.lockedUntil <= Date.now()) {
        await saveLockout(null);
        return null;
    }
    const record: LockRecord = {
        lockedUntil: params.lockedUntil,
        sessionLocked: params.sessionLocked,
        lockMinutes: Math.max(1, Math.ceil((params.lockedUntil - Date.now()) / 60_000)),
        originalToken: cleanRawToken(params.originalToken),
        lockedToken: cleanRawToken(params.lockedToken),
        mode: params.mode
    };
    await saveLockout(record);
    return record;
}

export async function clearAllSyncSessionData(targetReturnToken?: string | null): Promise<void> {
    markInternalTokenSwitch(8000);
    const fallbackOrig = cleanRawToken(targetReturnToken) || cleanRawToken(cachedState.stack[0]?.rawToken);
    await saveStack([]);
    if (fallbackOrig && fallbackOrig !== getActiveToken()) {
        await applyTokenOnDiscord(fallbackOrig);
    }
}

export async function goBackPrevious(): Promise<{
    ok: boolean;
    error?: string;
    restoredToken?: string;
    remainingCount?: number;
}> {
    if (isSessionLocked()) {
        return { ok: false, error: "Session is locked by timer. Use Force Stop to restore original." };
    }
    if (cachedState.stack.length === 0) {
        return { ok: false, error: "No previous session saved." };
    }

    const nextStack = [...cachedState.stack];
    const target = nextStack.pop()!;
    const cleanTarget = cleanRawToken(target.rawToken);
    if (!cleanTarget) {
        await saveStack(nextStack);
        return { ok: false, error: "Saved previous token is invalid." };
    }

    markInternalTokenSwitch(8000);
    await saveStack(nextStack);
    showToast(`Returning to ${target.name}...`, "success");
    await applyTokenOnDiscord(cleanTarget);
    return { ok: true, restoredToken: cleanTarget, remainingCount: nextStack.length };
}

export async function goBackOriginal(): Promise<{ ok: boolean; error?: string }> {
    if (isSessionLocked()) {
        return { ok: false, error: "Session is locked by timer. Use Force Stop to restore original." };
    }
    if (cachedState.stack.length === 0) {
        return { ok: false, error: "No original session saved." };
    }

    const original = cachedState.stack[0];
    const cleanOrig = cleanRawToken(original.rawToken);
    if (!cleanOrig) {
        await saveStack([]);
        return { ok: false, error: "Saved original token is invalid." };
    }

    markInternalTokenSwitch(8000);
    await saveStack([]);
    showToast(`Returning to original account (${original.name})...`, "success");
    await applyTokenOnDiscord(cleanOrig);
    return { ok: true };
}

async function returnToOriginalFromLogout(): Promise<boolean> {
    if (logoutReturnInProgress) return false;
    if (!hasReturnSessionToken()) return false;

    logoutReturnInProgress = true;
    try {
        const result = logoutReturnHandler
            ? await logoutReturnHandler()
            : isSessionLocked() || cachedState.stack.length === 0
              ? await forceStopSwap()
              : await goBackOriginal();
        if (!result.ok) {
            showToast(
                ("error" in result && result.error) || "Failed to return to your original session.",
                "failure"
            );
        }
        return result.ok;
    } catch (error) {
        showToast(
            `Failed to return to your original session: ${error instanceof Error ? error.message : String(error)}`,
            "failure"
        );
        return false;
    } finally {
        logoutReturnInProgress = false;
    }
}

async function returnToOriginalAfterInvalidToken(): Promise<void> {
    if (invalidTokenReturnInProgress || !invalidTokenReturnHandler) return;

    invalidTokenReturnInProgress = true;
    try {
        const result = await invalidTokenReturnHandler();
        if (!result.ok) {
            showToast(result.error || "Failed to return to your original session.", "failure");
        }
    } catch (error) {
        showToast(
            `Failed to return to your original session: ${error instanceof Error ? error.message : String(error)}`,
            "failure"
        );
    } finally {
        invalidTokenReturnInProgress = false;
    }
}

export async function forceStopSwap(): Promise<{
    ok: boolean;
    cooldownRemainingMs: number;
    cooldownUntil: number;
    mode: AllModes | null;
}> {
    const now = Date.now();
    const prevMode = cachedState.lockout?.mode ?? null;
    const prevUntil = cachedState.lockout?.lockedUntil ?? 0;
    const cooldownRemainingMs = prevUntil ? Math.max(0, prevUntil - now) : 0;
    const origToken = cleanRawToken(cachedState.stack[0]?.rawToken || cachedState.lockout?.originalToken);

    if (cachedState.lockout && cooldownRemainingMs > 0) {
        await saveLockout({
            ...cachedState.lockout,
            sessionLocked: false,
            lockedToken: null,
            originalToken: null
        });
    } else {
        await saveLockout(null);
    }

    markInternalTokenSwitch(8000);
    await saveStack([]);

    if (origToken && origToken !== getActiveToken()) {
        await applyTokenOnDiscord(origToken);
    }

    showToast(
        cooldownRemainingMs > 0
            ? "Force stopped! Original account restored (cooldown still active)."
            : "Force stopped! Original account restored.",
        "success"
    );

    return { ok: true, cooldownRemainingMs, cooldownUntil: cooldownRemainingMs > 0 ? prevUntil : 0, mode: prevMode };
}

export async function checkAndHandleLockoutExpiry(onExpiredSession?: () => void): Promise<LockRecord | null> {
    const lock = cachedState.lockout;
    if (!lock) return null;
    const now = Date.now();
    if (lock.lockedUntil > now) return lock;

    const wasSessionLocked = lock.sessionLocked;
    const origToken = cleanRawToken(cachedState.stack[0]?.rawToken || lock.originalToken);

    await saveLockout(null);

    if (wasSessionLocked) {
        markInternalTokenSwitch(8000);
        await saveStack([]);
        if (origToken && origToken !== getActiveToken()) {
            showToast("Timed swap ended! Returning to your original account...", "success");
            await applyTokenOnDiscord(origToken);
        } else {
            showToast("Timed swap lock expired.", "message");
        }
        onExpiredSession?.();
    }

    return null;
}

export async function openOrCreateDmChannel(
    targetUserId: string,
    fallbackName = ""
): Promise<{ channelId: string; targetUserId: string; targetName: string }> {
    const recipientId = String(targetUserId || "").trim();
    if (!/^\d{15,22}$/.test(recipientId)) {
        throw new Error("Invalid target Discord User ID.");
    }

    const token = getActiveToken();
    if (!token) {
        throw new Error("Active session token unavailable.");
    }

    const res = await fetch("https://discord.com/api/v9/users/@me/channels", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: token
        },
        body: JSON.stringify({ recipients: [recipientId] })
    });

    const data = (await res.json().catch(() => null)) as {
        id?: string;
        message?: string;
        recipients?: Array<{ id?: string; username?: string | null; global_name?: string | null }>;
    } | null;

    if (!res.ok || !data?.id) {
        throw new Error(data?.message || `Failed to create/open DM (HTTP ${res.status}).`);
    }

    const channelId = String(data.id);
    const recipient = Array.isArray(data.recipients)
        ? data.recipients.find(r => String(r?.id) === recipientId)
        : undefined;
    const targetName = recipient
        ? formatUserLabel(recipient.global_name, recipient.username)
        : fallbackName || "User";

    try {
        const [chanSel] = lookupModule(withProps<{ selectPrivateChannel: (id: string) => void }>("selectPrivateChannel"));
        if (typeof chanSel?.selectPrivateChannel === "function") {
            chanSel.selectPrivateChannel(channelId);
        } else {
            const [nav] = lookupModule(withProps<{ transitionTo: (path: string) => void }>("transitionTo"));
            nav?.transitionTo?.(`/channels/@me/${channelId}`);
        }
    } catch {
        // Channel created cleanly even if screen transition helper differs on this build.
    }

    return { channelId, targetUserId: recipientId, targetName };
}

function getProtectedActionKind(element: HTMLElement): "logout" | "switch" | null {
    const attributes = [
        element.id,
        element.getAttribute("aria-label") || "",
        element.getAttribute("data-list-item-id") || "",
        element.getAttribute("data-tab-id") || ""
    ].join(" ");
    if (/logout|log[\s_-]?out/i.test(attributes)) return "logout";
    if (/switch[\s_-]?accounts?/i.test(attributes)) return "switch";

    const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
    if (/^(?:log\s*out|logout)$/i.test(text)) return "logout";
    if (/^switch\s+accounts?$/i.test(text)) return "switch";
    return null;
}

function updateProtectedAction(element: HTMLElement): void {
    const kind = getProtectedActionKind(element);
    if (kind === "logout" && hasReturnSessionToken()) {
        element.removeAttribute(PROTECTED_ITEM_ATTR);
    } else if (kind) element.setAttribute(PROTECTED_ITEM_ATTR, kind);
    else element.removeAttribute(PROTECTED_ITEM_ATTR);
}

function scanProtectedActions(root: ParentNode): void {
    if (root instanceof HTMLElement && root.matches(PROTECTED_ACTION_SELECTOR)) {
        updateProtectedAction(root);
    }
    root.querySelectorAll<HTMLElement>(PROTECTED_ACTION_SELECTOR).forEach(updateProtectedAction);
}

function syncProtectionUi(): void {
    if (typeof document === "undefined") return;
    const active = isSessionLocked() || isSwappedSession();
    document.body?.classList.toggle("dswap-locked", isSessionLocked());
    document.body?.classList.toggle("dswap-swapped", isSwappedSession());

    for (const element of document.querySelectorAll<HTMLElement>(`[${PROTECTED_ITEM_ATTR}]`)) {
        if (!active) element.removeAttribute(PROTECTED_ITEM_ATTR);
    }

    if (!active) return;
    scanProtectedActions(document);
}

type NativeSettingConfig = Record<
    string,
    {
        useTitle?: (...args: never[]) => unknown;
        onPress?: (...args: never[]) => unknown;
    }
>;

function getNativeSettingsConfig(): NativeSettingConfig | undefined {
    const [settingsStore] = lookupModule(withProps<{ sConfig?: NativeSettingConfig }>("sConfig"));
    return settingsStore?.sConfig;
}

function isLogoutSetting(settingId: string, settingsConfig?: NativeSettingConfig): boolean {
    if (/logout|log[\s_-]?out/i.test(settingId)) return true;

    const item = settingsConfig?.[settingId];
    const metadata = [
        item?.useTitle?.name,
        item?.useTitle?.toString(),
        item?.onPress?.name,
        item?.onPress?.toString()
    ].join(" ");
    return /logout|log[\s_-]?out/i.test(metadata);
}

function getNativeNodeText(node: ReactNode): string {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(getNativeNodeText).join(" ");
    if (isValidElement<{ children?: ReactNode }>(node)) return getNativeNodeText(node.props.children);
    return "";
}

function interceptNativeLogoutPresses(node: ReactNode): ReactNode {
    if (Array.isArray(node)) return node.map(interceptNativeLogoutPresses);
    if (!isValidElement<NativeFooterElementProps>(node)) return node;

    const children = interceptNativeLogoutPresses(node.props.children);
    const props: Partial<NativeFooterElementProps> = {};
    if (node.props.onPress && /\blog\s*out\b|\blogout\b/i.test(getNativeNodeText(children))) {
        props.onPress = () => void returnToOriginalFromLogout();
    }
    if (children !== node.props.children) props.children = children;
    if (Object.keys(props).length === 0) return node;
    return cloneElement(node, props);
}

function patchNativeSettingsList(component: unknown): void {
    const target = component as NativeSettingsListComponent | null;
    if (typeof target?.type !== "function") return;

    protectionCleanups.push(
        instead(target, "type", ([props], original) => {
            const hasReturnToken = hasReturnSessionToken();
            const shouldHideLogout = isSessionLocked() && !hasReturnToken;
            if (!isSessionLocked() && !hasReturnToken) return original(props);

            const node = props?.node;
            if (!node) return original(props);

            const settingsConfig = getNativeSettingsConfig();
            const sections = node.sections?.map(section => ({
                ...section,
                settings: section.settings?.filter(
                    settingId => !shouldHideLogout || !isLogoutSetting(settingId, settingsConfig)
                )
            }));
            const footer = node.ListFooterComponent;
            const footerName =
                typeof footer === "function"
                    ? footer.name
                    : footer && typeof footer === "object" && "displayName" in footer
                      ? [
                            footer.displayName,
                            "type" in footer && typeof footer.type === "function" ? footer.type.name : ""
                        ].join(" ")
                      : "";
            const isLogoutFooter = /logout|log[\s_-]?out/i.test(footerName);
            const filteredNode = {
                ...node,
                ...(sections ? { sections } : {}),
                ...(isLogoutFooter && shouldHideLogout ? { ListFooterComponent: undefined } : {}),
                ...(hasReturnToken && typeof footer === "function"
                    ? {
                          ListFooterComponent: (props: Record<string, unknown>) =>
                              interceptNativeLogoutPresses(footer(props) as ReactNode)
                      }
                    : {})
            };
            return original({ ...props, node: filteredNode });
        })
    );
}

function patchNativeLogoutSettingActions(settingsConfig?: NativeSettingConfig): void {
    if (!settingsConfig) return;
    for (const [settingId, item] of Object.entries(settingsConfig)) {
        if (!isLogoutSetting(settingId, settingsConfig) || typeof item.onPress !== "function") continue;
        const originalOnPress = item.onPress;
        const wrappedOnPress = (...args: never[]) => {
            if (hasReturnSessionToken()) {
                void returnToOriginalFromLogout();
                return;
            }
            return originalOnPress(...args);
        };
        item.onPress = wrappedOnPress;
        protectionCleanups.push(() => {
            if (item.onPress === wrappedOnPress) item.onPress = originalOnPress;
        });
    }
}

export function installProtectionHooks(): void {
    removeProtectionHooks();

    const patchSettingsLists = () => {
        patchNativeLogoutSettingActions(getNativeSettingsConfig());
        patchNativeSettingsList(SettingListRenderer?.SettingsList);
        patchNativeSettingsList(SettingListRenderer?.SearchableSettingsList);
    };
    if (isSettingsModulesLoaded()) {
        patchSettingsLists();
    } else {
        protectionCleanups.push(onSettingsModulesLoaded(patchSettingsLists));
    }

    if (typeof document !== "undefined") {
        const style = document.createElement("style");
        style.id = PROTECTION_STYLE_ID;
        style.textContent = `
            [${PROTECTED_ITEM_ATTR}] {
                display: none !important;
                pointer-events: none !important;
            }
        `;
        (document.head || document.documentElement).appendChild(style);
        syncProtectionUi();

        if (typeof MutationObserver !== "undefined") {
            const observer = new MutationObserver(records => {
                if (!isSessionLocked() && !isSwappedSession()) return;
                for (const record of records) {
                    if (record.target instanceof HTMLElement) {
                        const action = record.target.closest<HTMLElement>(PROTECTED_ACTION_SELECTOR);
                        if (action) updateProtectedAction(action);
                    }
                    for (const node of record.addedNodes) {
                        if (node instanceof HTMLElement) scanProtectedActions(node);
                    }
                }
            });
            observer.observe(document.documentElement || document, { childList: true, subtree: true });
            protectionCleanups.push(() => observer.disconnect());
        }

        protectionCleanups.push(() => {
            document.getElementById(PROTECTION_STYLE_ID)?.remove();
            document.querySelectorAll(`[${PROTECTED_ITEM_ATTR}]`).forEach(element => {
                element.removeAttribute(PROTECTED_ITEM_ATTR);
            });
            document.body?.classList.remove("dswap-locked", "dswap-swapped");
        });

        const uiGuard = (event: Event) => {
            if (!isSessionLocked() && !isSwappedSession()) return;
            let target = event.target instanceof HTMLElement ? event.target : null;
            while (target && target !== document.body) {
                const action = getProtectedActionKind(target);
                if (action) {
                    event.preventDefault();
                    event.stopPropagation();
                    event.stopImmediatePropagation();
                    if (action === "logout" && hasReturnSessionToken()) {
                        void returnToOriginalFromLogout();
                    } else if (event.type === "click") {
                        showToast("Switch Accounts and Log Out are disabled during active Swap/Lock.", "failure");
                    }
                    return;
                }
                target = target.parentElement;
            }
        };
        document.addEventListener("pointerdown", uiGuard, true);
        document.addEventListener("click", uiGuard, true);
        protectionCleanups.push(() => {
            document.removeEventListener("pointerdown", uiGuard, true);
            document.removeEventListener("click", uiGuard, true);
        });
    }

    // Block account switching and route logout to the saved original session.
    for (const [mod] of lookupModules(withProps<{ switchAccountToken: (...args: any[]) => any }>("switchAccountToken"))) {
        protectionCleanups.push(
            instead(mod, "switchAccountToken", (args, orig) => {
                if (!isInternalTokenSwitchActive() && (isSessionLocked() || isSwappedSession())) {
                    showToast("Switch Accounts is disabled during active Swap/Possess.", "failure");
                    return Promise.resolve(false);
                }
                return orig(...args);
            })
        );
    }

    for (const [mod] of lookupModules(withProps<{ switchAccount: (...args: any[]) => any }>("switchAccount"))) {
        protectionCleanups.push(
            instead(mod, "switchAccount", (args, orig) => {
                if (!isInternalTokenSwitchActive() && (isSessionLocked() || isSwappedSession())) {
                    showToast("Switch Accounts is disabled during active Swap/Possess.", "failure");
                    return Promise.resolve(false);
                }
                return orig(...args);
            })
        );
    }

    for (const [mod] of lookupModules(withProps<{ logout: (...args: any[]) => any }>("logout"))) {
        protectionCleanups.push(
            instead(mod, "logout", (args, orig) => {
                if (logoutReturnInProgress) return Promise.resolve(false);
                if (!isInternalTokenSwitchActive() && hasReturnSessionToken()) {
                    return returnToOriginalFromLogout().then(() => false);
                }
                if (!isInternalTokenSwitchActive() && (isSessionLocked() || isSwappedSession())) {
                    showToast("Log Out is disabled during active Swap/Possess.", "failure");
                    return Promise.resolve(false);
                }
                return orig(...args);
            })
        );
    }

    protectionCleanups.push(
        onFluxEventDispatched("LOGOUT", payload => {
            if (!isInternalTokenSwitchActive() && hasReturnSessionToken()) {
                void returnToOriginalFromLogout();
                return undefined;
            }
            if (!isInternalTokenSwitchActive() && (isSessionLocked() || isSwappedSession())) {
                showToast("Log Out is disabled during active Swap/Possess.", "failure");
                return undefined;
            }
            return payload;
        })
    );

    protectionCleanups.push(
        onFluxEventDispatched<{ code?: number }>("CONNECTION_CLOSED", payload => {
            if (
                isAuthenticationGatewayCloseCode(payload?.code) &&
                (isSwappedSession() || isInternalTokenSwitchActive())
            ) {
                showToast(
                    "Discord rejected the swapped token. Returning to your original account...",
                    "failure"
                );
                void returnToOriginalAfterInvalidToken();
            }
            return payload;
        })
    );

    for (const [httpMod] of lookupModules(
        withProps<{ get: (...args: any[]) => any; post: (...args: any[]) => any; del: (...args: any[]) => any }>(
            "get",
            "post",
            "del"
        )
    )) {
        protectionCleanups.push(
            instead(httpMod, "post", (args, orig) => {
                const req = args[0];
                const rawUrl = typeof req === "string" ? req : String(req?.url ?? "");
                if (/\/auth\/logout\b/i.test(rawUrl)) {
                    if (isInternalTokenSwitchActive()) {
                        return Promise.resolve({ status: 204, ok: true, body: null, text: "" });
                    }
                    if (logoutReturnInProgress) {
                        return Promise.reject(new Error("Logout redirected to the original Discord session."));
                    }
                    if (hasReturnSessionToken()) {
                        void returnToOriginalFromLogout();
                        return Promise.reject(new Error("Logout redirected to the original Discord session."));
                    }
                    if (isSessionLocked() || isSwappedSession()) {
                        showToast("Log Out is disabled during active Swap/Possess.", "failure");
                        return Promise.reject(new Error("Blocked by Discord Swap protection."));
                    }
                }
                return orig(...args);
            })
        );
    }

    if (typeof globalThis.fetch === "function") {
        const origFetch = globalThis.fetch;
        globalThis.fetch = (function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
            const urlStr = typeof input === "string" ? input : input instanceof Request ? input.url : String(input ?? "");
            if (LOGOUT_API_REGEX.test(urlStr)) {
                if (isInternalTokenSwitchActive()) {
                    return Promise.resolve(new Response(null, { status: 204 }));
                }
                if (logoutReturnInProgress) {
                    return Promise.reject(new Error("Logout redirected to the original Discord session."));
                }
                if (hasReturnSessionToken()) {
                    void returnToOriginalFromLogout();
                    return Promise.reject(new Error("Logout redirected to the original Discord session."));
                }
                if (isSessionLocked() || isSwappedSession()) {
                    showToast("Log Out is disabled during active Swap/Possess.", "failure");
                    return Promise.reject(new Error("Blocked by Discord Swap protection."));
                }
            }
            return (origFetch as (...args: any[]) => Promise<Response>).call(globalThis, input, init);
        }) as typeof globalThis.fetch;
        protectionCleanups.push(() => {
            globalThis.fetch = origFetch;
        });
    }

    if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
        const origOpen = XMLHttpRequest.prototype.open;
        const origSend = XMLHttpRequest.prototype.send;
        const xhrUrls = new WeakMap<XMLHttpRequest, string>();

        XMLHttpRequest.prototype.open = function (
            this: XMLHttpRequest,
            method: string,
            url: string | URL,
            asyncFlag?: boolean,
            username?: string | null,
            password?: string | null
        ) {
            xhrUrls.set(this, typeof url === "string" ? url : String(url ?? ""));
            return origOpen.call(this, method, url as string, asyncFlag ?? true, username, password);
        };

        XMLHttpRequest.prototype.send = function (
            this: XMLHttpRequest,
            body?: Document | XMLHttpRequestBodyInit | null
        ) {
            const urlStr = xhrUrls.get(this) || "";
            if (LOGOUT_API_REGEX.test(urlStr)) {
                if (isInternalTokenSwitchActive()) {
                    try {
                        Object.defineProperty(this, "status", { configurable: true, value: 204 });
                        Object.defineProperty(this, "statusText", { configurable: true, value: "No Content" });
                        Object.defineProperty(this, "readyState", { configurable: true, value: 4 });
                        Object.defineProperty(this, "responseText", { configurable: true, value: "" });
                        Object.defineProperty(this, "response", { configurable: true, value: "" });
                        Object.defineProperty(this, "getAllResponseHeaders", { configurable: true, value: () => "" });
                        Object.defineProperty(this, "getResponseHeader", { configurable: true, value: () => null });
                    } catch {}
                    setTimeout(() => {
                        try {
                            this.onreadystatechange?.(new Event("readystatechange"));
                            this.dispatchEvent(new Event("readystatechange"));
                            this.onload?.(new Event("load") as any);
                            this.dispatchEvent(new Event("load"));
                            this.onloadend?.(new Event("loadend") as any);
                            this.dispatchEvent(new Event("loadend"));
                        } catch {}
                    }, 0);
                    return;
                }
                if (logoutReturnInProgress) {
                    throw new Error("Logout redirected to the original Discord session.");
                }
                if (hasReturnSessionToken()) {
                    void returnToOriginalFromLogout();
                    throw new Error("Logout redirected to the original Discord session.");
                }
                if (isSessionLocked() || isSwappedSession()) {
                    showToast("Log Out is disabled during active Swap/Possess.", "failure");
                    throw new Error("Blocked by Discord Swap protection.");
                }
            }
            return origSend.call(this, body);
        };

        protectionCleanups.push(() => {
            XMLHttpRequest.prototype.open = origOpen;
            XMLHttpRequest.prototype.send = origSend;
        });
    }
}

export function removeProtectionHooks(): void {
    for (const cleanup of protectionCleanups) {
        try {
            cleanup();
        } catch {
            // Ignore cleanup failure.
        }
    }
    protectionCleanups = [];
}
