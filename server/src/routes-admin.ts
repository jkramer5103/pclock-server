import express, { type Router } from "express";
import QRCode from "qrcode";
import { audit, listAudit } from "./audit.ts";
import {
  changePassword,
  confirmTotp,
  createToken,
  deleteToken,
  disableTotp,
  getAdmin,
  getAuth,
  listSessions,
  listTokens,
  requireSession,
  revokeSession,
  SCOPES,
  setPendingTotp,
  type Scope,
} from "./auth.ts";
import { totpSecret, totpUri } from "./crypto.ts";
import { broadcastDevice, broadcastDeviceRemoved, broadcastPairing, closeDashSessions, deviceView } from "./dash.ts";
import { approvePairing, deleteDevice, getDevice, listPendingPairings, rejectPairing, renameDevice } from "./devices.ts";
import { hub } from "./hub.ts";
import { h, HttpError } from "./util.ts";

function str(v: unknown, field: string, max = 200): string {
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `${field} required`);
  if (v.length > max) throw new HttpError(400, `${field} too long`);
  return v.trim();
}

export function adminRoutes(): Router {
  const r = express.Router();
  const json = express.json({ limit: "64kb" });

  /** Who am I — available to tokens too, so scripts can check their scopes. */
  r.get("/me", (req, res) => {
    const ctx = getAuth(req);
    res.json({
      kind: ctx.kind,
      actor: ctx.actor.name,
      scopes: [...ctx.scopes],
      deviceIds: ctx.deviceIds,
      totpEnabled: ctx.kind === "session" ? Boolean(getAdmin().totp_secret) : undefined,
    });
  });

  r.use(requireSession);

  /* ------------------------------------------------------- devices */

  r.patch("/devices/:id", json, (req, res) => {
    const ctx = getAuth(req);
    const id = String(req.params.id);
    const name = str(req.body?.name, "name", 100);
    if (!renameDevice(id, name)) throw new HttpError(404, "device not found");
    audit(ctx.actor, "device.rename", { deviceId: id, detail: { name } });
    broadcastDevice(id);
    res.json(deviceView(getDevice(id)!));
  });

  r.delete("/devices/:id", (req, res) => {
    const ctx = getAuth(req);
    const id = String(req.params.id);
    const row = getDevice(id);
    if (!row) throw new HttpError(404, "device not found");
    hub.disconnect(id);
    // Log before deleting so the entry still resolves the device name.
    audit(ctx.actor, "device.delete", { deviceId: id, detail: { name: row.name } });
    deleteDevice(id);
    broadcastDeviceRemoved(id);
    res.json({ ok: true });
  });

  /* ------------------------------------------------------- pairing */

  r.get("/pairing", (_req, res) => {
    res.json(listPendingPairings());
  });

  r.post("/pairing/:id/approve", json, (req, res) => {
    const ctx = getAuth(req);
    const name = typeof req.body?.name === "string" ? req.body.name.slice(0, 100) : undefined;
    const row = approvePairing(String(req.params.id), name);
    if (!row) throw new HttpError(404, "pairing request not found or expired");
    audit(ctx.actor, "pairing.approve", { deviceId: row.id, detail: { name: row.name } });
    broadcastPairing();
    broadcastDevice(row.id);
    res.json(deviceView(row));
  });

  r.post("/pairing/:id/reject", (req, res) => {
    const ctx = getAuth(req);
    if (!rejectPairing(String(req.params.id))) throw new HttpError(404, "pairing request not found");
    audit(ctx.actor, "pairing.reject", { detail: { id: req.params.id } });
    broadcastPairing();
    res.json({ ok: true });
  });

  /* --------------------------------------------------------- audit */

  r.get("/audit", (req, res) => {
    res.json(
      listAudit({
        before: Number(req.query.before) || undefined,
        limit: Number(req.query.limit) || undefined,
        deviceId: typeof req.query.deviceId === "string" ? req.query.deviceId : undefined,
        action: typeof req.query.action === "string" ? req.query.action : undefined,
      }),
    );
  });

  /* -------------------------------------------------------- tokens */

  r.get("/tokens", (_req, res) => {
    res.json({ tokens: listTokens(), scopes: SCOPES });
  });

  r.post("/tokens", json, (req, res) => {
    const ctx = getAuth(req);
    const name = str(req.body?.name, "name", 100);
    const scopes = Array.isArray(req.body?.scopes) ? req.body.scopes : [];
    if (!scopes.length || !scopes.every((s: unknown) => SCOPES.includes(s as Scope))) {
      throw new HttpError(400, `scopes must be a non-empty subset of: ${SCOPES.join(", ")}`);
    }
    let deviceIds: string[] | null = null;
    if (Array.isArray(req.body?.deviceIds) && req.body.deviceIds.length) {
      deviceIds = req.body.deviceIds.filter((d: unknown) => typeof d === "string" && getDevice(d));
      if (!deviceIds!.length) throw new HttpError(400, "no valid deviceIds");
    }
    const created = createToken(name, [...new Set(scopes as Scope[])], deviceIds);
    audit(ctx.actor, "token.create", { detail: { name, scopes, deviceIds } });
    res.status(201).json(created);
  });

  r.delete("/tokens/:id", (req, res) => {
    const ctx = getAuth(req);
    if (!deleteToken(Number(req.params.id))) throw new HttpError(404, "token not found");
    audit(ctx.actor, "token.delete", { detail: { id: Number(req.params.id) } });
    res.json({ ok: true });
  });

  /* ------------------------------------------------------ settings */

  r.post(
    "/settings/password",
    json,
    h(async (req, res) => {
      const ctx = getAuth(req);
      const current = str(req.body?.current, "current password", 1024);
      const next = str(req.body?.next, "new password", 1024);
      if (next.length < 12) throw new HttpError(400, "new password must be at least 12 characters");
      if (!(await changePassword(ctx.userId!, current, next, ctx.sessionId))) {
        throw new HttpError(403, "current password is wrong");
      }
      audit(ctx.actor, "auth.password.change");
      res.json({ ok: true });
    }),
  );

  r.post(
    "/settings/totp/setup",
    h(async (req, res) => {
      const ctx = getAuth(req);
      if (getAdmin().totp_secret) throw new HttpError(409, "two-factor is already enabled");
      const secret = totpSecret();
      setPendingTotp(ctx.userId!, secret);
      const uri = totpUri(secret, ctx.actor.name);
      res.json({ secret, uri, qr: await QRCode.toDataURL(uri, { margin: 1, width: 240 }) });
    }),
  );

  r.post("/settings/totp/confirm", json, (req, res) => {
    const ctx = getAuth(req);
    if (!confirmTotp(ctx.userId!, str(req.body?.code, "code", 10))) throw new HttpError(400, "code did not match");
    audit(ctx.actor, "auth.totp.enable");
    res.json({ ok: true });
  });

  r.post(
    "/settings/totp/disable",
    json,
    h(async (req, res) => {
      const ctx = getAuth(req);
      if (!(await disableTotp(ctx.userId!, str(req.body?.password, "password", 1024)))) {
        throw new HttpError(403, "password is wrong");
      }
      audit(ctx.actor, "auth.totp.disable");
      res.json({ ok: true });
    }),
  );

  r.get("/sessions", (req, res) => {
    const ctx = getAuth(req);
    res.json(
      listSessions(ctx.userId!).map((s) => ({
        // Expose only a short, non-secret handle; the id itself is a token hash.
        id: s.id,
        current: s.id === ctx.sessionId,
        createdAt: s.created_at,
        lastSeen: s.last_seen,
        ip: s.ip,
        userAgent: s.user_agent,
      })),
    );
  });

  r.delete("/sessions/:id", (req, res) => {
    const ctx = getAuth(req);
    const id = String(req.params.id);
    if (!revokeSession(ctx.userId!, id)) throw new HttpError(404, "session not found");
    closeDashSessions(id);
    audit(ctx.actor, "auth.session.revoke", { detail: { current: id === ctx.sessionId } });
    res.json({ ok: true });
  });

  return r;
}
