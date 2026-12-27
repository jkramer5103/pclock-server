import crypto from "node:crypto";
import { db, tx } from "./db.ts";
import { config } from "./config.ts";
import { pairingCode, randomToken, sha256, safeEqual } from "./crypto.ts";

export interface DeviceRow {
  id: string;
  name: string;
  key_hash: string;
  hostname: string | null;
  os: string | null;
  version: string | null;
  capabilities: string | null;
  created_at: number;
  last_seen: number | null;
  last_ip: string | null;
  last_telemetry: string | null;
}

export interface Telemetry {
  cpu?: number | null;
  load?: number[] | null;
  mem?: { used: number; total: number } | null;
  disk?: { used: number; total: number } | null;
  temps?: Record<string, number> | null;
  battery?: { percent: number; charging: boolean } | null;
  idleMs?: number | null;
  locked?: boolean | null;
  activeWindow?: string | null;
  uptime?: number | null;
  ts?: number;
}

export function getDevice(id: string): DeviceRow | undefined {
  return db.prepare("SELECT * FROM devices WHERE id = ?").get(id) as DeviceRow | undefined;
}

export function listDevices(): DeviceRow[] {
  return db.prepare("SELECT * FROM devices ORDER BY name COLLATE NOCASE").all() as unknown as DeviceRow[];
}

export function deviceByKey(key: string): DeviceRow | undefined {
  return db.prepare("SELECT * FROM devices WHERE key_hash = ?").get(sha256(key)) as DeviceRow | undefined;
}

export function renameDevice(id: string, name: string): boolean {
  return db.prepare("UPDATE devices SET name = ? WHERE id = ?").run(name, id).changes > 0;
}

export function deleteDevice(id: string): boolean {
  return db.prepare("DELETE FROM devices WHERE id = ?").run(id).changes > 0;
}

export function recordHello(
  id: string,
  info: { hostname?: string; os?: string; version?: string; capabilities?: string[] },
  ip: string | null,
): void {
  db.prepare(
    "UPDATE devices SET hostname = ?, os = ?, version = ?, capabilities = ?, last_seen = ?, last_ip = ? WHERE id = ?",
  ).run(
    str(info.hostname, 255),
    str(info.os, 255),
    str(info.version, 64),
    JSON.stringify(Array.isArray(info.capabilities) ? info.capabilities.filter((c) => typeof c === "string").slice(0, 32) : []),
    Date.now(),
    ip,
    id,
  );
}

export function touchDevice(id: string): void {
  db.prepare("UPDATE devices SET last_seen = ? WHERE id = ?").run(Date.now(), id);
}

function str(v: unknown, max: number): string | null {
  return typeof v === "string" ? v.slice(0, max) : null;
}

/* ------------------------------------------------------------- telemetry */

const METRIC_INTERVAL_MS = 30_000;
const lastMetricAt = new Map<string, number>();

const insertMetric = db.prepare(
  "INSERT INTO metrics (device_id, ts, cpu, mem_used, mem_total, temp, battery) VALUES (?, ?, ?, ?, ?, ?, ?)",
);

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Normalises untrusted telemetry from a device into a known shape. */
export function sanitizeTelemetry(raw: Record<string, unknown>): Telemetry {
  const t: Telemetry = { ts: Date.now() };
  t.cpu = num(raw.cpu);
  t.load = Array.isArray(raw.load) ? raw.load.slice(0, 3).map(num).filter((x): x is number => x !== null) : null;
  const pair = (v: unknown) => {
    if (!v || typeof v !== "object") return null;
    const o = v as Record<string, unknown>;
    const used = num(o.used);
    const total = num(o.total);
    return used !== null && total !== null ? { used, total } : null;
  };
  t.mem = pair(raw.mem);
  t.disk = pair(raw.disk);
  if (raw.temps && typeof raw.temps === "object") {
    const temps: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw.temps as Record<string, unknown>).slice(0, 16)) {
      const n = num(v);
      if (n !== null) temps[k.slice(0, 32)] = n;
    }
    t.temps = temps;
  } else t.temps = null;
  if (raw.battery && typeof raw.battery === "object") {
    const b = raw.battery as Record<string, unknown>;
    const percent = num(b.percent);
    t.battery = percent !== null ? { percent, charging: b.charging === true } : null;
  } else t.battery = null;
  t.idleMs = num(raw.idleMs);
  t.locked = typeof raw.locked === "boolean" ? raw.locked : null;
  t.activeWindow = typeof raw.activeWindow === "string" ? raw.activeWindow.slice(0, 200) : null;
  t.uptime = num(raw.uptime);
  return t;
}

export function recordTelemetry(id: string, t: Telemetry): void {
  const now = Date.now();
  db.prepare("UPDATE devices SET last_telemetry = ?, last_seen = ? WHERE id = ?").run(JSON.stringify(t), now, id);
  if (now - (lastMetricAt.get(id) ?? 0) >= METRIC_INTERVAL_MS) {
    lastMetricAt.set(id, now);
    const temp = t.temps ? (t.temps.cpu ?? Object.values(t.temps)[0] ?? null) : null;
    insertMetric.run(id, now, t.cpu ?? null, t.mem?.used ?? null, t.mem?.total ?? null, temp, t.battery?.percent ?? null);
  }
}

