import { del, get, patch, store } from "../api.js";
import { lineChart, dataTable } from "../chart.js";
import { ago, busy, bytes, confirmAction, dateTime, dialog, duration, el, icon, pct, toast } from "../ui.js";
import { lockButton, statusBadges } from "./devices.js";
import { liveTab } from "./live.js";
import { filesTab } from "./files.js";

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "screen", label: "Screen", cap: "screen" },
  { id: "camera", label: "Camera", cap: "camera" },
  { id: "files", label: "Files", cap: "files" },
];

export function deviceView({ main }, id, tab) {
  const d = store.devices.get(id);
  if (!d) {
    // The device list may not have arrived yet on a direct page load.
    const wait = store.on("devices", () => {
      if (store.devices.has(id)) {
        wait();
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      }
    });
    main.append(el("p", { class: "muted" }, store.connected ? "Device not found." : "Loading…"));
    return wait;
  }

  const back = el("a", { href: "#/", class: "btn ghost icon", "aria-label": "All devices" }, icon("back"));
  const title = el("h1", { class: "ellipsis" }, d.name);
  const badges = el("div", { class: "row wrap" });
  const lockSlot = el("div");
  const header = el("div", { class: "stack" }, el("div", { class: "row" }, back, title, el("div", { class: "spacer" }), lockSlot), badges);
  const tabs = el("nav", { class: "tabs", "aria-label": "Device sections" });
  const body = el("div");
  main.append(header, tabs, body);

  const renderHeader = (dev) => {
    title.textContent = dev.name;
    badges.replaceChildren(...statusBadges(dev).filter(Boolean));
    lockSlot.replaceChildren(lockButton(dev));
    tabs.replaceChildren(
      ...TABS.filter((t) => !t.cap || dev.capabilities.includes(t.cap) || t.id === tab).map((t) =>
        el("a", { href: `#/device/${encodeURIComponent(id)}/${t.id}`, class: t.id === tab ? "active" : "", "aria-current": t.id === tab ? "page" : null }, t.label),
      ),
    );
  };
  renderHeader(d);

  let tabCleanup;
  if (tab === "screen" || tab === "camera") tabCleanup = liveTab(body, d, tab);
  else if (tab === "files") tabCleanup = filesTab(body, d);
  else tabCleanup = overviewTab(body, d);

  const offs = [
    store.on("device", (dev) => dev.id === id && renderHeader(dev)),
    store.on("device-removed", (rid) => {
      if (rid === id) {
        toast("Device was removed");
        location.hash = "#/";
      }
    }),
  ];
  return () => {
    offs.forEach((o) => o());
    tabCleanup?.();
  };
}

/* --------------------------------------------------------------- overview */

const RANGES = [
  { id: "1h", ms: 3_600_000 },
  { id: "24h", ms: 86_400_000 },
  { id: "7d", ms: 7 * 86_400_000 },
];

const METRICS = [
  { key: "cpu", label: "CPU usage", format: (v) => `${v.toFixed(1)}%`, fixedY: [0, 100], tick: (v) => `${v}%` },
  { key: "mem", label: "Memory used", format: (v) => `${v.toFixed(1)}%`, fixedY: [0, 100], tick: (v) => `${v}%` },
  { key: "temp", label: "CPU temperature", format: (v) => `${v.toFixed(1)} °C`, fixedY: null, tick: (v) => `${v}°` },
  { key: "battery", label: "Battery", format: (v) => `${Math.round(v)}%`, fixedY: [0, 100], tick: (v) => `${v}%` },
];

function tile(label, value, sub) {
  return el("div", { class: "card tile" }, el("span", { class: "label" }, label), el("span", { class: "value" }, value), sub ? el("span", { class: "sub" }, sub) : null);
}

