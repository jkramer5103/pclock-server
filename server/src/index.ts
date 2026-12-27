import express from "express";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { config } from "./config.ts";
import { apiRouter } from "./api.ts";
import { audit, pruneAudit } from "./audit.ts";
import { authFromUpgrade, ensureAdmin, pruneSessions } from "./auth.ts";
import { attachDashboard } from "./dash.ts";
import { deviceByKey, pruneMetrics, prunePairings } from "./devices.ts";
import { hub } from "./hub.ts";

await ensureAdmin();

const app = express();
app.set("trust proxy", config.trustProxy);
app.disable("x-powered-by");

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  );
  next();
});

app.use("/api", apiRouter());

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
app.use(express.static(publicDir, { index: "index.html", maxAge: "1h" }));
// SPA fallback for client-side routes.
app.get(/^\/(?!api\/|ws\/).*/, (_req, res) => res.sendFile(path.join(publicDir, "index.html")));

const server = http.createServer(app);

/* ------------------------------------------------------------- sockets */

const deviceWss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
const dashWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

/** Client IP for a raw upgrade request, honouring the same proxy hops as Express. */
function upgradeIp(req: http.IncomingMessage): string | null {
  const xff = req.headers["x-forwarded-for"];
  if (config.trustProxy > 0 && typeof xff === "string") {
    const hops = xff.split(",").map((s) => s.trim());
    return hops[Math.max(hops.length - config.trustProxy, 0)] ?? null;
  }
  return req.socket.remoteAddress ?? null;
}

function reject(socket: import("node:stream").Duplex, status: number, text: string) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url ?? "/", "http://x");
  const ip = upgradeIp(req);

  if (pathname === "/ws/device") {
    const auth = req.headers.authorization;
    const key = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const device = key ? deviceByKey(key) : undefined;
    if (!device) return reject(socket, 401, "Unauthorized");
    deviceWss.handleUpgrade(req, socket, head, (ws) => {
      hub.attach(device.id, ws, ip);
      audit({ name: `device:${device.name}`, ip }, "device.connect", { deviceId: device.id });
      ws.on("close", (code) => {
        audit({ name: `device:${device.name}`, ip }, "device.disconnect", { deviceId: device.id, detail: { code } });
      });
      keepAlive(ws);
    });
    return;
  }

  if (pathname === "/ws/dash") {
    const auth = authFromUpgrade(req, ip);
    if (!auth) return reject(socket, 401, "Unauthorized");
    const origin = req.headers.origin;
    if (config.publicUrl && origin && origin !== new URL(config.publicUrl).origin) {
      return reject(socket, 403, "Forbidden");
    }
    dashWss.handleUpgrade(req, socket, head, (ws) => {
      attachDashboard(ws, auth, req.headers.cookie);
      keepAlive(ws);
    });
    return;
  }

  reject(socket, 404, "Not Found");
});

/** Terminates sockets that stop answering pings (dead NAT mappings, sleeping laptops). */
function keepAlive(ws: import("ws").WebSocket) {
  let alive = true;
  ws.on("pong", () => (alive = true));
  const timer = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    ws.ping();
  }, 30_000);
  ws.on("close", () => clearInterval(timer));
}

/* --------------------------------------------------------- maintenance */

function maintenance() {
  try {
    pruneAudit();
    pruneMetrics();
    pruneSessions();
    prunePairings();
  } catch (err) {
    console.error("maintenance failed:", err);
  }
}
maintenance();
setInterval(maintenance, 3_600_000).unref();

server.listen(config.port, config.host, () => {
  console.log(`pclock server listening on http://${config.host}:${config.port}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.log(`${sig} received, shutting down`);
    server.close();
    for (const ws of [...deviceWss.clients, ...dashWss.clients]) ws.close(1001, "Server shutting down");
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
