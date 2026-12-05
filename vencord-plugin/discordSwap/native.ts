/*
 * Discord Swap — Vencord Native Helper (Electron Main Process)
 *
 * Executes HTTP status/directory fetches and WebSocket connections outside Discord's
 * renderer Content Security Policy so default and custom Worker URLs always work.
 */

import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { ConnectSrc, CspPolicies } from "@main/csp";
import type { IpcMainInvokeEvent } from "electron";

import type { NativeWsEvent, OnlineDirectoryUser } from "./types";

try {
    CspPolicies["discord-swap-worker.raminecraft60.workers.dev"] = ConnectSrc;
    CspPolicies["*.workers.dev"] = ConnectSrc;
} catch {
    // Ignore if CSP map is unavailable or read-only.
}

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_QUEUED_EVENTS = 400;

interface ManagedSocket {
    sendText(data: string): void;
    close(code?: number, reason?: string): void;
    isOpen(): boolean;
}

class RawNodeWebSocket implements ManagedSocket {
    private socket: net.Socket | tls.TLSSocket | null = null;
    private buffer = Buffer.alloc(0);
    private handshakeDone = false;
    private open = false;
    private closed = false;
    private fragmentedOpcode = 0;
    private fragmentChunks: Buffer[] = [];

    constructor(
        urlStr: string,
        private readonly handlers: {
            onOpen: () => void;
            onMessage: (data: string) => void;
            onClose: (code: number, reason: string) => void;
            onError: (message: string) => void;
        }
    ) {
        this.connect(urlStr);
    }

    isOpen(): boolean {
        return this.open && !this.closed;
    }

    private connect(urlStr: string): void {
        let parsed: URL;
        try {
            parsed = new URL(urlStr);
        } catch (err) {
            this.fail(`Invalid WebSocket URL: ${(err as Error).message}`);
            return;
        }

        const isSecure = parsed.protocol === "wss:";
        const host = parsed.hostname;
        const port = parsed.port ? Number(parsed.port) : isSecure ? 443 : 80;
        const path = `${parsed.pathname || "/"}${parsed.search || ""}`;
        const wsKey = crypto.randomBytes(16).toString("base64");
        const expectedAccept = crypto
            .createHash("sha1")
            .update(wsKey + WS_MAGIC)
            .digest("base64");

        const sock = isSecure
            ? tls.connect({ host, port, servername: host })
            : net.connect({ host, port });

        this.socket = sock;

        sock.on("connect", () => {
            const req = [
                `GET ${path} HTTP/1.1`,
                `Host: ${parsed.host}`,
                "Upgrade: websocket",
                "Connection: Upgrade",
                `Sec-WebSocket-Key: ${wsKey}`,
                "Sec-WebSocket-Version: 13",
                "User-Agent: DiscordSwap-Vencord/1.0",
                "",
                ""
            ].join("\r\n");
            sock.write(req);
        });

        sock.on("data", (chunk: Buffer) => {
            this.buffer = Buffer.concat([this.buffer, chunk]);
            if (!this.handshakeDone) {
                const headerEnd = this.buffer.indexOf("\r\n\r\n");
                if (headerEnd === -1) return;

                const headerText = this.buffer.subarray(0, headerEnd).toString("utf8");
                this.buffer = this.buffer.subarray(headerEnd + 4);

                const statusLine = headerText.split("\r\n")[0] || "";
                if (!statusLine.includes("101")) {
                    this.fail(`WebSocket upgrade failed (${statusLine.trim()})`);
                    return;
                }

                const acceptLine = headerText
                    .split("\r\n")
                    .find(line => line.toLowerCase().startsWith("sec-websocket-accept:"));
                const acceptVal = acceptLine ? acceptLine.split(":").slice(1).join(":").trim() : "";
                if (acceptVal !== expectedAccept) {
                    this.fail("Invalid Sec-WebSocket-Accept header");
                    return;
                }

                this.handshakeDone = true;
                this.open = true;
                this.handlers.onOpen();
            }

            this.drainFrames();
        });

        sock.on("error", err => {
            if (!this.closed) {
                this.fail(err.message || "Socket error");
            }
        });

        sock.on("close", () => {
            this.finalizeClose(1006, "Connection closed");
        });
    }

