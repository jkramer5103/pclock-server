import type { Request, Response, NextFunction } from "express";
import type { IncomingMessage } from "node:http";
import { db } from "./db.ts";
import { config } from "./config.ts";
import {
  DUMMY_PASSWORD_HASH,
  hashPassword,
  randomToken,
  sha256,
  verifyPassword,
  verifyTotp,
} from "./crypto.ts";
import type { Actor } from "./audit.ts";

export const SESSION_COOKIE = "pclock_session";

export const SCOPES = ["read", "lock", "camera", "screen", "files:read", "files:write"] as const;
export type Scope = (typeof SCOPES)[number];

export interface AuthContext {
  kind: "session" | "token";
  actor: Actor;
  scopes: Set<Scope>;
  /** null = every device */
  deviceIds: string[] | null;
  userId?: number;
  sessionId?: string;
}

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  totp_secret: string | null;
  totp_pending: string | null;
}

/* ------------------------------------------------------------ bootstrap */

export async function ensureAdmin(): Promise<void> {
  const existing = db.prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number } | undefined;
  if (existing && !config.adminPasswordReset) return;

  let password = config.adminPassword;
  let generated = false;
  if (!password) {
    if (existing) {
      console.error("ADMIN_PASSWORD_RESET=1 requires ADMIN_PASSWORD to be set");
      return;
    }
    password = randomToken(12);
    generated = true;
  }
  const hash = await hashPassword(password);

  if (existing) {
    db.prepare("UPDATE users SET password_hash = ?, totp_secret = NULL, totp_pending = NULL WHERE id = ?").run(
      hash,
      existing.id,
    );
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(existing.id);
    console.warn("Admin password reset from ADMIN_PASSWORD; TOTP disabled and all sessions revoked.");
  } else {
    db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES ('admin', ?, ?)").run(hash, Date.now());
    if (generated) {
      console.warn("=".repeat(64));
      console.warn(`No ADMIN_PASSWORD set. Generated admin password: ${password}`);
      console.warn("Log in and change it in Settings.");
      console.warn("=".repeat(64));
    } else {
      console.log("Admin account created from ADMIN_PASSWORD.");
    }
  }
}

export function getAdmin(): UserRow {
  return db.prepare("SELECT * FROM users WHERE username = 'admin'").get() as unknown as UserRow;
}

/* --------------------------------------------------------- rate limiting */

const WINDOW_MS = 15 * 60_000;
const PER_IP_LIMIT = 5;
const GLOBAL_LIMIT = 30;

const failures = new Map<string, number[]>();
let globalFailures: number[] = [];

function recent(list: number[], now: number) {
  return list.filter((t) => now - t < WINDOW_MS);
}

/** Returns ms until the caller may try again, or 0. */
export function loginBlockedFor(ip: string): number {
  const now = Date.now();
  const ipList = recent(failures.get(ip) ?? [], now);
  failures.set(ip, ipList);
  globalFailures = recent(globalFailures, now);
  if (ipList.length >= PER_IP_LIMIT) return WINDOW_MS - (now - ipList[0]);
  if (globalFailures.length >= GLOBAL_LIMIT) return WINDOW_MS - (now - globalFailures[0]);
  return 0;
}

export function recordLoginFailure(ip: string): void {
  const now = Date.now();
  const list = failures.get(ip) ?? [];
  list.push(now);
  failures.set(ip, list);
  globalFailures.push(now);
}

function clearLoginFailures(ip: string): void {
  failures.delete(ip);
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of failures) {
    const r = recent(list, now);
    if (r.length) failures.set(ip, r);
    else failures.delete(ip);
  }
  globalFailures = recent(globalFailures, now);
}, 60_000).unref();

/* ----------------------------------------------------------------- login */

/** Last accepted TOTP step, to stop a code being replayed within its window. */
let lastTotpStep = 0;

export type LoginResult =
  | { ok: true; token: string; expiresAt: number }
  | { ok: false; reason: "invalid" | "totp_required" | "rate_limited"; retryAfterMs?: number };

