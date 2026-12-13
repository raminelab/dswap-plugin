export const DEFAULT_WORKER_URL = "wss://discord-swap-worker.raminecraft60.workers.dev";
export const REQUEST_TTL_MS = 30_000;
export const MAX_LOCK_MINUTES = 1440;
export const MAX_SESSION_STACK = 20;

export type SwapMode = "swap" | "possess" | "possess_invite";
export type WireSwapMode = "swap" | "request_possess" | "invite_possess";
export type AllModes = SwapMode | "group";

export interface SavedSession {
    rawToken: string;
    userId: string;
    name: string;
    switchedAt: number;
}

export interface LockRecord {
    lockedUntil: number;
    sessionLocked: boolean;
    lockMinutes?: number;
    originalToken: string | null;
    lockedToken: string | null;
    mode: AllModes | null;
}

export interface IncomingPolicy {
    autoAcceptSwap: boolean;
    autoAcceptPossess: boolean;
    /** @deprecated Kept as an aggregate for older UI/code compatibility. */
    autoAccept: boolean;
    autoReject: boolean;
}

export interface BlockedRequestUser {
    userId: string;
    name: string;
}

export interface SyncConfig {
    code: string;
    codeHash: string;
    ownerUserId: string;
    originToken: string;
    lastRev: number;
}

export interface SyncDevice {
    deviceId: string;
    label: string;
}

export interface PossessOwnerSession {
    userId: string;
    roomId: string;
    ownerSecret: string;
    participantSecret: string;
}

export interface PossessMemberSession {
    userId: string;
    roomId: string;
    secret: string;
}

export interface PossessPublicState {
    isOwner: boolean;
    isParticipant: boolean;
    connected: boolean;
    count: number;
}

export interface SyncPayloadState {
    action: "enter" | "back_previous" | "back_original" | "force_stop" | "lock_expired" | "idle";
    targetToken?: string | null;
    targetUserId?: string | null;
    lockUntil?: number;
    sessionLocked?: boolean;
    swapMode?: string | null;
    eventId?: string;
    updatedAt?: number;
}

export interface SyncPublicState {
    paired: boolean;
    code: string | null;
    ownerUserId: string | null;
    connected: boolean;
    deviceCount: number;
    devices: SyncDevice[];
}

export interface PersistedPluginState {
    workerUrl: string;
    stack: SavedSession[];
    lockout: LockRecord | null;
    policy: IncomingPolicy;
    blockedRequestUsers: BlockedRequestUser[];
    syncConfig: SyncConfig | null;
    deviceId: string;
    possessOwnerSessions: PossessOwnerSession[];
    possessMemberSessions: PossessMemberSession[];
}

export interface IncomingSwapRequest {
    reqId: string;
    fromUserId: string;
    fromName: string;
    mode: SwapMode;
    lockMinutes: number;
    expiresAt: number;
    possessSession?: { roomId: string; secret: string };
}

export interface OutgoingSwapRequest {
    reqId: string;
    targetUserId: string;
    targetName: string;
    mode: SwapMode;
    lockMinutes: number;
    expiresAt: number;
}

export interface OnlineDirectoryUser {
    userId: string;
    name: string;
    lastSeen: number;
}

export interface GroupMember {
    userId: string;
    name: string;
    isHost: boolean;
}

export interface GroupRoomState {
    connected: boolean;
    roomCode: string | null;
    isHost: boolean;
    members: GroupMember[];
    error: string | null;
}

export interface SwapStatusBanner {
    kind: "info" | "success" | "error";
    text: string;
    timestamp: number;
}

export interface PartnerTarget {
    userId: string;
    name: string;
    source: "dm" | "manual";
}

export const MODE_COPY: Record<
    SwapMode,
    {
        label: string;
        noun: string;
        incomingTitle: (fromName: string) => string;
        incomingDesc: (fromName: string) => string;
        acceptedToast: (fromName: string) => string;
        requestDesc: (targetName: string) => string;
    }