    private drainFrames(): void {
        while (this.handshakeDone && !this.closed && this.buffer.length >= 2) {
            const byte1 = this.buffer[0];
            const byte2 = this.buffer[1];
            const fin = (byte1 & 0x80) !== 0;
            const opcode = byte1 & 0x0f;
            const masked = (byte2 & 0x80) !== 0;
            let payloadLen = byte2 & 0x7f;
            let offset = 2;

            if (payloadLen === 126) {
                if (this.buffer.length < 4) return;
                payloadLen = this.buffer.readUInt16BE(2);
                offset = 4;
            } else if (payloadLen === 127) {
                if (this.buffer.length < 10) return;
                const hi = this.buffer.readUInt32BE(2);
                const lo = this.buffer.readUInt32BE(6);
                payloadLen = hi * 0x100000000 + lo;
                offset = 10;
            }

            const maskOffset = offset;
            if (masked) offset += 4;
            if (this.buffer.length < offset + payloadLen) return;

            let payload = this.buffer.subarray(offset, offset + payloadLen);
            if (masked) {
                const maskKey = this.buffer.subarray(maskOffset, maskOffset + 4);
                const unmasked = Buffer.allocUnsafe(payloadLen);
                for (let i = 0; i < payloadLen; i++) {
                    unmasked[i] = payload[i] ^ maskKey[i & 3];
                }
                payload = unmasked;
            }

            this.buffer = this.buffer.subarray(offset + payloadLen);
            this.handleFrame(fin, opcode, payload);
        }
    }

    private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
        if (opcode === 0x8) {
            const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
            const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
            this.close(code, reason);
            this.finalizeClose(code, reason);
            return;
        }

        if (opcode === 0x9) {
            this.writeFrame(0x0a, payload);
            return;
        }

        if (opcode === 0x0a) {
            return;
        }

        if (opcode === 0x01 || opcode === 0x02) {
            if (fin) {
                this.handlers.onMessage(payload.toString("utf8"));
            } else {
                this.fragmentedOpcode = opcode;
                this.fragmentChunks = [payload];
            }
            return;
        }

        if (opcode === 0x00 && this.fragmentedOpcode !== 0) {
            this.fragmentChunks.push(payload);
            if (fin) {
                const full = Buffer.concat(this.fragmentChunks);
                this.fragmentedOpcode = 0;
                this.fragmentChunks = [];
                this.handlers.onMessage(full.toString("utf8"));
            }
        }
    }

    private writeFrame(opcode: number, payload: Buffer): void {
        if (!this.socket || this.closed || this.socket.destroyed) return;
        const len = payload.length;
        const maskKey = crypto.randomBytes(4);

        let header: Buffer;
        if (len < 126) {
            header = Buffer.allocUnsafe(6);
            header[0] = 0x80 | (opcode & 0x0f);
            header[1] = 0x80 | len;
            maskKey.copy(header, 2);
        } else if (len < 65536) {
            header = Buffer.allocUnsafe(8);
            header[0] = 0x80 | (opcode & 0x0f);
            header[1] = 0x80 | 126;
            header.writeUInt16BE(len, 2);
            maskKey.copy(header, 4);
        } else {
            header = Buffer.allocUnsafe(14);
            header[0] = 0x80 | (opcode & 0x0f);
            header[1] = 0x80 | 127;
            header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
            header.writeUInt32BE(len >>> 0, 6);
            maskKey.copy(header, 10);
        }

        const maskedPayload = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) {
            maskedPayload[i] = payload[i] ^ maskKey[i & 3];
        }

        try {
            this.socket.write(Buffer.concat([header, maskedPayload]));
        } catch {
            // Ignore write errors on dying sockets.
        }
    }

    sendText(data: string): void {
        if (!this.isOpen()) return;
        this.writeFrame(0x01, Buffer.from(data, "utf8"));
    }

    close(code = 1000, reason = ""): void {
        if (this.closed) return;
        if (this.handshakeDone && this.socket && !this.socket.destroyed) {
            const reasonBuf = Buffer.from(reason, "utf8");
            const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
            payload.writeUInt16BE(code, 0);
            reasonBuf.copy(payload, 2);
            this.writeFrame(0x08, payload);
        }
        this.finalizeClose(code, reason);
    }

    private fail(message: string): void {
        if (this.closed) return;
        this.handlers.onError(message);
        this.finalizeClose(1006, message);
    }

    private finalizeClose(code: number, reason: string): void {
        if (this.closed) return;
        this.closed = true;
        this.open = false;
        try {
            this.socket?.destroy();
        } catch {
            // Ignore.
        }
        this.socket = null;
        this.handlers.onClose(code, reason);
    }
}

class NativeBuiltinWebSocket implements ManagedSocket {
    private ws: WebSocket;
    private open = false;
    private closed = false;

