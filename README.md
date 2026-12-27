# pclock

Remote control for **your own** Linux PCs (built for Omarchy / Hyprland):

- lock one PC or all of them
- camera and screen snapshots and live view
- browse, download and upload files
- live telemetry (CPU, memory, temperatures, disk, battery, focused window) with 7 days of history
- an audit log of every remote action

The dashboard is built for phones first, and an HTTP API covers scripts and phone shortcuts.

```
server/   TypeScript + SQLite server and dashboard (one Docker image)
client/   Go client: single binary, runs as a systemd --user service
PROTOCOL.md  wire protocol between the two
```

> pclock is silent by design: nothing on the PC shows that the camera or screen is being watched.
> It's meant for machines you own. Turn on two-factor sign-in, because the dashboard password
> gives access to your camera and screen.

## Server

### Deploy (Coolify)

1. Create a Docker Compose resource from this repo. Use `docker-compose.yml` in the repo root.
2. Set the domain to `https://pclock.jk6.top`, pointing at port 3000.
3. Environment:

   | Variable | Default | |
   |---|---|---|
   | `PUBLIC_URL` | – | `https://pclock.jk6.top`. Enables Secure cookies and the Origin check. |
   | `ADMIN_PASSWORD` | – | Initial password (min. 12 chars). If empty, a random one is printed once in the log. |
   | `ADMIN_PASSWORD_RESET` | – | Set to `1` for one start to reset the password to `ADMIN_PASSWORD`. |
   | `TRUST_PROXY` | `1` | Number of reverse proxies in front (for real client IPs). |
   | `SESSION_DAYS` | `30` | Dashboard session lifetime. |
   | `METRICS_RETENTION_DAYS` | `7` | Telemetry history. |
   | `AUDIT_RETENTION_DAYS` | `90` | Audit log retention. |
   | `MAX_UPLOAD_MB` | `512` | Upload size limit. |

4. All data (SQLite) lives in the `pclock-data` volume at `/data`.

Then sign in, open **Settings** and set up two-factor sign-in.

### Run locally

```sh
cd server
npm install
ADMIN_PASSWORD=dev-password-123 npm run dev    # http://0.0.0.0:3000
npm run typecheck
```

Requires Node 24+. The server runs the TypeScript directly, so there's no build step.

## Client (Omarchy / Arch)

```sh
# Build and install from the repo
cd client/packaging && makepkg -si
#   or, without the package: cd client && sudo make install

pclock enroll https://pclock.jk6.top   # prints a pairing code
# → approve the code on the dashboard (Devices page)
systemctl --user enable --now pclock
```

It needs `grim` (screen), `ffmpeg` (camera, optional) and Hyprland. `pclock status` shows what was detected.
Removing the device in the dashboard revokes its key immediately; the client then exits and stays stopped.

Config is stored in `~/.config/pclock/config.json` (mode 0600). Optional keys:

```json
{
  "lockCommand": "hyprlock",
  "camera": { "device": "/dev/video0", "streamSize": "640x480", "snapshotSize": "1280x720" },
  "disable": ["camera"]
}
```

## API

Create a token under **Settings → API tokens**. Each token has scopes (`read`, `lock`, `screen`,
`camera`, `files:read`, `files:write`) and can be limited to specific devices.

```sh
T="Authorization: Bearer pct_…"
U=https://pclock.jk6.top/api

curl -H "$T" $U/devices                                   # list devices + live telemetry
curl -X POST -H "$T" $U/lock                              # lock every online device
curl -X POST -H "$T" $U/devices/<id>/lock                 # lock one
curl -H "$T" -o shot.jpg $U/devices/<id>/snapshot/screen  # screenshot
curl -H "$T" -o cam.jpg  $U/devices/<id>/snapshot/camera  # camera photo
curl -H "$T" "$U/devices/<id>/metrics?range=24h"          # history: 1h | 6h | 24h | 7d
curl -H "$T" "$U/devices/<id>/files?path=~/Downloads"     # list a folder
curl -H "$T" -o f.pdf "$U/devices/<id>/files/download?path=~/f.pdf"
curl -X PUT -H "$T" --data-binary @f.pdf "$U/devices/<id>/files/upload?path=~/f.pdf"
```

On iOS Shortcuts, use "Get contents of URL" with method POST and the `Authorization` header.

Actions taken with a token (locks, snapshots, file access, …) appear in the audit log as `token:<name>`.