export interface MetricPoint {
  ts: number;
  cpu: number | null;
  mem: number | null;
  temp: number | null;
  battery: number | null;
}

/** Returns metrics averaged into `buckets` evenly-sized buckets over `rangeMs`. */
export function getMetrics(id: string, rangeMs: number, buckets = 120): MetricPoint[] {
  const to = Date.now();
  const from = to - rangeMs;
  const size = Math.max(Math.floor(rangeMs / buckets), METRIC_INTERVAL_MS);
  return db
    .prepare(
      `SELECT (ts / ?) * ? AS ts,
              AVG(cpu) AS cpu,
              AVG(CASE WHEN mem_total > 0 THEN 100.0 * mem_used / mem_total END) AS mem,
              AVG(temp) AS temp,
              AVG(battery) AS battery
       FROM metrics WHERE device_id = ? AND ts >= ?
       GROUP BY ts / ? ORDER BY ts`,
    )
    .all(size, size, id, from, size) as unknown as MetricPoint[];
}

export function pruneMetrics(): void {
  db.prepare("DELETE FROM metrics WHERE ts < ?").run(Date.now() - config.metricsRetentionDays * 86_400_000);
}

/* -------------------------------------------------------------- pairing */

const PAIRING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 20;

export interface PairingRow {
  id: string;
  code: string;
  poll_token_hash: string;
  hostname: string | null;
  ip: string | null;
  status: "pending" | "approved" | "rejected";
  device_id: string | null;
  device_key: string | null;
  created_at: number;
  expires_at: number;
}

export function listPendingPairings(): Array<Pick<PairingRow, "id" | "code" | "hostname" | "ip" | "created_at" | "expires_at">> {
  return db
    .prepare(
      "SELECT id, code, hostname, ip, created_at, expires_at FROM pairing WHERE status = 'pending' AND expires_at > ? ORDER BY created_at DESC",
    )
    .all(Date.now()) as any;
}

export function createPairing(hostname: string | null, ip: string | null) {
  prunePairings();
  const pending = db
    .prepare("SELECT COUNT(*) AS n FROM pairing WHERE status = 'pending' AND expires_at > ?")
    .get(Date.now()) as { n: number };
  if (pending.n >= MAX_PENDING) return null;

  const id = crypto.randomUUID();
  const code = pairingCode();
  const pollToken = randomToken();
  const now = Date.now();
  db.prepare(
    "INSERT INTO pairing (id, code, poll_token_hash, hostname, ip, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
  ).run(id, code, sha256(pollToken), hostname?.slice(0, 255) ?? null, ip, now, now + PAIRING_TTL_MS);
  return { requestId: id, code, pollToken, expiresAt: now + PAIRING_TTL_MS };
}

export type PollResult =
  | { status: "pending" }
  | { status: "rejected" }
  | { status: "expired" }
  | { status: "approved"; deviceId: string; deviceKey: string };

export function pollPairing(id: string, pollToken: string): PollResult | null {
  const row = db.prepare("SELECT * FROM pairing WHERE id = ?").get(id) as PairingRow | undefined;
  if (!row || !safeEqual(sha256(pollToken), row.poll_token_hash)) return null;
  if (row.status === "rejected") return { status: "rejected" };
  if (row.status === "approved") {
    if (!row.device_key || !row.device_id) return { status: "expired" };
    // Hand the key out exactly once.
    db.prepare("UPDATE pairing SET device_key = NULL WHERE id = ?").run(id);
    return { status: "approved", deviceId: row.device_id, deviceKey: row.device_key };
  }
  if (row.expires_at < Date.now()) return { status: "expired" };
  return { status: "pending" };
}

export function approvePairing(id: string, name: string | undefined): DeviceRow | null {
  return tx(() => {
    const row = db.prepare("SELECT * FROM pairing WHERE id = ?").get(id) as PairingRow | undefined;
    if (!row || row.status !== "pending" || row.expires_at < Date.now()) return null;
    const deviceId = crypto.randomUUID();
    const key = `pcd_${randomToken(32)}`;
    const deviceName = (name?.trim() || row.hostname || "New device").slice(0, 100);
    db.prepare("INSERT INTO devices (id, name, key_hash, hostname, created_at) VALUES (?, ?, ?, ?, ?)").run(
      deviceId,
      deviceName,
      sha256(key),
      row.hostname,
      Date.now(),
    );
    // The client gets a further 10 minutes to pick its key up.
    db.prepare(
      "UPDATE pairing SET status = 'approved', device_id = ?, device_key = ?, expires_at = ? WHERE id = ?",
    ).run(deviceId, key, Date.now() + PAIRING_TTL_MS, id);
    return getDevice(deviceId)!;
  });
}

export function rejectPairing(id: string): boolean {
  return db.prepare("UPDATE pairing SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(id).changes > 0;
}

export function prunePairings(): void {
  // Approved keys that were never picked up are discarded with their row.
  db.prepare("DELETE FROM pairing WHERE expires_at < ?").run(Date.now() - 3_600_000);
  db.prepare("UPDATE pairing SET device_key = NULL WHERE expires_at < ?").run(Date.now());
}
