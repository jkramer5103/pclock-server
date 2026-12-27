import { db } from "./db.ts";
import { config } from "./config.ts";

export interface Actor {
  /** "admin", "token:<name>", "device:<id>", or "system" */
  name: string;
  ip?: string | null;
}

export interface AuditEntry {
  id: number;
  ts: number;
  actor: string;
  ip: string | null;
  action: string;
  device_id: string | null;
  device_name: string | null;
  detail: string | null;
}

const insert = db.prepare(
  `INSERT INTO audit (ts, actor, ip, action, device_id, device_name, detail)
   VALUES (?, ?, ?, ?, ?, (SELECT name FROM devices WHERE id = ?), ?)`,
);

// Prefer the device's current name; fall back to the name recorded with the event.
const SELECT = `
  SELECT a.id, a.ts, a.actor, a.ip, a.action, a.device_id, a.detail,
         COALESCE(d.name, a.device_name) AS device_name
  FROM audit a LEFT JOIN devices d ON d.id = a.device_id`;

type Listener = (entry: AuditEntry) => void;
const listeners = new Set<Listener>();

export function onAudit(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function audit(
  actor: Actor,
  action: string,
  opts: { deviceId?: string | null; detail?: unknown } = {},
): void {
  const ts = Date.now();
  const detail =
    opts.detail === undefined ? null : typeof opts.detail === "string" ? opts.detail : JSON.stringify(opts.detail);
  const info = insert.run(ts, actor.name, actor.ip ?? null, action, opts.deviceId ?? null, opts.deviceId ?? null, detail);
  const entry = getAuditEntry(Number(info.lastInsertRowid));
  if (entry) for (const fn of listeners) fn(entry);
}

const selectOne = db.prepare(`${SELECT} WHERE a.id = ?`);

function getAuditEntry(id: number): AuditEntry | undefined {
  return selectOne.get(id) as AuditEntry | undefined;
}

export function listAudit(opts: { before?: number; limit?: number; deviceId?: string; action?: string }): AuditEntry[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.before) {
    where.push("a.id < ?");
    params.push(opts.before);
  }
  if (opts.deviceId) {
    where.push("a.device_id = ?");
    params.push(opts.deviceId);
  }
  if (opts.action) {
    where.push("a.action LIKE ?");
    params.push(`${opts.action}%`);
  }
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const sql = `${SELECT}
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY a.id DESC LIMIT ${limit}`;
  return db.prepare(sql).all(...params) as unknown as AuditEntry[];
}

export function pruneAudit(): void {
  const cutoff = Date.now() - config.auditRetentionDays * 86_400_000;
  db.prepare("DELETE FROM audit WHERE ts < ?").run(cutoff);
}
