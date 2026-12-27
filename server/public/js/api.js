// REST client + live dashboard socket.

export class ApiError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

export async function api(method, path, body) {
  const opts = { method, headers: {}, credentials: "same-origin" };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`/api${path}`, opts);
  let data = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    if (res.status === 401 && path !== "/login") onUnauthorized();
    throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`, data);
  }
  return data;
}

export const get = (p) => api("GET", p);
export const post = (p, b) => api("POST", p, b ?? {});
export const patch = (p, b) => api("PATCH", p, b);
export const del = (p) => api("DELETE", p);

/** Uploads a File with progress; resolves with the JSON response. */
export function upload(path, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `/api${path}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new ApiError(xhr.status, data?.error ?? `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new ApiError(0, "network error"));
    xhr.send(file);
  });
}

/* ------------------------------------------------------------------ store */

/** Live state fed by /ws/dash. Views subscribe with store.on(). */
export const store = {
  devices: new Map(),
  pending: [],
  connected: false,
  listeners: new Map(),
  ws: null,
  retry: 0,

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.listeners.get(event)?.delete(fn);
  },

  emit(event, payload) {
    for (const fn of this.listeners.get(event) ?? []) {
      try {
        fn(payload);
      } catch (err) {
        console.error(err);
      }
    }
  },

  connect() {
    if (this.ws) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws/dash`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      this.connected = true;
      this.emit("connection", true);
      // Re-subscribe streams that were open before a reconnect.
      for (const key of this.subscriptions) {
        const [deviceId, stream] = key.split("|");
        ws.send(JSON.stringify({ type: "subscribe", deviceId, stream }));
      }
    };

    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return this.onFrame(e.data);
      const msg = JSON.parse(e.data);
      switch (msg.type) {
        case "devices":
          this.devices = new Map(msg.devices.map((d) => [d.id, d]));
          this.emit("devices");
          break;
        case "device":
          this.devices.set(msg.device.id, msg.device);
          this.emit("device", msg.device);
          this.emit("devices");
          break;
        case "device-removed":
          this.devices.delete(msg.id);
          this.emit("device-removed", msg.id);
          this.emit("devices");
          break;
        case "pairing":
          this.pending = msg.pending;
          this.emit("pairing", msg.pending);
          break;
        case "audit":
          this.emit("audit", msg.entry);
          break;
        case "stream-error":
          this.subscriptions.delete(`${msg.deviceId}|${msg.stream}`);
          this.emit("stream-error", msg);
          break;
      }
    };

    ws.onclose = (e) => {
      this.ws = null;
      this.connected = false;
      this.emit("connection", false);
      if (e.code === 4001) {
        onUnauthorized();
        return;
      }
      if (this.stopped) return;
      const delay = Math.min(1000 * 2 ** this.retry++, 15000);
      setTimeout(() => this.connect(), delay);
    };
  },

  disconnect() {
    this.stopped = true;
    this.subscriptions.clear();
    this.ws?.close();
  },

  start() {
    this.stopped = false;
    this.connect();
  },

  /* live streams */
  subscriptions: new Set(),

  subscribe(deviceId, stream) {
    const key = `${deviceId}|${stream}`;
    if (this.subscriptions.has(key)) return;
    this.subscriptions.add(key);
    this.ws?.readyState === WebSocket.OPEN && this.ws.send(JSON.stringify({ type: "subscribe", deviceId, stream }));
  },

  unsubscribe(deviceId, stream) {
    const key = `${deviceId}|${stream}`;
    if (!this.subscriptions.delete(key)) return;
    this.ws?.readyState === WebSocket.OPEN && this.ws.send(JSON.stringify({ type: "unsubscribe", deviceId, stream }));
  },

  onFrame(buf) {
    const view = new DataView(buf);
    const n = view.getUint32(0);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
    const blob = new Blob([new Uint8Array(buf, 4 + n)], { type: header.mime || "image/jpeg" });
    this.emit("frame", { ...header, blob });
  },
};
