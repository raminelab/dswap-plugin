/*
 * Discord Swap — Session Switching, Safe Protection Hooks, DM Opener & Policy (Vencord)
 *
 * Reads tokens from Discord's AuthenticationStore (avoiding encrypted safeStorage blobs
 * in Desktop localStorage), stores session history in @api/DataStore, and switches
 * accounts cleanly via Discord's internal `loginToken(cleanToken)` with Web fallback.
 */

import { get as dsGet, set as dsSet } from "@api/DataStore";
import { findByPropsLazy, findStoreLazy } from "@webpack";
import { FluxDispatcher, UserStore } from "@webpack/common";

import {
    type AllModes,
    clampLockMinutes,
    type IncomingPolicy,
    type BlockedRequestUser,
    type LockRecord,
    MAX_SESSION_STACK,
    type PossessMemberSession,
    type PossessOwnerSession,
    type SavedSession,
    type SyncConfig
} from "./types";

const KEY_STACK = "dswap_v2_stack";
const KEY_LOCKOUT = "dswap_v2_lockout";
const KEY_POLICY = "dswap_v2_policy";
const KEY_BLOCKED_USERS = "dswap_v2_blocked_users";
const KEY_SYNC = "dswap_v2_sync";
const KEY_DEVICE_ID = "dswap_v2_device_id";
const KEY_POSSESS_OWNERS = "dswap_v2_possess_owners";
const KEY_POSSESS_MEMBERS = "dswap_v2_possess_members";

const AuthenticationStore = findStoreLazy("AuthenticationStore");
const AuthActions = findByPropsLazy("loginToken");
const NavigationRouter = findByPropsLazy("transitionTo");

const LOCK_STYLE_ID = "dswap-lock-style";
const PROTECTED_ITEM_ATTR = "data-dswap-protected-item";
const PROTECTED_ACTION_SELECTOR = 'button, a, li, [role="menuitem"], [tabindex="0"], [data-list-item-id], [data-tab-id]';
const LOGOUT_API_REGEX = /\/api\/(?:v\d+\/)?auth\/logout\b/i;

let cachedStack: SavedSession[] = [];
let cachedLockout: LockRecord | null = null;
let cachedPolicy: IncomingPolicy = { autoAcceptSwap: false, autoAcceptPossess: false, autoAccept: false, autoReject: false };
let cachedBlockedUsers: BlockedRequestUser[] = [];
let cachedSyncConfig: SyncConfig | null = null;
let cachedDeviceId = "";
let cachedPossessOwnerSessions: PossessOwnerSession[] = [];
let cachedPossessMemberSessions: PossessMemberSession[] = [];
let hooksInstalled = false;
let internalTokenSwitchUntil = 0;
let inFlightSwitchToken: string | null = null;
let invalidTokenReturnInProgress = false;
let invalidTokenReturnHandler: (() => Promise<{ ok: boolean; error?: string }>) | null = null;
let invalidTokenConnectionCleanup: (() => void) | null = null;

export function isInternalTokenSwitchActive(): boolean {
    return Date.now() < internalTokenSwitchUntil;
}

function isAuthenticationGatewayCloseCode(code: number | undefined): boolean {
    return code === 4003 || code === 4004;
}

export function markInternalTokenSwitch(durationMs = 8000): void {
    internalTokenSwitchUntil = Math.max(internalTokenSwitchUntil, Date.now() + durationMs);
}

export function setInvalidTokenReturnHandler(
    handler: (() => Promise<{ ok: boolean; error?: string }>) | null
): void {
    invalidTokenReturnHandler = handler;
}

let origFetch: typeof window.fetch | null = null;
let origXhrOpen: typeof XMLHttpRequest.prototype.open | null = null;
let origXhrSend: typeof XMLHttpRequest.prototype.send | null = null;
let uiGuardHandler: ((ev: Event) => void) | null = null;
let uiObserver: MutationObserver | null = null;

