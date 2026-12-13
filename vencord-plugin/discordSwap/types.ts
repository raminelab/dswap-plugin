/*
 * Discord Swap — Vencord Plugin Shared Types & Constants
 */

export const DEFAULT_WORKER_URL = "wss://discord-swap-worker.raminecraft60.workers.dev";
export const REQUEST_TIMEOUT_MS = 30_000;
export const MAX_SESSION_STACK = 20;

export type SwapMode = "swap" | "request_possess" | "invite_possess";
export type AllModes = SwapMode | "group_swap";
export type SwapRole = "sender" | "receiver";

export interface SavedSession {
    rawToken: string;
    userId: string | null;
    name: string;
    switchedAt: number;
}

export interface LockRecord {
    lockedUntil: number;
    sessionLocked: boolean;
    lockMinutes: number;
    originalToken: string | null;
    lockedToken: string | null;
    mode: AllModes;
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

export interface MultiAccountBackup {
    tokensRaw: string | null;
    usersRaw: string | null;
    orderRaw: string | null;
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

export interface OnlineDirectoryUser {
    userId: string;
    name: string;
    updatedAt?: number;
}

export interface SyncDevice {
    deviceId: string;
    deviceLabel: string;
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

export interface SyncConfig {
    code: string;
    codeHash: string;
    ownerUserId: string | null;
    originToken: string | null;
    lastRev: number;
}

export interface SyncPayloadState {
    action: "idle" | "enter" | "back_previous" | "back_original" | "force_stop" | "lock_expired";
    targetToken: string | null;
    targetUserId: string | null;
    lockUntil: number;
    sessionLocked: boolean;
    swapMode: AllModes | null;
    eventId?: string | null;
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

export interface IncomingSwapRequest {
    reqId: string;
    fromUserId: string;
    fromName: string;
    mode: SwapMode;
    lockMinutes: number;
    expiresAt: number;
    originalToken: string | null;
    possessSession?: { roomId: string; secret: string };
}

export interface OutgoingSwapRequest {
    reqId: string;
    mode: SwapMode;
    lockMinutes: number;
    targetUserId: string;
    targetName: string;
    expiresAt: number;
    connId: string;
}

export interface SwapStatusBanner {
    kind: "info" | "success" | "warning" | "error";
    text: string;
    timestamp: number;
}

export interface PartnerTarget {
    userId: string;
    name: string;
    source: "dm" | "manual";
}

export interface NativeWsEvent {
    seq: number;
    connId: string;
    type: "open" | "message" | "close" | "error";
    data?: string;
    code?: number;
    reason?: string;
}

export interface ModeCopy {
    noun: string;
    actionLabel: string;
    incomingTitle: (senderName: string) => string;
    acceptedSender: (partnerName: string) => string;
    acceptedReceiver: string;
    completedReceiver: string;
}

export const MODE_COPY: Record<SwapMode, ModeCopy> = {
    swap: {
        noun: "Swap",
        actionLabel: "Swap Accounts",
        incomingTitle: senderName => `${senderName} wants to SWAP accounts with you!`,
        acceptedSender: partnerName => `${partnerName} accepted! Switching to their session...`,
        acceptedReceiver: "Accepted! Switching to your partner's session...",
        completedReceiver: "Swap completed! Entering your partner's session..."
    },
    request_possess: {
        noun: "Possess Request",
        actionLabel: "Possess Your Account",
        incomingTitle: senderName => `${senderName} wants to POSSESS your account!`,
        acceptedSender: partnerName => `${partnerName} accepted! Possessing their session...`,
        acceptedReceiver: "Accepted! Partner is now entering your session.",
        completedReceiver: ""
    },
    invite_possess: {
        noun: "Possess Invite",
        actionLabel: "Offer Their Account To You",
        incomingTitle: senderName => `${senderName} invites you to POSSESS their account!`,
        acceptedSender: partnerName => `${partnerName} accepted! Giving them your session...`,
        acceptedReceiver: "Accepted! Waiting for partner's session...",
        completedReceiver: "Possession started! Entering your partner's session..."
    }
};

export function normalizeSwapMode(mode: unknown): SwapMode {
    if (mode === "request_possess" || mode === "possess") return "request_possess";
    if (mode === "invite_possess" || mode === "possess_invite") return "invite_possess";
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

export function clampLockMinutes(minutes: unknown): number {
    const num = Math.floor(Number(minutes));
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.min(1440, num);
}

export function doesLockApplyToRole(mode: AllModes, role: SwapRole): boolean {
    if (mode === "swap" || mode === "group_swap") return role === "sender" || role === "receiver";
    if (mode === "request_possess") return role === "sender";
    if (mode === "invite_possess") return role === "receiver";
    return false;
}

export function formatLockDuration(minutes: number): string {
    if (!minutes || minutes <= 0) return "No Timer";
    if (minutes >= 60 && minutes % 60 === 0) {
        const hrs = minutes / 60;
        return `${hrs} ${hrs === 1 ? "hour" : "hours"}`;
    }
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

export function formatRemainingTime(ms: number): string {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

export function describeLockRule(mode: AllModes, lockMinutes: number, forRole: SwapRole): string {
    if (lockMinutes <= 0) return "No timer (free to go back anytime).";
    const dur = formatLockDuration(lockMinutes);
    if (mode === "swap" || mode === "group_swap") {
        return `Timed ${dur} — Both parties locked until timer ends (Force Stop available).`;
    }
    if (doesLockApplyToRole(mode, forRole)) {
        return `Timed ${dur} — You will be locked in the possessed session for ${dur}.`;
    }
    return `Timed ${dur} — Your partner will stay locked for ${dur}.`;
}
