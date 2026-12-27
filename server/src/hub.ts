import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import type { WebSocket, RawData } from "ws";
import { recordHello, recordTelemetry, sanitizeTelemetry, touchDevice } from "./devices.ts";

/* ------------------------------------------------------- binary framing */

export function encodeBinary(header: Record<string, unknown>, payload: Buffer): Buffer {
  const h = Buffer.from(JSON.stringify(header), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(h.length);
  return Buffer.concat([len, h, payload]);
}

export function decodeBinary(buf: Buffer): { header: Record<string, any>; payload: Buffer } | null {
  if (buf.length < 4) return null;
  const n = buf.readUInt32BE(0);
  if (n > 64 * 1024 || 4 + n > buf.length) return null;
  try {
    const header = JSON.parse(buf.subarray(4, 4 + n).toString("utf8"));
    if (!header || typeof header !== "object" || typeof header.type !== "string") return null;
    return { header, payload: buf.subarray(4 + n) };
  } catch {
    return null;
  }
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

/* ------------------------------------------------------------- types */

export type StreamKind = "camera" | "screen";
export const STREAM_KINDS: StreamKind[] = ["camera", "screen"];

export class DeviceError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export interface Viewer {
  /** Send a binary frame; return false if the viewer is too backed-up to take it. */
  sendFrame(buf: Buffer): boolean;
}

interface Pending {
  resolve(value: any): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

interface FileSink {
  onChunk(data: Buffer, last: boolean): void;
  onError(err: Error): void;
  timer: NodeJS.Timeout;
}

const REQUEST_TIMEOUT_MS = 30_000;
const FILE_IDLE_TIMEOUT_MS = 60_000;
const STREAM_REFRESH_MS = 10_000;
const DEFAULT_FPS: Record<StreamKind, number> = { camera: 8, screen: 4 };

class DeviceConnection {
  readonly id: string;
  readonly ws: WebSocket;
  readonly ip: string | null;
  readonly connectedAt = Date.now();
  helloDone = false;
  capabilities: string[] = [];
  pending = new Map<string, Pending>();
  fileSinks = new Map<string, FileSink>();
  viewers: Record<StreamKind, Set<Viewer>> = { camera: new Set(), screen: new Set() };
  streamTimers: Partial<Record<StreamKind, NodeJS.Timeout>> = {};

  constructor(id: string, ws: WebSocket, ip: string | null) {
    this.id = id;
    this.ws = ws;
    this.ip = ip;
  }

  send(msg: Record<string, unknown>): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }

  sendBinary(buf: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== this.ws.OPEN) return reject(new DeviceError("device disconnected"));
      this.ws.send(buf, (err) => (err ? reject(err) : resolve()));
    });
  }
}

/* ------------------------------------------------------------------ hub */

class Hub {
  readonly events = new EventEmitter();
  private conns = new Map<string, DeviceConnection>();

  isOnline(id: string): boolean {
    return this.conns.has(id);
  }

  connectionInfo(id: string): { connectedAt: number; capabilities: string[]; streams: StreamKind[] } | null {
    const c = this.conns.get(id);
    if (!c) return null;
    return {
      connectedAt: c.connectedAt,
      capabilities: c.capabilities,
      streams: STREAM_KINDS.filter((k) => c.viewers[k].size > 0),
    };
  }

  attach(id: string, ws: WebSocket, ip: string | null): void {
    const existing = this.conns.get(id);
    if (existing) {
      // A device reconnecting (e.g. after a network blip) replaces its old socket.
      this.detach(existing, "replaced");
      existing.ws.close(4002, "Replaced by a newer connection");
    }
    const conn = new DeviceConnection(id, ws, ip);
    this.conns.set(id, conn);

    ws.on("message", (data, isBinary) => {
      try {
        if (isBinary) this.onBinary(conn, toBuffer(data));
        else this.onText(conn, toBuffer(data).toString("utf8"));
      } catch (err) {
        console.error(`device ${id}: bad message:`, (err as Error).message);
      }
    });
    ws.on("close", () => this.detach(conn, "closed"));
    ws.on("error", (err) => console.error(`device ${id}: socket error:`, err.message));
  }

  disconnect(id: string, reason = "Device revoked"): void {
    const c = this.conns.get(id);
    if (!c) return;
    this.detach(c, "revoked");
    c.ws.close(4001, reason);
  }