export function formatUserLabel(globalName?: string | null, username?: string | null): string {
    const g = typeof globalName === "string" ? globalName.trim() : "";
    const u = typeof username === "string" ? username.trim() : "";
    if (g && u && g !== u) return `${g} (@${u})`;
    return g || u || "Discord User";
}

export function cleanRawToken(raw: unknown): string | null {
    if (raw == null) return null;
    let s = String(raw).trim();
    for (let i = 0; i < 4; i++) {
        if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
            try {
                const parsed = JSON.parse(s);
                if (typeof parsed === "string") {
                    s = parsed.trim();
                    continue;
                }
            } catch {
                s = s.slice(1, -1).trim();
                continue;
            }
        }
        break;
    }
    return isValidDiscordToken(s) ? s : null;
}

export function decodeTokenUserId(rawToken: unknown): string | null {
    if (rawToken == null) return null;
    const s = String(rawToken).trim().replace(/^"+|"+$/g, "");
    if (!s.includes(".")) return null;
    try {
        const b64 = s.split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
        const decoded = atob(b64);
        return /^\d{15,22}$/.test(decoded) ? decoded : null;
    } catch {
        return null;
    }
}

export function isValidDiscordToken(token: string | null | undefined): boolean {
    if (!token || typeof token !== "string") return false;
    const clean = token.trim();
    // Reject Electron DPAPI safeStorage encrypted strings (`dQw4w9WgXcQ:...`) or malformed blobs
    if (clean.startsWith("dQw4w9WgXcQ:")) return false;
    const parts = clean.split(".");
    if (parts.length < 3) return false;
    return Boolean(decodeTokenUserId(clean));
}

export function formatWireToken(raw: unknown): string | null {
    const clean = cleanRawToken(raw);
    return clean ? JSON.stringify(clean) : null;
}

function withRawLocalStorage<T>(fn: (ls: Storage) => T): T | null {
    try {
        if (typeof window !== "undefined" && window.localStorage) {
            return fn(window.localStorage);
        }
    } catch {
        // Fallback below when Discord hides window.localStorage.
    }

    let iframe: HTMLIFrameElement | null = null;
    try {
        iframe = document.createElement("iframe");
        iframe.style.display = "none";
        (document.body || document.documentElement).appendChild(iframe);
        const ls = iframe.contentWindow?.localStorage;
        if (!ls) return null;
        return fn(ls);
    } catch {
        return null;
    } finally {
        try {
            iframe?.remove();
        } catch {
            // Ignore.
        }
    }
}

export function showToast(message: string, type: "success" | "failure" | "message" = "message"): void {
    try {
        const common = (
            globalThis as {
                Vencord?: {
                    Webpack?: {
                        Common?: {
                            Toasts?: {
                                show?: (opts: { id: string; message: string; type: number }) => void;
                                genId?: () => string;
                                Type?: { SUCCESS?: number; FAILURE?: number; MESSAGE?: number };
                            };
                            showToast?: (message: string, type?: number) => void;
                        };
                    };
                };
            }
        ).Vencord?.Webpack?.Common;

        const ToastsMod = common?.Toasts;
        const typeNum =
            type === "success"
                ? (ToastsMod?.Type?.SUCCESS ?? 1)
                : type === "failure"
                  ? (ToastsMod?.Type?.FAILURE ?? 2)
                  : (ToastsMod?.Type?.MESSAGE ?? 0);

        if (typeof common?.showToast === "function") {
            common.showToast(message, typeNum);
            return;
        }
        if (typeof ToastsMod?.show === "function") {
            ToastsMod.show({
                id: typeof ToastsMod.genId === "function" ? ToastsMod.genId() : String(Date.now()),
                message,
                type: typeNum
            });
            return;
        }
    } catch {
        // Fallback to floating DOM toast below.
    }

    try {
        if (typeof document === "undefined") return;
        document.getElementById("dswap-vencord-toast")?.remove();
        const borderColor = type === "success" ? "#23a55a" : type === "failure" ? "#da373c" : "#5865f2";

        const toast = document.createElement("div");
        toast.id = "dswap-vencord-toast";
        Object.assign(toast.style, {
            position: "fixed",
            top: "20px",
            right: "20px",
            zIndex: "999999",
            maxWidth: "360px",
            padding: "10px 14px",
            borderRadius: "8px",
            background: "#1e1f22",
            color: "#ffffff",
            borderLeft: `4px solid ${borderColor}`,
            boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
            fontSize: "13px",
            fontWeight: "600",
            lineHeight: "1.4",
            pointerEvents: "none"
        });
        toast.textContent = message;
        (document.body || document.documentElement).appendChild(toast);
        setTimeout(() => toast.remove(), 4200);
    } catch {
        console.log("[DiscordSwap]", message);
    }
}

