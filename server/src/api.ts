import express, { type Request, type Response, type NextFunction, type Router } from "express";
import { h, HttpError } from "./util.ts";
import { audit } from "./audit.ts";
import {
  clearSessionCookie,
  login,
  logout,
  requireAuth,
  sessionCookie,
  sessionFromCookieHeader,
} from "./auth.ts";
import { createPairing, getDevice, pollPairing } from "./devices.ts";
import { broadcastPairing, closeDashSessions } from "./dash.ts";
import { DeviceError } from "./hub.ts";
import { protectedRoutes } from "./api-protected.ts";

/* ------------------------------------------------------ enroll limiting */

const ENROLL_WINDOW_MS = 10 * 60_000;
const ENROLL_PER_IP = 5;
const enrollHits = new Map<string, number[]>();

function enrollAllowed(ip: string): boolean {
  const now = Date.now();
  const list = (enrollHits.get(ip) ?? []).filter((t) => now - t < ENROLL_WINDOW_MS);
  if (list.length >= ENROLL_PER_IP) {
    enrollHits.set(ip, list);
    return false;
  }
  list.push(now);
  enrollHits.set(ip, list);
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of enrollHits) {
    const r = list.filter((t) => now - t < ENROLL_WINDOW_MS);
    if (r.length) enrollHits.set(ip, r);
    else enrollHits.delete(ip);
  }
}, 60_000).unref();

/* ---------------------------------------------------------------- router */

export function apiRouter(): Router {
  const r = express.Router();
  const json = express.json({ limit: "64kb" });

  r.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  r.post(
    "/login",
    json,
    h(async (req, res) => {
      const ip = req.ip ?? "unknown";
      const { username, password, totp } = req.body ?? {};
      if (typeof password !== "string" || password.length > 1024) throw new HttpError(400, "password required");
      const user = typeof username === "string" && username ? username : "admin";
      const result = await login(user, password, typeof totp === "string" ? totp : undefined, ip, req.headers["user-agent"]);

      if (result.ok) {
        audit({ name: user, ip }, "auth.login");
        res.setHeader("Set-Cookie", sessionCookie(result.token, result.expiresAt));
        res.json({ ok: true });
        return;
      }
      if (result.reason === "totp_required") {
        res.status(401).json({ error: "totp_required" });
        return;
      }
      if (result.reason === "rate_limited") {
        res.setHeader("Retry-After", Math.ceil((result.retryAfterMs ?? 60_000) / 1000));
        res.status(429).json({ error: "too many attempts, try again later" });
        return;
      }
      audit({ name: user, ip }, "auth.login.failed");
      res.status(401).json({ error: "invalid credentials" });
    }),
  );

  r.post("/logout", (req, res) => {
    const ctx = sessionFromCookieHeader(req.headers.cookie, req.ip ?? null);
    if (ctx?.sessionId) {
      logout(ctx.sessionId);
      closeDashSessions(ctx.sessionId);
      audit(ctx.actor, "auth.logout");
    }
    res.setHeader("Set-Cookie", clearSessionCookie());
    res.json({ ok: true });
  });

  /* ----------------------------------------------------- enrollment */

  r.post(
    "/enroll",
    json,
    h(async (req, res) => {
      const ip = req.ip ?? "unknown";
      if (!enrollAllowed(ip)) throw new HttpError(429, "too many enrollment requests");
      const hostname = typeof req.body?.hostname === "string" ? req.body.hostname : null;
      const p = createPairing(hostname, ip);
      if (!p) throw new HttpError(429, "too many pending enrollment requests");
      broadcastPairing();
      res.status(201).json(p);
    }),
  );

  r.get("/enroll/:id", (req, res) => {
    const pollToken = typeof req.query.pollToken === "string" ? req.query.pollToken : "";
    const result = pollPairing(String(req.params.id), pollToken);
    if (!result) {
      res.status(404).json({ error: "unknown request" });
      return;
    }
    if (result.status === "approved") {
      const name = getDevice(result.deviceId)?.name ?? result.deviceId;
      audit({ name: `device:${name}`, ip: req.ip }, "device.enrolled", { deviceId: result.deviceId });
      broadcastPairing();
    }
    res.json(result);
  });

  /* ------------------------------------------------------ protected */

  r.use(requireAuth);
  r.use(protectedRoutes());

  /* --------------------------------------------------------- errors */

  r.use((_req, res) => {
    res.status(404).json({ error: "not found" });
  });

  r.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    // Errors we raised on purpose carry a safe message; anything else is a bug.
    const known = err instanceof HttpError || err instanceof DeviceError;
    // body-parser errors (bad JSON, too large) carry a 4xx status and safe message.
    const clientErr = !known && typeof (err as { status?: number })?.status === "number" && (err as { status: number }).status < 500;
    const status = known || clientErr ? (err as { status: number }).status : 500;
    if (!known && !clientErr) console.error(`${req.method} ${req.originalUrl}:`, err);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.status(status).json({ error: known || clientErr ? (err as Error).message : "internal error" });
  });

  return r;
}
