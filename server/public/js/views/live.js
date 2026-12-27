import { ApiError, store } from "../api.js";
import { busy, el, icon, time, toast } from "../ui.js";

/** Screen / camera tab: live view over the dashboard socket + full-res snapshots. */
export function liveTab(body, device, kind) {
  const id = device.id;
  const label = kind === "screen" ? "Screen" : "Camera";
  const img = el("img", { alt: `${label} of ${device.name}`, class: "hidden" });
  const placeholder = el("div", { class: "placeholder" }, el("div", { class: "stack" }, el("span", null, `Start the live view or take a snapshot.`)));
  const liveBadge = el("span", { class: "live hidden" }, "LIVE");
  const fpsBadge = el("span", { class: "fps hidden" });
  const viewer = el("div", { class: "viewer" }, img, placeholder, liveBadge, fpsBadge);

  const toggle = el("button", { type: "button", class: "primary" });
  const snap = el("button", { type: "button" }, icon("snapshot"), "Snapshot");
  const full = el("button", { type: "button", class: "icon", title: "Fullscreen", "aria-label": "Fullscreen" }, icon("expand"));
  const download = el("a", { class: "btn hidden", download: "" }, icon("download"), "Save");
  const caption = el("p", { class: "small muted" });

  body.append(
    el(
      "div",
      { class: "stack" },
      viewer,
      el("div", { class: "row wrap" }, toggle, snap, download, el("div", { class: "spacer" }), full),
      caption,
      el(
        "p",
        { class: "small muted" },
        kind === "camera"
          ? "Live view uses a reduced resolution. Snapshots are taken at full resolution and need the live view stopped (the camera serves one reader at a time)."
          : "Live view is downscaled to save bandwidth; snapshots are full resolution.",
      ),
    ),
  );

  let live = false;
  let url = null;
  let frames = [];
  let snapshotUrl = null;

  function show(blob) {
    const next = URL.createObjectURL(blob);
    img.onload = () => {
      if (url && url !== next) URL.revokeObjectURL(url);
      url = next;
    };
    img.src = next;
    img.classList.remove("hidden");
    placeholder.classList.add("hidden");
  }

  function setLive(on) {
    const d = store.devices.get(id);
    live = on;
    if (on) store.subscribe(id, kind);
    else store.unsubscribe(id, kind);
    liveBadge.classList.toggle("hidden", !on);
    fpsBadge.classList.toggle("hidden", !on);
    toggle.replaceChildren(icon(on ? "stop" : "play"), on ? "Stop live view" : "Start live view");
    toggle.disabled = !d?.online;
    snap.disabled = !d?.online || (kind === "camera" && on);
    if (on) {
      frames = [];
      caption.textContent = "Connecting…";
    }
  }

  toggle.addEventListener("click", () => setLive(!live));

  snap.addEventListener(
    "click",
    busy(snap, async () => {
      caption.textContent = kind === "camera" ? "Capturing (the camera needs a moment to adjust exposure)…" : "Capturing…";
      const res = await fetch(`/api/devices/${encodeURIComponent(id)}/snapshot/${kind}`, { credentials: "same-origin" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        caption.textContent = "";
        throw new ApiError(res.status, err.error ?? `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      if (live) setLive(false);
      show(blob);
      if (snapshotUrl) URL.revokeObjectURL(snapshotUrl);
      snapshotUrl = URL.createObjectURL(blob);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      download.href = snapshotUrl;
      download.download = `${device.name}-${kind}-${stamp}.jpg`;
      download.classList.remove("hidden");
      caption.textContent = `Snapshot taken at ${time(Date.now(), true)}`;
    }),
  );

  full.addEventListener("click", () => {
    if (viewer.requestFullscreen && !document.fullscreenElement) viewer.requestFullscreen().catch(() => viewer.classList.toggle("fullscreen"));
    else if (document.fullscreenElement) document.exitFullscreen();
    else viewer.classList.toggle("fullscreen");
  });
  viewer.addEventListener("click", () => viewer.classList.contains("fullscreen") && viewer.classList.remove("fullscreen"));

  const offs = [
    store.on("frame", (f) => {
      if (!live || f.deviceId !== id || f.stream !== kind) return;
      show(f.blob);
      const now = Date.now();
      frames.push(now);
      frames = frames.filter((t) => now - t < 3000);
      fpsBadge.textContent = `${(frames.length / 3).toFixed(1)} fps`;
      caption.textContent = `Live · ${time(now, true)}`;
    }),
    store.on("stream-error", (e) => {
      if (e.deviceId !== id || e.stream !== kind) return;
      toast(e.error, "error");
      live = true;
      setLive(false);
      caption.textContent = "";
    }),
    store.on("device", (d) => {
      if (d.id !== id) return;
      if (!d.online && live) {
        caption.textContent = "Device went offline. The live view resumes when it reconnects.";
      }
      toggle.disabled = !d.online && !live;
      snap.disabled = !d.online || (kind === "camera" && live);
    }),
  ];

  setLive(false);
  return () => {
    if (live) store.unsubscribe(id, kind);
    offs.forEach((o) => o());
    if (url) URL.revokeObjectURL(url);
    if (snapshotUrl) URL.revokeObjectURL(snapshotUrl);
  };
}