export function getActiveToken(): string | null {
    // Prefer AuthenticationStore first — Desktop Electron encrypts localStorage tokens via safeStorage.
    try {
        const fromStore = AuthenticationStore?.getToken?.();
        const cleanFromStore = cleanRawToken(fromStore);
        if (cleanFromStore) return cleanFromStore;
    } catch {
        // Store might not be ready yet.
    }

    const fromStorage = withRawLocalStorage(ls => ls.getItem("token"));
    const cleanFromStorage = cleanRawToken(fromStorage);
    if (cleanFromStorage) return cleanFromStorage;

    return null;
}

export function getActiveIdentity(): { userId: string | null; name: string } {
    try {
        const user = UserStore?.getCurrentUser?.() as
            | { id?: string; username?: string | null; globalName?: string | null }
            | undefined;
        if (user?.id) {
            return {
                userId: String(user.id),
                name: formatUserLabel(user.globalName, user.username)
            };
        }
    } catch {
        // Ignore store access errors.
    }

    const tokId = decodeTokenUserId(getActiveToken());
    if (tokId) {
        return { userId: tokId, name: "Discord User" };
    }

    return { userId: null, name: "Discord User" };
}

export function getSessionStack(): SavedSession[] {
    return cachedStack;
}

export function hasSavedCustomSessions(): boolean {
    return cachedStack.length > 0;
}

export function getSavedSessionCount(): number {
    return cachedStack.length;
}