> = {
    swap: {
        label: "Swap",
        noun: "Swap Request",
        incomingTitle: fromName => `${fromName} wants to swap Discord sessions with you`,
        incomingDesc: () => "Both accounts exchange sessions cleanly across active devices.",
        acceptedToast: fromName => `Swap accepted! Switched into ${fromName}.`,
        requestDesc: targetName => `Swap accounts with ${targetName}. Both sides switch sessions.`
    },
    possess: {
        label: "Request Possess",
        noun: "Possess Request",
        incomingTitle: fromName => `${fromName} wants to use (possess) your Discord session`,
        incomingDesc: fromName => `${fromName} will switch into your account while you stay on yours.`,
        acceptedToast: fromName => `Possess accepted! ${fromName} is now using your session.`,
        requestDesc: targetName => `Use ${targetName}'s session while they remain on theirs.`
    },
    possess_invite: {
        label: "Invite Possess",
        noun: "Possess Invite",
        incomingTitle: fromName => `${fromName} invites you to use (possess) their Discord session`,
        incomingDesc: fromName => `Only you will switch into ${fromName}'s account while they stay on theirs.`,
        acceptedToast: fromName => `Possess invite accepted! Switched into ${fromName}.`,
        requestDesc: targetName => `Let ${targetName} use your session while you stay on yours.`
    }
};

export function normalizeSwapMode(mode: unknown): SwapMode {
    if (mode === "request_possess" || mode === "possess") return "possess";
    if (mode === "invite_possess" || mode === "possess_invite") return "possess_invite";
    return "swap";
}

export function toWireSwapMode(mode: SwapMode): WireSwapMode {
    if (mode === "possess") return "request_possess";
    if (mode === "possess_invite") return "invite_possess";
    return "swap";
}

export const LOCK_PRESETS: ReadonlyArray<{ label: string; minutes: number }> = [
    { label: "No Timer", minutes: 0 },
    { label: "5m", minutes: 5 },
    { label: "15m", minutes: 15 },
    { label: "30m", minutes: 30 },
    { label: "1h", minutes: 60 },
    { label: "6h", minutes: 360 },
    { label: "12h", minutes: 720 },
    { label: "24h", minutes: 1440 }
];

export function clampLockMinutes(raw: unknown): number {
    const n = Math.floor(Number(raw) || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(MAX_LOCK_MINUTES, n);
}

export function formatRemainingTime(ms: number): string {
    const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const pad = (v: number) => String(v).padStart(2, "0");
    if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`;
    return `${minutes}:${pad(seconds)}`;
}

export function cleanRawToken(token: unknown): string | null {
    if (typeof token !== "string") return null;
    const trimmed = token.trim().replace(/^"|"$/g, "");
    return trimmed.length > 0 ? trimmed : null;
}

export function formatWireToken(token: unknown): string | null {
    const clean = cleanRawToken(token);
    return clean ? JSON.stringify(clean) : null;
}

export function decodeTokenUserId(rawToken: unknown): string | null {
    const clean = cleanRawToken(rawToken);
    if (!clean || !clean.includes(".")) return null;
    try {
        const part = clean.split(".")[0];
        const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
        const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
        const decoded = Buffer.from(`${normalized}${pad}`, "base64").toString("utf8");
        return /^\d{15,22}$/.test(decoded) ? decoded : null;
    } catch {
        return null;
    }
}

export function doesLockApplyToRole(mode: AllModes | null | undefined, role: "requester" | "receiver"): boolean {
    if (mode === "possess") return role === "requester";
    if (mode === "possess_invite") return role === "receiver";
    return true;
}

export function normalizeWorkerWsBase(raw: string): string {
    const trimmed = (raw || DEFAULT_WORKER_URL).trim().replace(/\/+$/, "");
    if (!trimmed) return DEFAULT_WORKER_URL;
    if (/^https:\/\//i.test(trimmed)) return trimmed.replace(/^https:\/\//i, "wss://");
    if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, "ws://");
    if (/^wss?:\/\//i.test(trimmed)) return trimmed;
    return `wss://${trimmed}`;
}

export function normalizeWorkerHttpBase(raw: string): string {
    const trimmed = (raw || DEFAULT_WORKER_URL).trim().replace(/\/+$/, "");
    if (!trimmed) return DEFAULT_WORKER_URL.replace(/^wss:\/\//i, "https://");
    if (/^wss:\/\//i.test(trimmed)) return trimmed.replace(/^wss:\/\//i, "https://");
    if (/^ws:\/\//i.test(trimmed)) return trimmed.replace(/^ws:\/\//i, "http://");
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return `https://${trimmed}`;
}

export function generateRoomCode(): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let out = "";
    for (let i = 0; i < 6; i++) {
        out += chars[Math.floor(Math.random() * chars.length)];
    }
    return out;
}