    constructor(
        urlStr: string,
        private readonly handlers: {
            onOpen: () => void;
            onMessage: (data: string) => void;
            onClose: (code: number, reason: string) => void;
            onError: (message: string) => void;
        }
    ) {
        const WsCtor = (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket;
        this.ws = new WsCtor(urlStr);

        this.ws.addEventListener("open", () => {
            this.open = true;
            this.handlers.onOpen();
        });

        this.ws.addEventListener("message", ev => {
            const payload = typeof ev.data === "string" ? ev.data : String(ev.data ?? "");
            this.handlers.onMessage(payload);
        });

        this.ws.addEventListener("error", () => {
            if (!this.closed) {
                this.handlers.onError("WebSocket connection error");
            }
        });

        this.ws.addEventListener("close", ev => {
            if (this.closed) return;
            this.closed = true;
            this.open = false;
            this.handlers.onClose(ev.code || 1000, ev.reason || "");
        });
    }

    isOpen(): boolean {
        return this.open && !this.closed;
    }

    sendText(data: string): void {
        if (!this.isOpen()) return;
        try {
            this.ws.send(data);
        } catch {
            // Ignore.
        }
    }

    close(code = 1000, reason = ""): void {
        if (this.closed) return;
        this.closed = true;
        this.open = false;
        try {
            this.ws.close(code, reason);
        } catch {
            // Ignore.
        }
    }
}

const activeSockets = new Map<string, ManagedSocket>();
const eventQueue: NativeWsEvent[] = [];
let eventSeq = 0;
let pendingWaiters: Array<() => void> = [];

function pushEvent(event: Omit<NativeWsEvent, "seq">): void {
    eventSeq += 1;
    eventQueue.push({ ...event, seq: eventSeq });
    if (eventQueue.length > MAX_QUEUED_EVENTS) {
        eventQueue.splice(0, eventQueue.length - MAX_QUEUED_EVENTS);
    }

    if (pendingWaiters.length > 0) {
        const waiters = pendingWaiters;
        pendingWaiters = [];
        for (const wake of waiters) wake();
    }
}

function httpGetJson(urlStr: string, timeoutMs = 8000): Promise<{ ok: boolean; status: number; data: unknown }> {
    return new Promise((resolve, reject) => {
        let parsed: URL;
        try {
            parsed = new URL(urlStr);
        } catch (err) {
            reject(err);
            return;
        }

        const lib = parsed.protocol === "https:" ? https : http;
        const req = lib.request(
            parsed,
            {
                method: "GET",
                headers: {
                    Accept: "application/json",
                    "Cache-Control": "no-store"
                }
            },
            (res: IncomingMessage) => {
                const chunks: Buffer[] = [];
                res.on("data", c => chunks.push(Buffer.from(c)));
                res.on("end", () => {
                    const status = res.statusCode ?? 0;
                    const body = Buffer.concat(chunks).toString("utf8");
                    const ct = String(res.headers["content-type"] || "");
                    if (!ct.includes("application/json")) {
                        resolve({ ok: false, status, data: null });
                        return;
                    }
                    try {
                        resolve({ ok: status >= 200 && status < 300, status, data: JSON.parse(body) });
                    } catch {
                        resolve({ ok: false, status, data: null });
                    }
                });
            }
        );

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error("Request timed out"));
        });
        req.on("error", reject);
        req.end();
    });
}

async function fetchJsonSafely(urlStr: string): Promise<{ ok: boolean; status: number; data: unknown }> {
    if (typeof globalThis.fetch === "function") {
        const res = await fetch(urlStr, { cache: "no-store" });
        const ct = res.headers.get("content-type") || "";
        if (!ct.includes("application/json")) {
            return { ok: false, status: res.status, data: null };
        }
        const data = await res.json().catch(() => null);
        return { ok: res.ok, status: res.status, data };
    }
    return httpGetJson(urlStr);
}

export async function checkPartnerStatus(
    _event: IpcMainInvokeEvent,
    statusUrl: string
): Promise<{ online: boolean; error?: string }> {
    try {
        const res = await fetchJsonSafely(statusUrl);
        if (!res.ok) return { online: false, error: `HTTP ${res.status}` };
        const data = res.data as { online?: boolean } | null;
        return { online: Boolean(data?.online) };
    } catch (err) {
        return { online: false, error: (err as Error)?.message || "Status check failed" };
    }
}

export async function fetchOnlineUsers(
    _event: IpcMainInvokeEvent,
    onlineUrl: string
): Promise<{ ok: boolean; users: OnlineDirectoryUser[]; error?: string }> {
    try {
        const res = await fetchJsonSafely(onlineUrl);
        if (!res.ok || !res.data || typeof res.data !== "object") {
            return {
                ok: false,
                users: [],
                error: res.status
                    ? `Worker returned HTTP ${res.status} without JSON (/online). Please redeploy worker.js.`
                    : "Invalid /online response. Please redeploy worker.js."
            };
        }
        const rawUsers = (res.data as { users?: unknown }).users;
        const users = Array.isArray(rawUsers) ? (rawUsers as OnlineDirectoryUser[]) : [];
        return { ok: true, users };
    } catch (err) {
        return {
            ok: false,
            users: [],
            error: (err as Error)?.message || "Failed to fetch online users"
        };
    }
}