export async function loadPersistedState(): Promise<{
    stack: SavedSession[];
    lockout: LockRecord | null;
    policy: IncomingPolicy;
    syncConfig: SyncConfig | null;
    deviceId: string;
}> {
    const [stackRaw, lockoutRaw, policyRaw, blockedUsersRaw, syncRaw, devIdRaw, possessOwnersRaw, possessMembersRaw] = await Promise.all([
        dsGet<SavedSession[]>(KEY_STACK),
        dsGet<LockRecord | null>(KEY_LOCKOUT),
        dsGet<Partial<IncomingPolicy> | null>(KEY_POLICY),
        dsGet<BlockedRequestUser[] | null>(KEY_BLOCKED_USERS),
        dsGet<SyncConfig | null>(KEY_SYNC),
        dsGet<string | null>(KEY_DEVICE_ID),
        dsGet<PossessOwnerSession[] | null>(KEY_POSSESS_OWNERS),
        dsGet<PossessMemberSession[] | null>(KEY_POSSESS_MEMBERS)
    ]);

    cachedStack = Array.isArray(stackRaw) ? stackRaw : [];
    cachedLockout = lockoutRaw && typeof lockoutRaw === "object" ? lockoutRaw : null;
    cachedSyncConfig = syncRaw && typeof syncRaw === "object" && syncRaw.codeHash ? syncRaw : null;
    cachedPossessOwnerSessions = Array.isArray(possessOwnersRaw)
        ? possessOwnersRaw.filter(
              session =>
                  Boolean(session && /^\d{15,22}$/.test(session.userId) && /^[a-f0-9]{64}$/i.test(session.roomId) &&
                      /^[a-f0-9]{64}$/i.test(session.ownerSecret) && /^[a-f0-9]{64}$/i.test(session.participantSecret))
          )
        : [];
    cachedPossessMemberSessions = Array.isArray(possessMembersRaw)
        ? possessMembersRaw.filter(
              session =>
                  Boolean(session && /^\d{15,22}$/.test(session.userId) && /^[a-f0-9]{64}$/i.test(session.roomId) &&
                      /^[a-f0-9]{64}$/i.test(session.secret))
          )
        : [];

    if (typeof devIdRaw === "string" && devIdRaw.trim()) {
        cachedDeviceId = devIdRaw.trim();
    } else {
        cachedDeviceId = `vc_${Math.random().toString(36).slice(2, 10)}`;
        await dsSet(KEY_DEVICE_ID, cachedDeviceId);
    }

    const legacyAutoAccept = Boolean(policyRaw?.autoAccept);
    const autoAcceptSwap = typeof policyRaw?.autoAcceptSwap === "boolean"
        ? policyRaw.autoAcceptSwap
        : legacyAutoAccept;
    const autoAcceptPossess = typeof policyRaw?.autoAcceptPossess === "boolean"
        ? policyRaw.autoAcceptPossess
        : legacyAutoAccept;
    const autoAccept = autoAcceptSwap && autoAcceptPossess;
    const autoReject = !autoAcceptSwap && !autoAcceptPossess && Boolean(policyRaw?.autoReject);
    cachedPolicy = { autoAcceptSwap, autoAcceptPossess, autoAccept, autoReject };
    cachedBlockedUsers = Array.isArray(blockedUsersRaw)
        ? blockedUsersRaw.filter(user => user && /^\d{15,22}$/.test(user.userId) && typeof user.name === "string")
        : [];

    syncUiProtectionClasses();
    return {
        stack: cachedStack,
        lockout: cachedLockout,
        policy: cachedPolicy,
        syncConfig: cachedSyncConfig,
        deviceId: cachedDeviceId
    };
}

export function getSyncConfig(): SyncConfig | null {
    return cachedSyncConfig;
}

export function getPossessOwnerSession(userId: string): PossessOwnerSession | null {
    return cachedPossessOwnerSessions.find(session => session.userId === userId) || null;
}

export async function savePossessOwnerSession(session: PossessOwnerSession): Promise<void> {
    cachedPossessOwnerSessions = [...cachedPossessOwnerSessions.filter(item => item.userId !== session.userId), session].slice(-20);
    await dsSet(KEY_POSSESS_OWNERS, cachedPossessOwnerSessions);
}

export function getPossessMemberSession(userId: string): PossessMemberSession | null {
    return cachedPossessMemberSessions.find(session => session.userId === userId) || null;
}

export async function savePossessMemberSession(session: PossessMemberSession): Promise<void> {
    cachedPossessMemberSessions = [...cachedPossessMemberSessions.filter(item => item.userId !== session.userId), session].slice(-20);
    await dsSet(KEY_POSSESS_MEMBERS, cachedPossessMemberSessions);
}

export async function clearPossessMemberSessions(): Promise<void> {
    cachedPossessMemberSessions = [];
    await dsSet(KEY_POSSESS_MEMBERS, cachedPossessMemberSessions);
}

export function getSyncDeviceId(): string {
    if (!cachedDeviceId) {
        cachedDeviceId = `vc_${Math.random().toString(36).slice(2, 10)}`;
    }
    return cachedDeviceId;
}

export async function setSyncConfig(next: SyncConfig | null): Promise<void> {
    cachedSyncConfig = next;
    await dsSet(KEY_SYNC, cachedSyncConfig);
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
    const fallbackOrig = cleanRawToken(targetReturnToken) || cleanRawToken(cachedStack[0]?.rawToken);
    await saveStack([]);
    if (fallbackOrig && fallbackOrig !== getActiveToken()) {
        await applyTokenOnDiscord(fallbackOrig);
    }
}