export async function login(
  username: string,
  password: string,
  totpCode: string | undefined,
  ip: string,
  userAgent: string | undefined,
): Promise<LoginResult> {
  const blocked = loginBlockedFor(ip);
  if (blocked > 0) return { ok: false, reason: "rate_limited", retryAfterMs: blocked };

  const user = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as UserRow | undefined;
  const passwordOk = await verifyPassword(password, user?.password_hash ?? DUMMY_PASSWORD_HASH);
  if (!user || !passwordOk) {
    recordLoginFailure(ip);
    return { ok: false, reason: "invalid" };
  }

  if (user.totp_secret) {
    if (!totpCode) return { ok: false, reason: "totp_required" };
    const step = verifyTotp(user.totp_secret, totpCode.trim());
    if (step === null || step <= lastTotpStep) {
      recordLoginFailure(ip);
      return { ok: false, reason: "invalid" };
    }
    lastTotpStep = step;
  }

  clearLoginFailures(ip);
  const token = randomToken();
  const now = Date.now();
  const expiresAt = now + config.sessionDays * 86_400_000;
  db.prepare(
    "INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(sha256(token), user.id, now, expiresAt, now, ip, userAgent?.slice(0, 300) ?? null);
  return { ok: true, token, expiresAt };
}

export function logout(sessionId: string): void {
  db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
}

export function sessionCookie(token: string, expiresAt: number): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  if (config.secureCookies) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Expires=Thu, 01 Jan 1970 00:00:00 GMT${
    config.secureCookies ? "; Secure" : ""
  }`;
}

/* ------------------------------------------------------------ resolution */

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

interface SessionRow {
  id: string;
  user_id: number;
  expires_at: number;
  last_seen: number;
  username: string;
}

export function sessionFromCookieHeader(cookieHeader: string | undefined, ip: string | null): AuthContext | null {
  const token = parseCookies(cookieHeader)[SESSION_COOKIE];
  if (!token) return null;
  const id = sha256(token);
  const row = db
    .prepare(
      "SELECT s.id, s.user_id, s.expires_at, s.last_seen, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?",
    )
    .get(id) as SessionRow | undefined;
  if (!row) return null;
  const now = Date.now();
  if (row.expires_at < now) {
    logout(id);
    return null;
  }
  if (now - row.last_seen > 60_000) {
    db.prepare("UPDATE sessions SET last_seen = ?, ip = ? WHERE id = ?").run(now, ip, id);
  }
  return {
    kind: "session",
    actor: { name: row.username, ip },
    scopes: new Set(SCOPES),
    deviceIds: null,
    userId: row.user_id,
    sessionId: id,
  };
}

interface TokenRow {
  id: number;
  name: string;
  scopes: string;
  device_ids: string | null;
  last_used: number | null;
}

export function tokenFromAuthHeader(authHeader: string | undefined, ip: string | null): AuthContext | null {
  if (!authHeader?.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token.startsWith("pct_")) return null;
  const row = db
    .prepare("SELECT id, name, scopes, device_ids, last_used FROM api_tokens WHERE token_hash = ?")
    .get(sha256(token)) as TokenRow | undefined;
  if (!row) return null;
  const now = Date.now();
  if (!row.last_used || now - row.last_used > 60_000) {
    db.prepare("UPDATE api_tokens SET last_used = ? WHERE id = ?").run(now, row.id);
  }
  return {
    kind: "token",
    actor: { name: `token:${row.name}`, ip },
    scopes: new Set(JSON.parse(row.scopes) as Scope[]),
    deviceIds: row.device_ids ? (JSON.parse(row.device_ids) as string[]) : null,
  };
}

/** Resolves a WebSocket upgrade request (dashboard) to a session. */
export function authFromUpgrade(req: IncomingMessage, ip: string | null): AuthContext | null {
  return sessionFromCookieHeader(req.headers.cookie, ip);
}

/* ------------------------------------------------------------ middleware */

const contexts = new WeakMap<Request, AuthContext>();

export function getAuth(req: Request): AuthContext {
  const ctx = contexts.get(req);
  if (!ctx) throw new Error("getAuth called on an unauthenticated request");
  return ctx;
}

/** Same-origin check for cookie-authenticated, state-changing requests. */
function originAllowed(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    // Browsers always send Origin on cross-site POSTs; non-browser clients
    // with a cookie are not a CSRF vector.
    return true;
  }
  if (config.publicUrl) return origin === new URL(config.publicUrl).origin;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const ip = req.ip ?? null;
  const ctx = tokenFromAuthHeader(req.headers.authorization, ip) ?? sessionFromCookieHeader(req.headers.cookie, ip);
  if (!ctx) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  if (ctx.kind === "session" && !SAFE_METHODS.has(req.method) && !originAllowed(req)) {
    res.status(403).json({ error: "bad origin" });
    return;
  }
  contexts.set(req, ctx);
  next();
}

/** Only an interactive session (not an API token) may manage settings, tokens and devices. */
export function requireSession(req: Request, res: Response, next: NextFunction): void {
  if (getAuth(req).kind !== "session") {
    res.status(403).json({ error: "this endpoint requires a dashboard session" });
    return;
  }
  next();
}

export function requireScope(scope: Scope) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!getAuth(req).scopes.has(scope)) {
      res.status(403).json({ error: `missing scope: ${scope}` });
      return;
    }
    next();
  };
}

export function canAccessDevice(ctx: AuthContext, deviceId: string): boolean {
  return ctx.deviceIds === null || ctx.deviceIds.includes(deviceId);
}

/* -------------------------------------------------------------- settings */

export async function changePassword(userId: number, current: string, next: string, keepSessionId?: string) {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as UserRow | undefined;
  if (!user || !(await verifyPassword(current, user.password_hash))) return false;
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(await hashPassword(next), userId);
  // Sign out every other session.
  db.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").run(userId, keepSessionId ?? "");
  return true;
}

export function listSessions(userId: number) {
  return db
    .prepare(
      "SELECT id, created_at, expires_at, last_seen, ip, user_agent FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen DESC",
    )
    .all(userId, Date.now()) as Array<{
    id: string;
    created_at: number;
    expires_at: number;
    last_seen: number;
    ip: string | null;
    user_agent: string | null;
  }>;
}

export function revokeSession(userId: number, sessionId: string): boolean {
  return db.prepare("DELETE FROM sessions WHERE user_id = ? AND id = ?").run(userId, sessionId).changes > 0;
}

export function setPendingTotp(userId: number, secret: string): void {
  db.prepare("UPDATE users SET totp_pending = ? WHERE id = ?").run(secret, userId);
}

export function confirmTotp(userId: number, code: string): boolean {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as UserRow | undefined;
  if (!user?.totp_pending) return false;
  const step = verifyTotp(user.totp_pending, code.trim());
  if (step === null) return false;
  lastTotpStep = Math.max(lastTotpStep, step);
  db.prepare("UPDATE users SET totp_secret = totp_pending, totp_pending = NULL WHERE id = ?").run(userId);
  return true;
}

export async function disableTotp(userId: number, password: string): Promise<boolean> {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as UserRow | undefined;
  if (!user || !(await verifyPassword(password, user.password_hash))) return false;
  db.prepare("UPDATE users SET totp_secret = NULL, totp_pending = NULL WHERE id = ?").run(userId);
  return true;
}

/* ------------------------------------------------------------ API tokens */

export interface ApiTokenInfo {
  id: number;
  name: string;
  prefix: string;
  scopes: Scope[];
  deviceIds: string[] | null;
  createdAt: number;
  lastUsed: number | null;
}

export function listTokens(): ApiTokenInfo[] {
  const rows = db.prepare("SELECT * FROM api_tokens ORDER BY created_at DESC").all() as Array<{
    id: number;
    name: string;
    prefix: string;
    scopes: string;
    device_ids: string | null;
    created_at: number;
    last_used: number | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: JSON.parse(r.scopes),
    deviceIds: r.device_ids ? JSON.parse(r.device_ids) : null,
    createdAt: r.created_at,
    lastUsed: r.last_used,
  }));
}

export function createToken(name: string, scopes: Scope[], deviceIds: string[] | null) {
  const token = `pct_${randomToken(32)}`;
  const info = db
    .prepare(
      "INSERT INTO api_tokens (name, token_hash, prefix, scopes, device_ids, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(
      name,
      sha256(token),
      token.slice(0, 10),
      JSON.stringify(scopes),
      deviceIds ? JSON.stringify(deviceIds) : null,
      Date.now(),
    );
  return { id: Number(info.lastInsertRowid), token };
}

export function deleteToken(id: number): boolean {
  return db.prepare("DELETE FROM api_tokens WHERE id = ?").run(id).changes > 0;
}

export function pruneSessions(): void {
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
}
