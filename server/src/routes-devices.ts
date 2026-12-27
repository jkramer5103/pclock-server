import express, { type Request, type Router } from "express";
import path from "node:path";
import { audit } from "./audit.ts";
import { canAccessDevice, getAuth, requireScope, type AuthContext } from "./auth.ts";
import { config } from "./config.ts";
import { deviceView } from "./dash.ts";
import { getDevice, getMetrics, listDevices, type DeviceRow } from "./devices.ts";
import { hub, STREAM_KINDS, type StreamKind } from "./hub.ts";
import { h, HttpError } from "./util.ts";

const RANGES: Record<string, number> = {
  "1h": 3_600_000,
  "6h": 6 * 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
};

function device(req: Request): { row: DeviceRow; ctx: AuthContext } {
  const ctx = getAuth(req);
  const id = String(req.params.id);
  const row = getDevice(id);
  // Same 404 for "doesn't exist" and "token may not see it".
  if (!row || !canAccessDevice(ctx, id)) throw new HttpError(404, "device not found");
  return { row, ctx };
}

function queryPath(req: Request): string {
  const p = req.query.path;
  if (typeof p !== "string" || !p) throw new HttpError(400, "path required");
  if (p.length > 4096 || p.includes("\0")) throw new HttpError(400, "invalid path");
  return p;
}

/** RFC 6266 Content-Disposition with a UTF-8 filename. */
function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function deviceRoutes(): Router {
  const r = express.Router();

  r.get("/devices", requireScope("read"), (req, res) => {
    const ctx = getAuth(req);
    res.json(listDevices().filter((d) => canAccessDevice(ctx, d.id)).map(deviceView));
  });

  r.get("/devices/:id", requireScope("read"), (req, res) => {
    res.json(deviceView(device(req).row));
  });

  r.get("/devices/:id/metrics", requireScope("read"), (req, res) => {
    const { row } = device(req);
    const range = RANGES[String(req.query.range ?? "24h")] ?? RANGES["24h"];
    res.json(getMetrics(row.id, range));
  });

  /* ------------------------------------------------------------ lock */

  r.post(
    "/devices/:id/lock",
    requireScope("lock"),
    h(async (req, res) => {
      const { row, ctx } = device(req);
      await hub.lock(row.id);
      audit(ctx.actor, "device.lock", { deviceId: row.id });
      res.json({ ok: true });
    }),
  );

  /** Locks every online device the caller can reach. Handy for a one-tap shortcut. */
  r.post(
    "/lock",
    requireScope("lock"),
    h(async (req, res) => {
      const ctx = getAuth(req);
      const targets = listDevices().filter((d) => canAccessDevice(ctx, d.id) && hub.isOnline(d.id));
      const results = await Promise.all(
        targets.map(async (d) => {
          try {
            await hub.lock(d.id);
            audit(ctx.actor, "device.lock", { deviceId: d.id });
            return { id: d.id, name: d.name, ok: true };
          } catch (err) {
            return { id: d.id, name: d.name, ok: false, error: (err as Error).message };
          }
        }),
      );
      if (results.length === 0) throw new HttpError(503, "no devices online");
      res.json({ ok: results.every((x) => x.ok), results });
    }),
  );

  /* ------------------------------------------------------- snapshots */

  r.get(
    "/devices/:id/snapshot/:kind",
    h(async (req, res) => {
      const kind = String(req.params.kind) as StreamKind;
      if (!STREAM_KINDS.includes(kind)) throw new HttpError(404, "unknown snapshot kind");
      const ctx = getAuth(req);
      if (!ctx.scopes.has(kind)) throw new HttpError(403, `missing scope: ${kind}`);
      const { row } = device(req);
      const shot = await hub.snapshot(row.id, kind);
      audit(ctx.actor, `${kind}.snapshot`, { deviceId: row.id, detail: { bytes: shot.data.length } });
      res.setHeader("Content-Type", shot.mime);
      res.setHeader("Cache-Control", "no-store");
      if (req.query.download) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const ext = shot.mime === "image/png" ? "png" : "jpg";
        res.setHeader("Content-Disposition", attachment(`${row.name}-${kind}-${stamp}.${ext}`));
      }
      res.end(shot.data);
    }),
  );

  /* ----------------------------------------------------------- files */

  r.get(
    "/devices/:id/files",
    requireScope("files:read"),
    h(async (req, res) => {
      const { row, ctx } = device(req);
      const p = typeof req.query.path === "string" && req.query.path ? req.query.path : "~";
      const listing = await hub.listDir(row.id, p);
      audit(ctx.actor, "files.list", { deviceId: row.id, detail: { path: p } });
      res.json(listing);
    }),
  );

  r.get(
    "/devices/:id/files/download",
    requireScope("files:read"),
    h(async (req, res) => {
      const { row, ctx } = device(req);
      const p = queryPath(req);
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", attachment(path.posix.basename(p) || "download"));
      res.setHeader("Cache-Control", "no-store");
      await hub.readFile(row.id, p, res, () => audit(ctx.actor, "files.download", { deviceId: row.id, detail: { path: p } }));
      res.end();
    }),
  );

  r.put(
    "/devices/:id/files/upload",
    requireScope("files:write"),
    h(async (req, res) => {
      const { row, ctx } = device(req);
      const p = queryPath(req);
      const size = Number(req.headers["content-length"]);
      if (!Number.isFinite(size) || size < 0) throw new HttpError(411, "Content-Length required");
      if (size > config.maxUploadBytes) throw new HttpError(413, "file too large");
      const result = await hub.writeFile(row.id, p, size, req);
      audit(ctx.actor, "files.upload", { deviceId: row.id, detail: { path: p, bytes: size } });
      res.json({ ok: true, result });
    }),
  );

  return r;
}