  private detach(conn: DeviceConnection, _why: string): void {
    if (this.conns.get(conn.id) !== conn) return;
    this.conns.delete(conn.id);
    const err = new DeviceError("device disconnected");
    for (const p of conn.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    conn.pending.clear();
    for (const s of conn.fileSinks.values()) {
      clearTimeout(s.timer);
      s.onError(err);
    }
    conn.fileSinks.clear();
    for (const k of STREAM_KINDS) {
      if (conn.streamTimers[k]) clearInterval(conn.streamTimers[k]);
    }
    touchDevice(conn.id);
    this.events.emit("device", conn.id);
  }

  /* ------------------------------------------------------- inbound */

  private onText(conn: DeviceConnection, text: string): void {
    const msg = JSON.parse(text);
    if (!msg || typeof msg !== "object") return;

    if (!conn.helloDone) {
      if (msg.type !== "hello") return;
      conn.helloDone = true;
      conn.capabilities = Array.isArray(msg.capabilities)
        ? msg.capabilities.filter((c: unknown) => typeof c === "string").slice(0, 32)
        : [];
      recordHello(conn.id, msg, conn.ip);
      this.events.emit("device", conn.id);
      // Resume any streams viewers were already watching before a reconnect.
      for (const k of STREAM_KINDS) if (conn.viewers[k].size) this.startStream(conn, k);
      return;
    }

    switch (msg.type) {
      case "telemetry":
        recordTelemetry(conn.id, sanitizeTelemetry(msg));
        this.events.emit("device", conn.id);
        break;
      case "result": {
        const p = conn.pending.get(String(msg.id));
        if (p) {
          conn.pending.delete(String(msg.id));
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.data ?? null);
          else p.reject(new DeviceError(String(msg.error ?? "device reported an error"), 422));
        }
        const s = conn.fileSinks.get(String(msg.id));
        if (s && !msg.ok) {
          conn.fileSinks.delete(String(msg.id));
          clearTimeout(s.timer);
          s.onError(new DeviceError(String(msg.error ?? "device reported an error"), 422));
        }
        break;
      }
    }
  }

  private onBinary(conn: DeviceConnection, buf: Buffer): void {
    if (!conn.helloDone) return;
    const decoded = decodeBinary(buf);
    if (!decoded) return;
    const { header, payload } = decoded;

    switch (header.type) {
      case "snapshot": {
        const p = conn.pending.get(String(header.id));
        if (!p) return;
        conn.pending.delete(String(header.id));
        clearTimeout(p.timer);
        p.resolve({ mime: typeof header.mime === "string" ? header.mime : "image/jpeg", data: Buffer.from(payload) });
        break;
      }
      case "frame": {
        const kind = header.stream as StreamKind;
        if (!STREAM_KINDS.includes(kind) || conn.viewers[kind].size === 0) return;
        const out = encodeBinary(
          { type: "frame", deviceId: conn.id, stream: kind, mime: header.mime ?? "image/jpeg", ts: Date.now() },
          payload,
        );
        for (const v of conn.viewers[kind]) v.sendFrame(out);
        break;
      }
      case "fs-chunk": {
        const s = conn.fileSinks.get(String(header.id));
        if (!s) return;
        s.timer.refresh();
        const last = header.last === true;
        if (last) {
          conn.fileSinks.delete(String(header.id));
          clearTimeout(s.timer);
        }
        s.onChunk(Buffer.from(payload), last);
        break;
      }
    }
  }

  /* ------------------------------------------------------ outbound */

  private conn(id: string): DeviceConnection {
    const c = this.conns.get(id);
    if (!c || !c.helloDone) throw new DeviceError("device is offline", 503);
    return c;
  }

  private requireCapability(c: DeviceConnection, cap: string): void {
    if (!c.capabilities.includes(cap)) throw new DeviceError(`device does not support ${cap}`, 501);
  }