export function getLockRecord(): LockRecord | null {
    return cachedLockout;
}

export function getIncomingPolicy(): IncomingPolicy {
    return cachedPolicy;
}

export function getBlockedRequestUsers(): BlockedRequestUser[] {
    return cachedBlockedUsers;
}

export async function blockRequestUser(userId: string, name: string): Promise<void> {
    const id = userId.trim();
    if (!/^\d{15,22}$/.test(id)) throw new Error("A valid Discord user ID is required.");
    if (id === getActiveIdentity().userId) throw new Error("You cannot block your own account.");
    cachedBlockedUsers = [
        ...cachedBlockedUsers.filter(user => user.userId !== id),
        { userId: id, name: name.trim() || id }
    ];
    await dsSet(KEY_BLOCKED_USERS, cachedBlockedUsers);
}

export async function unblockRequestUser(userId: string): Promise<void> {
    cachedBlockedUsers = cachedBlockedUsers.filter(user => user.userId !== userId);
    await dsSet(KEY_BLOCKED_USERS, cachedBlockedUsers);
}

export function isRequestUserBlocked(userId: string): boolean {
    return cachedBlockedUsers.some(user => user.userId === userId);
}

export async function setIncomingPolicy(next: Partial<IncomingPolicy>): Promise<IncomingPolicy> {
    let autoAcceptSwap = typeof next.autoAcceptSwap === "boolean"
        ? next.autoAcceptSwap
        : typeof next.autoAccept === "boolean"
            ? next.autoAccept
            : cachedPolicy.autoAcceptSwap;
    let autoAcceptPossess = typeof next.autoAcceptPossess === "boolean"
        ? next.autoAcceptPossess
        : typeof next.autoAccept === "boolean"
            ? next.autoAccept
            : cachedPolicy.autoAcceptPossess;
    let autoReject = typeof next.autoReject === "boolean" ? next.autoReject : cachedPolicy.autoReject;

    if (next.autoAcceptSwap === true || next.autoAcceptPossess === true || next.autoAccept === true) {
        autoReject = false;
    } else if (next.autoReject === true) {
        autoAcceptSwap = false;
        autoAcceptPossess = false;
    }

    cachedPolicy = {
        autoAcceptSwap: Boolean(autoAcceptSwap),
        autoAcceptPossess: Boolean(autoAcceptPossess),
        autoAccept: Boolean(autoAcceptSwap && autoAcceptPossess),
        autoReject: !autoAcceptSwap && !autoAcceptPossess && Boolean(autoReject)
    };
    await dsSet(KEY_POLICY, cachedPolicy);
    return cachedPolicy;
}

export function isSwappedSession(): boolean {
    return cachedStack.length > 0;
}

export function isSessionLocked(now = Date.now()): boolean {
    return Boolean(cachedLockout?.sessionLocked && cachedLockout.lockedUntil > now);
}

export function isCooldownActive(now = Date.now()): boolean {
    return Boolean(cachedLockout?.lockedUntil && cachedLockout.lockedUntil > now);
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
    if (kind) element.setAttribute(PROTECTED_ITEM_ATTR, kind);
    else element.removeAttribute(PROTECTED_ITEM_ATTR);
}

function scanProtectedActions(root: ParentNode): void {
    if (root instanceof HTMLElement && root.matches(PROTECTED_ACTION_SELECTOR)) {
        updateProtectedAction(root);
    }
    root.querySelectorAll<HTMLElement>(PROTECTED_ACTION_SELECTOR).forEach(updateProtectedAction);
}

function syncUiProtectionClasses(): void {
    if (typeof document === "undefined") return;
    const active = isSessionLocked() || isSwappedSession();
    document.body?.classList.toggle("dswap-locked", isSessionLocked());
    document.body?.classList.toggle("dswap-swapped", cachedStack.length > 0);

    for (const element of document.querySelectorAll<HTMLElement>(`[${PROTECTED_ITEM_ATTR}]`)) {
        if (!active) element.removeAttribute(PROTECTED_ITEM_ATTR);
    }

    if (!active) return;
    scanProtectedActions(document);
}

