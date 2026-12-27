# pclock protocol

The server and each device client talk over one persistent WebSocket.
The dashboard talks to the server over a separate WebSocket plus a REST API.

## Device connection

```
GET wss://<server>/ws/device
Authorization: Bearer <device key>
```

The device key is issued during enrollment (see below). The server closes the
socket with code `4001` if the key is unknown or revoked. A revoked device is
dropped immediately.

Both sides send WebSocket pings; the server terminates a socket that misses a
ping for 60 s, and the client reconnects with exponential backoff
(1 s → 30 s, with jitter).

### Frames

- **Text frames** carry one JSON object with a `type` field.
- **Binary frames** carry media and file data:

```
[ uint32 big-endian header length N ][ N bytes UTF-8 JSON header ][ payload bytes ]
```

The JSON header always has a `type` field.

### Request / response

Requests from the server carry a string `id`. The device answers each one with
exactly one `result` (or, for file reads, a sequence of `fs-chunk` binary
frames ending in `last: true`, or a `result` with `ok: false` on failure).

```json
{ "type": "result", "id": "r42", "ok": true, "data": { } }
{ "type": "result", "id": "r42", "ok": false, "error": "permission denied" }
```

The server times requests out after 30 s (snapshots, listings) and fails the
pending HTTP call with `504`.

## Device → server

| type        | frame  | fields |
|-------------|--------|--------|
| `hello`     | text   | `hostname`, `os`, `version`, `capabilities: string[]` |
| `telemetry` | text   | see below; sent every 5 s |
| `result`    | text   | `id`, `ok`, `data?`, `error?` |
| `snapshot`  | binary | header `{type, id, kind: "camera"\|"screen", mime}`, payload = image |
| `frame`     | binary | header `{type, stream: "camera"\|"screen", mime}`, payload = JPEG |
| `fs-chunk`  | binary | header `{type, id, seq, last}`, payload = file bytes |

`hello` must be the first message. Capabilities are drawn from
`lock`, `camera`, `screen`, `files`, `telemetry`; the dashboard hides
controls the device doesn't advertise.

### Telemetry

```json
{
  "type": "telemetry",
  "cpu": 12.5,
  "load": [0.42, 0.51, 0.60],
  "mem": { "used": 6123456512, "total": 16777216000 },
  "disk": { "used": 210000000000, "total": 500000000000 },
  "temps": { "cpu": 54.0 },
  "battery": { "percent": 81, "charging": false },
  "idleMs": 4200,
  "locked": false,
  "activeWindow": "kitty — nvim",
  "uptime": 86400
}
```

Every field except `type` is optional; `null` means "not available on this
machine" (for example `battery` on a desktop).

## Server → device

| type           | fields | reply |
|----------------|--------|-------|
| `lock`         | `id` | `result` |
| `snapshot`     | `id`, `kind: "camera"\|"screen"` | binary `snapshot` or failed `result` |
| `stream-start` | `stream: "camera"\|"screen"`, `fps` | binary `frame`s until stopped |
| `stream-stop`  | `stream` | — |
| `fs-list`      | `id`, `path` | `result` with `data: { path, entries: [{name, dir, size, mtime}] }` |
| `fs-read`      | `id`, `path` | binary `fs-chunk`s, last one has `last: true` |
| `fs-write`     | `id`, `path`, `size` | then the server sends binary `fs-chunk`s; device replies `result` after the last chunk |

Paths are absolute. `~` is expanded by the client to the user's home
directory. The client refuses `fs-write` onto an existing directory.

Streams are reference-counted by the server: it sends `stream-start` when the
first dashboard viewer subscribes and `stream-stop` when the last one leaves
(or the viewer's socket closes). The client must also stop a stream on its own
if it receives no `stream-start` refresh for 30 s; the server re-sends
`stream-start` every 10 s while viewers remain.

## Enrollment

1. On the PC: `pclock enroll https://pclock.example.com`
2. The client calls `POST /api/enroll` with `{hostname}` and receives
   `{ requestId, code, pollToken }`. It prints the 6-character code.
3. In the dashboard, the admin approves the pending request whose code matches.
4. The client polls `GET /api/enroll/<requestId>?pollToken=…` every 2 s until
   it gets `{ status: "approved", deviceId, deviceKey }` or
   `{ status: "rejected" }`. Requests expire after 10 minutes.
5. The client stores the server URL and device key in
   `~/.config/pclock/config.json` (mode `0600`).

The device key is shown only once; the server stores a SHA-256 hash of it.

## Dashboard WebSocket

```
GET wss://<server>/ws/dash      (session cookie required)
```

Server → dashboard (text):

- `devices` — full device list on connect
- `device` — one device changed (online state, telemetry, info)
- `pairing` — pending enrollment requests changed

Dashboard → server (text):

- `{ "type": "subscribe", "deviceId", "stream" }`
- `{ "type": "unsubscribe", "deviceId", "stream" }`

Server → dashboard (binary): live `frame`s with header
`{type: "frame", deviceId, stream, mime}`.
