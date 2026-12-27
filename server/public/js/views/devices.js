import { post, store } from "../api.js";
import { ago, busy, el, icon, pct, toast } from "../ui.js";

export function meter(label, value, fraction, hot = false) {
  const fill = el("span");
  if (fraction !== null && fraction !== undefined) fill.style.width = `${Math.min(Math.max(fraction, 0), 1) * 100}%`;
  return el(
    "div",
    { class: "meter" },
    el("span", { class: "label" }, label),
    el("span", { class: "value" }, value),
    el("div", { class: `bar${hot ? " hot" : ""}` }, fill),
  );
}

export function deviceMeters(t) {
  const memFrac = t?.mem ? t.mem.used / t.mem.total : null;
  const temp = t?.temps?.cpu ?? (t?.temps ? Object.values(t.temps)[0] : null);
  return el(
    "div",
    { class: "meters" },
    meter("CPU", pct(t?.cpu), t?.cpu != null ? t.cpu / 100 : null, t?.cpu > 90),
    meter("Memory", pct(memFrac != null ? memFrac * 100 : null), memFrac, memFrac > 0.9),
    meter("Temp", temp != null ? `${Math.round(temp)}°` : "–", temp != null ? temp / 100 : null, temp >= 90),
    t?.battery
      ? meter(t.battery.charging ? "Battery ⚡" : "Battery", pct(t.battery.percent), t.battery.percent / 100, !t.battery.charging && t.battery.percent < 15)
      : meter("Disk", t?.disk ? pct((t.disk.used / t.disk.total) * 100) : "–", t?.disk ? t.disk.used / t.disk.total : null, t?.disk && t.disk.used / t.disk.total > 0.92),
  );
}

export function statusBadges(d) {
  const t = d.telemetry;
  return [
    d.online ? el("span", { class: "badge good" }, el("span", { class: "status-dot on" }), "Online") : el("span", { class: "badge" }, el("span", { class: "status-dot" }), `Offline · ${ago(d.lastSeen)}`),
    d.online && t?.locked === true ? el("span", { class: "badge" }, icon("lock"), "Locked") : null,
    d.online && t?.locked === false ? el("span", { class: "badge warn" }, icon("unlock"), "Unlocked") : null,
    d.streams?.includes("camera") ? el("span", { class: "badge bad" }, icon("camera"), "Camera live") : null,
    d.streams?.includes("screen") ? el("span", { class: "badge bad" }, icon("monitor"), "Screen live") : null,
  ];
}

export function lockButton(d, cls = "") {
  const b = el("button", { class: `primary ${cls}`, type: "button", disabled: !d.online || !d.capabilities.includes("lock") }, icon("lock"), "Lock");
  b.addEventListener(
    "click",
    busy(b, async (e) => {
      e?.stopPropagation();
      await post(`/devices/${encodeURIComponent(d.id)}/lock`);
      toast(`${d.name} locked`);
    }),
  );
  return b;
}

function deviceCard(d) {
  const t = d.telemetry;
  const card = el(
    "article",
    { class: `card device-card${d.online ? "" : " offline"}`, tabindex: "0", "aria-label": d.name },
    el(
      "div",
      { class: "row" },
      el("div", { class: "stack", style: null }, el("h2", { class: "ellipsis" }, d.name), el("span", { class: "muted small ellipsis" }, d.hostname ?? "")),
      el("div", { class: "spacer" }),
      lockButton(d),
    ),
    el("div", { class: "row wrap" }, statusBadges(d)),
    d.online && t ? deviceMeters(t) : null,
    d.online && t?.activeWindow ? el("div", { class: "small ink-2 ellipsis", title: t.activeWindow }, t.activeWindow) : null,
  );
  // Clicks on the lock button stop propagation; anything else opens the device.
  const open = () => (location.hash = `#/device/${encodeURIComponent(d.id)}`);
  card.addEventListener("click", (e) => !e.target.closest("button") && open());
  card.addEventListener("keydown", (e) => e.key === "Enter" && e.target === card && open());
  return card;
}

function pairingCard(p) {
  const name = el("input", { type: "text", value: p.hostname ?? "", placeholder: "Device name", "aria-label": "Device name" });
  const approve = el("button", { class: "primary", type: "button" }, icon("check"), "Approve");
  const reject = el("button", { class: "ghost danger", type: "button" }, "Reject");
  approve.addEventListener(
    "click",
    busy(approve, async () => {
      await post(`/pairing/${p.id}/approve`, { name: name.value.trim() || undefined });
      toast("Device approved");
    }),
  );
  reject.addEventListener("click", busy(reject, () => post(`/pairing/${p.id}/reject`)));
  return el(
    "div",
    { class: "card pairing stack" },
    el("div", { class: "row wrap" }, el("h3", null, "New device wants to pair"), el("div", { class: "spacer" }), el("span", { class: "muted small" }, `from ${p.ip ?? "?"} · ${ago(p.created_at)}`)),
    el("div", { class: "row wrap" }, el("span", { class: "muted" }, "Code"), el("span", { class: "pair-code" }, p.code)),
    el("p", { class: "small ink-2" }, "Only approve if this code matches the one shown in your terminal."),
    name,
    el("div", { class: "row" }, reject, el("div", { class: "spacer" }), approve),
  );
}

function emptyState() {
  return el(
    "div",
    { class: "card empty-state stack" },
    el("h2", null, "No devices yet"),
    el("p", null, "Install the client on your PC, then enroll it:"),
    el("pre", null, el("code", null, `pclock enroll ${location.origin}\nsystemctl --user enable --now pclock`)),
    el("p", { class: "small muted" }, "The pairing request will appear here for approval."),
  );
}

export function devicesView({ main }) {
  const pairingBox = el("div", { class: "stack" });
  const grid = el("div", { class: "grid two three" });
  const header = el("div", { class: "row" }, el("h1", null, "Devices"), el("div", { class: "spacer" }));
  main.append(el("div", { class: "stack" }, header, pairingBox, grid));

  const lockAll = el("button", { type: "button" }, icon("lock"), "Lock all");
  lockAll.addEventListener(
    "click",
    busy(lockAll, async () => {
      const r = await post("/lock");
      const failed = r.results.filter((x) => !x.ok);
      toast(failed.length ? `Locked ${r.results.length - failed.length}, failed: ${failed.map((f) => f.name).join(", ")}` : `Locked ${r.results.length} device(s)`, failed.length ? "error" : "ok");
    }),
  );
  header.append(lockAll);

  const renderPairing = () => pairingBox.replaceChildren(...store.pending.map(pairingCard));
  const render = () => {
    const devices = [...store.devices.values()].sort((a, b) => b.online - a.online || a.name.localeCompare(b.name));
    lockAll.classList.toggle("hidden", devices.filter((d) => d.online).length < 2);
    // Keep focus/typing intact: only rebuild cards, never the pairing inputs.
    grid.replaceChildren(...(devices.length ? devices.map(deviceCard) : store.connected ? [emptyState()] : []));
  };
  renderPairing();
  render();
  const offs = [store.on("devices", render), store.on("pairing", renderPairing), store.on("connection", render)];
  // Refresh relative times ("2 min ago").
  const tick = setInterval(render, 30_000);
  return () => {
    offs.forEach((off) => off());
    clearInterval(tick);
  };
}