async function saveStack(stack: SavedSession[]): Promise<void> {
    cachedStack = stack.slice(0, MAX_SESSION_STACK);
    await dsSet(KEY_STACK, cachedStack);
    syncUiProtectionClasses();
}

async function saveLockout(lockout: LockRecord | null): Promise<void> {
    cachedLockout = lockout;
    await dsSet(KEY_LOCKOUT, cachedLockout);
    syncUiProtectionClasses();
}

function resolveLoginTokenFn(): ((token: string, ...rest: unknown[]) => unknown) | null {
    try {
        if (typeof AuthActions?.loginToken === "function") {
            return AuthActions.loginToken.bind(AuthActions);
        }
    } catch {
        // Ignore lazy proxy miss.
    }

    try {
        const wp = (globalThis as { Vencord?: { Webpack?: { findByProps?: (...props: string[]) => any } } }).Vencord
            ?.Webpack;
        const mod = wp?.findByProps?.("loginToken");
        if (typeof mod?.loginToken === "function") {
            return mod.loginToken.bind(mod);
        }
    } catch {
        // Ignore.
    }

    return null;
}

async function applyTokenOnDiscord(cleanToken: string): Promise<void> {
    internalTokenSwitchUntil = Date.now() + 5000;
    const loginFn = resolveLoginTokenFn();
    try {
        if (loginFn) {
            try {
                await Promise.resolve(loginFn(cleanToken));
                // Verify AuthenticationStore switched; give Gateway a moment to settle
                for (let i = 0; i < 6; i++) {
                    if (cleanRawToken(AuthenticationStore?.getToken?.()) === cleanToken) {
                        return;
                    }
                    await new Promise(r => setTimeout(r, 200));
                }
                console.warn("[DiscordSwap] loginToken did not install the requested token; trying fallback.");
            } catch (err) {
                console.warn("[DiscordSwap] loginToken error:", err);
            }
        }

        // Fallback for Web / browser builds where localStorage stores plaintext token
        withRawLocalStorage(ls => {
            ls.setItem("token", JSON.stringify(cleanToken));
            const uid = decodeTokenUserId(cleanToken);
            if (uid) ls.setItem("user_id_cache", JSON.stringify(uid));
        });
        window.location.reload();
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
        const nextStack = [
            ...cachedStack,
            {
                rawToken: curToken,
                userId,
                name,
                switchedAt: Date.now()
            }
        ];
        await saveStack(nextStack);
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

export async function goBackPrevious(): Promise<{
    ok: boolean;
    error?: string;
    restoredToken?: string;
    remainingCount?: number;
}> {
    if (isSessionLocked()) {
        return { ok: false, error: "Session is locked by timer. Use Force Stop to restore original." };
    }
    if (cachedStack.length === 0) {
        return { ok: false, error: "No previous session saved." };
    }

    const nextStack = [...cachedStack];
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
    if (cachedStack.length === 0) {
        return { ok: false, error: "No original session saved." };
    }

    const original = cachedStack[0];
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
    const prevMode = cachedLockout?.mode ?? null;
    const prevUntil = cachedLockout?.lockedUntil ?? 0;
    const cooldownRemainingMs = prevUntil ? Math.max(0, prevUntil - now) : 0;
    const origToken = cleanRawToken(cachedStack[0]?.rawToken || cachedLockout?.originalToken);

    if (cachedLockout && cooldownRemainingMs > 0) {
        await saveLockout({
            ...cachedLockout,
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
    if (!cachedLockout) return null;
    const now = Date.now();
    if (cachedLockout.lockedUntil > now) {
        return cachedLockout;
    }

    const wasSessionLocked = cachedLockout.sessionLocked;
    const origToken = cleanRawToken(cachedStack[0]?.rawToken || cachedLockout.originalToken);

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

    const data = (await res.json().catch(() => null)) as
        | {
              id?: string;
              message?: string;
              recipients?: Array<{ id?: string; username?: string | null; global_name?: string | null }>;
          }
        | null;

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
        if (typeof NavigationRouter?.transitionTo === "function") {
            NavigationRouter.transitionTo(`/channels/@me/${channelId}`);
        } else {
            const link = document.querySelector<HTMLElement>(`a[href="/channels/@me/${channelId}"]`);
            if (link) {
                link.click();
            } else {
                window.location.href = `https://discord.com/channels/@me/${channelId}`;
            }
        }
    } catch {
        window.location.href = `https://discord.com/channels/@me/${channelId}`;
    }

    return { channelId, targetUserId: recipientId, targetName };
}

export function installProtectionHooks(): void {
    if (hooksInstalled) return;
    hooksInstalled = true;

    const onLogout = () => {
        if (!isInternalTokenSwitchActive() && (isSwappedSession() || cachedLockout?.originalToken)) {
            void returnToOriginalAfterInvalidToken();
        }
    };

    const onConnectionClosed = (payload?: { code?: number }) => {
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
    };
    FluxDispatcher.subscribe("LOGOUT", onLogout);
    FluxDispatcher.subscribe("CONNECTION_CLOSED", onConnectionClosed);
    invalidTokenConnectionCleanup = () => {
        FluxDispatcher.unsubscribe("LOGOUT", onLogout);
        FluxDispatcher.unsubscribe("CONNECTION_CLOSED", onConnectionClosed);
    };

    if (!document.getElementById(LOCK_STYLE_ID)) {
        const style = document.createElement("style");
        style.id = LOCK_STYLE_ID;
        style.textContent = `
            [${PROTECTED_ITEM_ATTR}],
            body.dswap-swapped [id^="popout_"] [aria-label*="Switch Accounts" i],
            body.dswap-swapped [id^="popout_"] [id*="switch-account" i],
            body.dswap-swapped [role="menuitem"][id*="account-switch" i],
            body.dswap-swapped [role="menuitem"][id*="logout" i],
            body.dswap-swapped [data-list-item-id*="logout" i],
            body.dswap-swapped [data-tab-id*="logout" i],
            body.dswap-swapped [aria-label*="Log Out" i],
            body.dswap-swapped [aria-label*="Logout" i],
            body.dswap-locked [id^="popout_"] [aria-label*="Switch Accounts" i],
            body.dswap-locked [id^="popout_"] [id*="switch-account" i],
            body.dswap-locked [role="menuitem"][id*="account-switch" i],
            body.dswap-locked [role="menuitem"][id*="logout" i],
            body.dswap-locked [data-list-item-id*="logout" i],
            body.dswap-locked [data-tab-id*="logout" i],
            body.dswap-locked [aria-label*="Log Out" i],
            body.dswap-locked [aria-label*="Logout" i] {
                display: none !important;
                pointer-events: none !important;
            }
        `;
        (document.head || document.documentElement).appendChild(style);
    }

    syncUiProtectionClasses();
    if (typeof MutationObserver !== "undefined") {
        uiObserver = new MutationObserver(records => {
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
        uiObserver.observe(document.documentElement || document, { childList: true, subtree: true });
    }

    uiGuardHandler = (ev: Event) => {
        if (!isSessionLocked() && !isSwappedSession()) return;
        let target = ev.target instanceof HTMLElement ? ev.target : null;
        while (target && target !== document.body) {
            if (getProtectedActionKind(target)) {
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
                if (ev.type === "click") {
                    showToast("Switch Accounts and Log Out are disabled during active Swap/Lock.", "failure");
                }
                return;
            }
            target = target.parentElement;
        }
    };
    document.addEventListener("pointerdown", uiGuardHandler, true);
    document.addEventListener("click", uiGuardHandler, true);

    origFetch = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
        const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
        if (method === "POST" && LOGOUT_API_REGEX.test(url)) {
            if (isInternalTokenSwitchActive()) {
                return new Response(null, { status: 204 });
            }
            if (isSessionLocked() || isSwappedSession()) {
                showToast("Log Out is disabled during active Swap/Lock.", "failure");
                return new Response(JSON.stringify({ message: "Blocked by Discord Swap protection" }), {
                    status: 403,
                    headers: { "Content-Type": "application/json" }
                });
            }
        }
        return origFetch!(input, init);
    };

    const blockedRequests = new WeakSet<XMLHttpRequest>();
    const silencedSwitchRequests = new WeakSet<XMLHttpRequest>();
    origXhrOpen = XMLHttpRequest.prototype.open;
    origXhrSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (
        this: XMLHttpRequest,
        method: string,
        url: string | URL,
        asyncFlag = true,
        username?: string | null,
        password?: string | null
    ) {
        const urlStr = typeof url === "string" ? url : String(url);
        if (method?.toUpperCase() === "POST" && LOGOUT_API_REGEX.test(urlStr)) {
            if (isInternalTokenSwitchActive()) {
                silencedSwitchRequests.add(this);
            } else if (isSessionLocked() || isSwappedSession()) {
                blockedRequests.add(this);
            }
        }
        return origXhrOpen!.call(this, method, url, asyncFlag, username, password);
    };

    XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
        if (silencedSwitchRequests.has(this)) {
            queueMicrotask(() => {
                try {
                    Object.defineProperty(this, "status", { configurable: true, value: 204 });
                    Object.defineProperty(this, "statusText", { configurable: true, value: "No Content" });
                    Object.defineProperty(this, "readyState", { configurable: true, value: 4 });
                    Object.defineProperty(this, "responseText", { configurable: true, value: "" });
                    Object.defineProperty(this, "response", { configurable: true, value: "" });
                    Object.defineProperty(this, "getAllResponseHeaders", { configurable: true, value: () => "" });
                    Object.defineProperty(this, "getResponseHeader", { configurable: true, value: () => null });
                    this.onreadystatechange?.(new Event("readystatechange"));
                    this.onload?.(new ProgressEvent("load"));
                    this.onloadend?.(new ProgressEvent("loadend"));
                } catch {}
                this.dispatchEvent(new Event("readystatechange"));
                this.dispatchEvent(new ProgressEvent("load"));
                this.dispatchEvent(new ProgressEvent("loadend"));
            });
            return;
        }
        if (blockedRequests.has(this)) {
            showToast("Log Out is disabled during active Swap/Lock.", "failure");
            queueMicrotask(() => {
                this.dispatchEvent(new ProgressEvent("error"));
                this.dispatchEvent(new ProgressEvent("loadend"));
            });
            return;
        }
        return origXhrSend!.call(this, body);
    };
}

export function removeProtectionHooks(): void {
    if (!hooksInstalled) return;
    hooksInstalled = false;

    invalidTokenConnectionCleanup?.();
    invalidTokenConnectionCleanup = null;

    document.getElementById(LOCK_STYLE_ID)?.remove();
    document.body?.classList.remove("dswap-locked", "dswap-swapped");

    if (uiGuardHandler) {
        document.removeEventListener("pointerdown", uiGuardHandler, true);
        document.removeEventListener("click", uiGuardHandler, true);
        uiGuardHandler = null;
    }
    uiObserver?.disconnect();
    uiObserver = null;
    document.querySelectorAll(`[${PROTECTED_ITEM_ATTR}]`).forEach(element => {
        element.removeAttribute(PROTECTED_ITEM_ATTR);
    });
    if (origFetch) {
        window.fetch = origFetch;
        origFetch = null;
    }
    if (origXhrOpen) {
        XMLHttpRequest.prototype.open = origXhrOpen;
        origXhrOpen = null;
    }
    if (origXhrSend) {
        XMLHttpRequest.prototype.send = origXhrSend;
        origXhrSend = null;
    }
}