export async function postJson(
    _event: IpcMainInvokeEvent,
    targetUrl: string,
    body: unknown
): Promise<{ ok: boolean; status: number; data: unknown; error?: string }> {
    const payload = JSON.stringify(body ?? {});
    try {
        if (typeof globalThis.fetch === "function") {
            const res = await fetch(targetUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: payload
            });
            const data = await res.json().catch(() => null);
            return { ok: res.ok, status: res.status, data };
        }

        return await new Promise((resolve, reject) => {
            const parsed = new URL(targetUrl);
            const lib = parsed.protocol === "https:" ? https : http;
            const req = lib.request(
                parsed,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Accept: "application/json",
                        "Content-Length": Buffer.byteLength(payload)
                    }
                },
                (res: IncomingMessage) => {
                    const chunks: Buffer[] = [];
                    res.on("data", c => chunks.push(Buffer.from(c)));
                    res.on("end", () => {
                        const status = res.statusCode ?? 0;
                        const text = Buffer.concat(chunks).toString("utf8");
                        let data: unknown = null;
                        try {
                            data = JSON.parse(text);
                        } catch {
                            data = null;
                        }
                        resolve({ ok: status >= 200 && status < 300, status, data });
                    });
                }
            );
            req.setTimeout(8000, () => req.destroy(new Error("Request timed out")));
            req.on("error", reject);
            req.write(payload);
            req.end();
        });
    } catch (err) {
        return {
            ok: false,
            status: 0,
            data: null,
            error: (err as Error)?.message || "Network request failed"
        };
    }
}

export async function wsConnect(
    _event: IpcMainInvokeEvent,
    connId: string,
    urlStr: string
): Promise<{ ok: boolean; error?: string }> {
    const existing = activeSockets.get(connId);
    if (existing) {
        activeSockets.delete(connId);
        existing.close(1000, "Replaced");
    }

    try {
        const hasBuiltinWs = typeof (globalThis as { WebSocket?: unknown }).WebSocket === "function";
        let sock: ManagedSocket | null = null;
        let closedSync = false;

        const handlers = {
            onOpen: () => pushEvent({ connId, type: "open" }),
            onMessage: (data: string) => pushEvent({ connId, type: "message", data }),
            onClose: (code: number, reason: string) => {
                closedSync = true;
                if (sock && activeSockets.get(connId) === sock) {
                    activeSockets.delete(connId);
                }
                pushEvent({ connId, type: "close", code, reason });
            },
            onError: (reason: string) => pushEvent({ connId, type: "error", reason })
        };

        sock = hasBuiltinWs
            ? new NativeBuiltinWebSocket(urlStr, handlers)
            : new RawNodeWebSocket(urlStr, handlers);

        if (!closedSync) {
            activeSockets.set(connId, sock);
        }
        return { ok: true };
    } catch (err) {
        return { ok: false, error: (err as Error)?.message || "Failed to create WebSocket" };
    }
}

export async function wsSend(_event: IpcMainInvokeEvent, connId: string, payload: string): Promise<boolean> {
    const sock = activeSockets.get(connId);
    if (!sock || !sock.isOpen()) return false;
    sock.sendText(payload);
    return true;
}

export async function wsClose(_event: IpcMainInvokeEvent, connId: string, code = 1000, reason = ""): Promise<void> {
    const sock = activeSockets.get(connId);
    if (!sock) return;
    activeSockets.delete(connId);
    sock.close(code, reason);
}

export async function wsCloseAll(_event: IpcMainInvokeEvent): Promise<void> {
    const sockets = Array.from(activeSockets.values());
    activeSockets.clear();
    for (const sock of sockets) {
        sock.close(1000, "Plugin stopped");
    }
}

export async function waitForEvents(_event: IpcMainInvokeEvent, afterSeq: number, timeoutMs = 15000): Promise<NativeWsEvent[]> {
    const unread = eventQueue.filter(ev => ev.seq > afterSeq);
    if (unread.length > 0) return unread;

    return new Promise(resolve => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const wake = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            resolve(eventQueue.filter(ev => ev.seq > afterSeq));
        };

        pendingWaiters.push(wake);
        timer = setTimeout(() => {
            pendingWaiters = pendingWaiters.filter(fn => fn !== wake);
            resolve([]);
        }, Math.max(500, Math.min(30000, timeoutMs)));
    });
}