  private request<T = unknown>(c: DeviceConnection, msg: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        c.pending.delete(id);
        reject(new DeviceError("device did not respond in time", 504));
      }, timeoutMs);
      c.pending.set(id, { resolve, reject, timer });
      c.send({ ...msg, id });
    });
  }

  async lock(id: string): Promise<void> {
    const c = this.conn(id);
    this.requireCapability(c, "lock");
    await this.request(c, { type: "lock" });
  }

  async snapshot(id: string, kind: StreamKind): Promise<{ mime: string; data: Buffer }> {
    const c = this.conn(id);
    this.requireCapability(c, kind);
    return this.request(c, { type: "snapshot", kind });
  }

  async listDir(id: string, path: string): Promise<unknown> {
    const c = this.conn(id);
    this.requireCapability(c, "files");
    return this.request(c, { type: "fs-list", path });
  }

  /**
   * Streams a file from the device into `sink`. Resolves once the device has
   * sent the last chunk. Applies backpressure by pausing the device socket.
   */
  readFile(id: string, path: string, sink: Writable, onStart?: () => void): Promise<void> {
    const c = this.conn(id);
    this.requireCapability(c, "files");
    const reqId = crypto.randomUUID();
    return new Promise<void>((resolve, reject) => {
      let started = false;
      const fail = (err: Error) => {
        c.fileSinks.delete(reqId);
        clearTimeout(timer);
        if (c.ws.isPaused) c.ws.resume();
        reject(err);
      };
      const timer = setTimeout(() => fail(new DeviceError("file transfer stalled", 504)), FILE_IDLE_TIMEOUT_MS);
      c.fileSinks.set(reqId, {
        timer,
        onError: fail,
        onChunk: (data, last) => {
          if (!started) {
            started = true;
            onStart?.();
          }
          const ok = data.length ? sink.write(data) : true;
          if (!ok && !c.ws.isPaused) {
            c.ws.pause();
            sink.once("drain", () => c.ws.isPaused && c.ws.resume());
          }
          if (last) {
            if (c.ws.isPaused) c.ws.resume();
            resolve();
          }
        },
      });
      sink.once("close", () => {
        // Client went away mid-download; stop forwarding chunks.
        if (c.fileSinks.has(reqId)) fail(new DeviceError("download aborted", 499));
      });
      c.send({ type: "fs-read", id: reqId, path });
    });
  }

  /** Streams `source` to a file on the device, then waits for its confirmation. */
  async writeFile(id: string, path: string, size: number, source: Readable): Promise<unknown> {
    const c = this.conn(id);
    this.requireCapability(c, "files");
    const reqId = crypto.randomUUID();
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        c.pending.delete(reqId);
        reject(new DeviceError("device did not confirm the upload", 504));
      }, REQUEST_TIMEOUT_MS);
      c.pending.set(reqId, { resolve, reject, timer });
    });
    // The device may reject before we await `done` (e.g. bad target path);
    // mark it handled so that isn't an unhandled rejection. Awaiting it below
    // still surfaces the error.
    done.catch(() => {});
    // Keep the confirmation timeout from firing while bytes are still flowing.
    const keepAlive = () => c.pending.get(reqId)?.timer.refresh();

    c.send({ type: "fs-write", id: reqId, path, size });
    let seq = 0;
    let sent = 0;
    try {
      for await (const chunk of source) {
        const buf = chunk as Buffer;
        // Split large body chunks so a single WS frame stays small.
        for (let off = 0; off < buf.length; off += 256 * 1024) {
          // The device already answered (it refused the upload): stop sending.
          if (!c.pending.has(reqId)) return await done;
          const part = buf.subarray(off, off + 256 * 1024);
          sent += part.length;
          if (sent > size) throw new DeviceError("upload larger than declared size", 400);
          await c.sendBinary(encodeBinary({ type: "fs-chunk", id: reqId, seq: seq++, last: false }, part));
          keepAlive();
        }
      }
      if (sent !== size) throw new DeviceError("upload ended early", 400);
      await c.sendBinary(encodeBinary({ type: "fs-chunk", id: reqId, seq: seq++, last: true }, Buffer.alloc(0)));
    } catch (err) {
      const p = c.pending.get(reqId);
      if (p) {
        c.pending.delete(reqId);
        clearTimeout(p.timer);
      }
      // Tell the device to discard the partial file.
      c.send({ type: "fs-abort", id: reqId });
      done.catch(() => {});
      throw err;
    }
    return done;
  }

  /* ------------------------------------------------------- streams */

  subscribe(id: string, kind: StreamKind, viewer: Viewer): void {
    const c = this.conn(id);
    this.requireCapability(c, kind);
    const set = c.viewers[kind];
    set.add(viewer);
    if (set.size === 1) this.startStream(c, kind);
    this.events.emit("device", id);
  }

  unsubscribe(id: string, kind: StreamKind, viewer: Viewer): void {
    const c = this.conns.get(id);
    if (!c) return;
    const set = c.viewers[kind];
    if (!set.delete(viewer)) return;
    if (set.size === 0) this.stopStream(c, kind);
    this.events.emit("device", id);
  }

  /** Drops a viewer from every stream it is watching (e.g. its socket closed). */
  unsubscribeAll(viewer: Viewer): void {
    for (const c of this.conns.values()) {
      for (const k of STREAM_KINDS) if (c.viewers[k].has(viewer)) this.unsubscribe(c.id, k, viewer);
    }
  }

  private startStream(c: DeviceConnection, kind: StreamKind): void {
    const send = () => c.send({ type: "stream-start", stream: kind, fps: DEFAULT_FPS[kind] });
    send();
    if (c.streamTimers[kind]) clearInterval(c.streamTimers[kind]);
    c.streamTimers[kind] = setInterval(send, STREAM_REFRESH_MS);
  }

  private stopStream(c: DeviceConnection, kind: StreamKind): void {
    if (c.streamTimers[kind]) clearInterval(c.streamTimers[kind]);
    delete c.streamTimers[kind];
    c.send({ type: "stream-stop", stream: kind });
  }
}

export const hub = new Hub();
