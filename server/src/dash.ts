import type { WebSocket } from "ws";
import { hub, STREAM_KINDS, type StreamKind, type Viewer } from "./hub.ts";
import { getDevice, listDevices, listPendingPairings, type DeviceRow } from "./devices.ts";
import { audit, onAudit } from "./audit.ts";
import { sessionFromCookieHeader, type AuthContext } from "./auth.ts";

export function deviceView(row: DeviceRow) {
  const live = hub.connectionInfo(row.id);
  return {
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    os: row.os,
    version: row.version,
    capabilities: live?.capabilities ?? (row.capabilities ? JSON.parse(row.capabilities) : []),
    online: live !== null,
    connectedAt: live?.connectedAt ?? null,
    streams: live?.streams ?? [],
    createdAt: row.created_at,
    lastSeen: row.last_seen,
    lastIp: row.last_ip,
    telemetry: row.last_telemetry ? JSON.parse(row.last_telemetry) : null,
  };
}

const MAX_VIEWER_BUFFER = 2 * 1024 * 1024;
const SESSION_RECHECK_MS = 60_000;

interface DashClient {
  ws: WebSocket;
  auth: AuthContext;
  viewer: Viewer;
  cookie: string | undefined;
}

const clients = new Set<DashClient>();

function broadcast(msg: unknown): void {
  const text = JSON.stringify(msg);
  for (const c of clients) if (c.ws.readyState === c.ws.OPEN) c.ws.send(text);
}

hub.events.on("device", (id: string) => {
  const row = getDevice(id);
  if (row) broadcast({ type: "device", device: deviceView(row) });
});

export function broadcastDeviceRemoved(id: string): void {
  broadcast({ type: "device-removed", id });
}

export function broadcastDevice(id: string): void {
  hub.events.emit("device", id);
}

export function broadcastPairing(): void {
  broadcast({ type: "pairing", pending: listPendingPairings() });
}

onAudit((entry) => broadcast({ type: "audit", entry }));

export function attachDashboard(ws: WebSocket, auth: AuthContext, cookie: string | undefined): void {
  const client: DashClient = {
    ws,
    auth,
    cookie,
    viewer: {
      sendFrame(buf) {
        // Drop frames for slow viewers rather than queueing them in memory.
        if (ws.readyState !== ws.OPEN || ws.bufferedAmount > MAX_VIEWER_BUFFER) return false;
        ws.send(buf);
        return true;
      },
    },
  };
  clients.add(client);

  ws.send(JSON.stringify({ type: "devices", devices: listDevices().map(deviceView) }));
  ws.send(JSON.stringify({ type: "pairing", pending: listPendingPairings() }));

  // Close the socket if the session is logged out or revoked elsewhere.
  const recheck = setInterval(() => {
    if (!sessionFromCookieHeader(cookie, auth.actor.ip ?? null)) ws.close(4001, "Session ended");
  }, SESSION_RECHECK_MS);

  const watching = new Set<string>();

  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    let msg: any;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    const kind = msg?.stream as StreamKind;
    const deviceId = typeof msg?.deviceId === "string" ? msg.deviceId : "";
    if (!STREAM_KINDS.includes(kind) || !deviceId) return;
    const key = `${deviceId}:${kind}`;

    if (msg.type === "subscribe") {
      if (watching.has(key)) return;
      try {
        hub.subscribe(deviceId, kind, client.viewer);
        watching.add(key);
        audit(auth.actor, `${kind}.stream.start`, { deviceId });
      } catch (err) {
        ws.send(JSON.stringify({ type: "stream-error", deviceId, stream: kind, error: (err as Error).message }));
      }
    } else if (msg.type === "unsubscribe") {
      if (!watching.delete(key)) return;
      hub.unsubscribe(deviceId, kind, client.viewer);
      audit(auth.actor, `${kind}.stream.stop`, { deviceId });
    }
  });

  ws.on("close", () => {
    clearInterval(recheck);
    clients.delete(client);
    for (const key of watching) {
      const [deviceId, kind] = key.split(":");
      audit(auth.actor, `${kind}.stream.stop`, { deviceId });
    }
    hub.unsubscribeAll(client.viewer);
  });
}

/** Closes every dashboard socket belonging to a session (used on logout). */
export function closeDashSessions(sessionId: string | null): void {
  for (const c of clients) {
    if (sessionId === null || c.auth.sessionId === sessionId) c.ws.close(4001, "Session ended");
  }
}