function overviewTab(body, initial) {
  const id = initial.id;
  const tiles = el("div", { class: "tiles" });
  const info = el("dl", { class: "kv" });
  let range = "1h";
  const rangeButtons = RANGES.map((r) => {
    const b = el("button", { type: "button", "aria-pressed": String(r.id === range) }, r.id);
    b.addEventListener("click", () => {
      range = r.id;
      rangeButtons.forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      loadCharts();
    });
    return b;
  });
  const charts = el("div", { class: "grid two" });
  const table = el("div");

  const rename = el("button", { type: "button" }, icon("edit"), "Rename");
  const remove = el("button", { type: "button", class: "danger" }, icon("trash"), "Remove device");

  body.append(
    el(
      "div",
      { class: "stack" },
      tiles,
      el("div", { class: "row wrap" }, el("h2", null, "History"), el("div", { class: "spacer" }), el("div", { class: "segmented", role: "group", "aria-label": "Time range" }, rangeButtons)),
      charts,
      table,
      el("div", { class: "card stack" }, el("h2", null, "Device"), info, el("div", { class: "row wrap" }, rename, el("div", { class: "spacer" }), remove)),
    ),
  );

  function renderLive(d) {
    const t = d.telemetry ?? {};
    const memFrac = t.mem ? (t.mem.used / t.mem.total) * 100 : null;
    const temp = t.temps?.cpu ?? (t.temps ? Object.values(t.temps)[0] : null);
    const stale = !d.online ? `last seen ${ago(d.lastSeen)}` : null;
    tiles.replaceChildren(
      tile("CPU", pct(t.cpu), stale ?? (t.load ? `load ${t.load.map((l) => l.toFixed(2)).join(" · ")}` : null)),
      tile("Memory", pct(memFrac), t.mem ? `${bytes(t.mem.used)} of ${bytes(t.mem.total)}` : null),
      tile("CPU temperature", temp != null ? `${Math.round(temp)} °C` : "–", t.temps?.gpu != null ? `GPU ${Math.round(t.temps.gpu)} °C` : null),
      t.battery
        ? tile("Battery", pct(t.battery.percent), t.battery.charging ? "Charging" : "On battery")
        : tile("Disk", t.disk ? pct((t.disk.used / t.disk.total) * 100) : "–", t.disk ? `${bytes(t.disk.used)} of ${bytes(t.disk.total)}` : null),
    );
    info.replaceChildren(
      ...[
        ["Hostname", d.hostname ?? "–"],
        ["System", d.os ?? "–"],
        ["Client", d.version ?? "–"],
        ["Focused window", d.online ? t.activeWindow || "–" : "–"],
        ["Uptime", d.online ? duration(t.uptime) : "–"],
        ["Connected", d.online ? `since ${dateTime(d.connectedAt)}` : `offline · last seen ${ago(d.lastSeen)}`],
        ["Address", d.lastIp ?? "–"],
        ["Capabilities", d.capabilities.join(", ") || "–"],
        ["Enrolled", dateTime(d.createdAt)],
      ].flatMap(([k, v]) => [el("dt", null, k), el("dd", null, v)]),
    );
  }

  async function loadCharts() {
    const r = RANGES.find((x) => x.id === range);
    let data;
    try {
      data = await get(`/devices/${encodeURIComponent(id)}/metrics?range=${range}`);
    } catch (err) {
      charts.replaceChildren(el("p", { class: "error-text" }, err.message));
      return;
    }
    const now = Date.now();
    const bucket = Math.max(r.ms / 120, 30_000);
    const shown = METRICS.filter((m) => m.key !== "battery" || data.some((p) => p.battery != null));
    charts.replaceChildren(
      ...shown.map((m) => {
        const pts = data.map((p) => ({ ts: p.ts, v: p[m.key] }));
        const last = [...pts].reverse().find((p) => p.v != null);
        return el(
          "div",
          { class: "card chart-card" },
          el("div", { class: "chart-head" }, el("h3", null, m.label), el("span", { class: "now" }, last ? m.format(last.v) : "–")),
          lineChart({ label: m.label, points: pts, domain: [now - r.ms, now], fixedY: m.fixedY, format: m.format, tickFormat: m.tick, gapMs: bucket * 2.5 }),
        );
      }),
    );
    const f1 = (v) => (v == null ? "–" : v.toFixed(1));
    table.replaceChildren(
      dataTable(data, [
        { label: "Time", value: (p) => new Date(p.ts).toLocaleString() },
        ...shown.map((m) => ({ label: m.label, value: (p) => f1(p[m.key]) })),
      ]),
    );
  }

  rename.addEventListener(
    "click",
    busy(rename, async () => {
      const d = store.devices.get(id);
      const input = el("input", { type: "text", value: d.name, maxlength: "100", "aria-label": "Name" });
      const v = await dialog({ title: "Rename device", body: input, actions: [{ label: "Cancel", value: null, class: "ghost" }, { label: "Save", value: "save", class: "primary" }] });
      if (v === "save" && input.value.trim()) await patch(`/devices/${encodeURIComponent(id)}`, { name: input.value.trim() });
    }),
  );
  remove.addEventListener(
    "click",
    busy(remove, async () => {
      const d = store.devices.get(id);
      if (!(await confirmAction("Remove device?", `${d.name} will be disconnected and its key revoked. Its client stops and must be enrolled again to reconnect.`, "Remove", true))) return;
      await del(`/devices/${encodeURIComponent(id)}`);
      location.hash = "#/";
    }),
  );

  renderLive(initial);
  loadCharts();
  const off = store.on("device", (d) => d.id === id && renderLive(d));
  const refresh = setInterval(loadCharts, 60_000);
  return () => {
    off();
    clearInterval(refresh);
  };
}
