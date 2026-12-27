import { get, store } from "../api.js";
import { busy, dateTime, el, icon } from "../ui.js";

const LABELS = {
  "auth.login": ["Signed in", "key"],
  "auth.login.failed": ["Failed sign-in", "alert", "bad"],
  "auth.logout": ["Signed out", "logout"],
  "auth.password.change": ["Password changed", "key", "sensitive"],
  "auth.totp.enable": ["Two-factor enabled", "shield"],
  "auth.totp.disable": ["Two-factor disabled", "shield", "bad"],
  "auth.session.revoke": ["Session revoked", "logout"],
  "device.lock": ["Locked", "lock"],
  "device.connect": ["Connected", "plug"],
  "device.disconnect": ["Disconnected", "power"],
  "device.enrolled": ["Enrolled", "check"],
  "device.rename": ["Renamed", "edit"],
  "device.delete": ["Removed", "trash", "bad"],
  "pairing.approve": ["Pairing approved", "check", "sensitive"],
  "pairing.reject": ["Pairing rejected", "x"],
  "screen.snapshot": ["Screenshot taken", "monitor", "sensitive"],
  "screen.stream.start": ["Screen live view started", "monitor", "sensitive"],
  "screen.stream.stop": ["Screen live view stopped", "monitor"],
  "camera.snapshot": ["Camera photo taken", "camera", "sensitive"],
  "camera.stream.start": ["Camera live view started", "camera", "sensitive"],
  "camera.stream.stop": ["Camera live view stopped", "camera"],
  "files.list": ["Browsed files", "folder"],
  "files.download": ["Downloaded a file", "download", "sensitive"],
  "files.upload": ["Uploaded a file", "upload", "sensitive"],
  "token.create": ["API token created", "key", "sensitive"],
  "token.delete": ["API token deleted", "key"],
};

const FILTERS = [
  { id: "", label: "All" },
  { id: "sensitive", label: "Camera, screen & files" },
  { id: "auth", label: "Sign-ins" },
  { id: "device", label: "Devices" },
];

function describeDetail(e) {
  if (!e.detail) return null;
  try {
    const d = JSON.parse(e.detail);
    if (d.path === "~") return "home folder";
    if (d.path) return d.bytes ? `${d.path} · ${(d.bytes / 1048576).toFixed(1)} MB` : d.path;
    if (d.name && d.scopes) return `${d.name} · ${d.scopes.join(", ")}`;
    if (d.name) return d.name;
    if (d.code) return `close code ${d.code}`;
    return null;
  } catch {
    return e.detail;
  }
}

function matches(e, filter) {
  if (!filter) return true;
  if (filter === "sensitive") return /^(screen|camera|files)\./.test(e.action) && !e.action.endsWith(".stop") && e.action !== "files.list";
  if (filter === "device") return e.action.startsWith("device.") || e.action.startsWith("pairing.");
  return e.action.startsWith(`${filter}.`);
}

export function auditRow(e, fresh = false) {
  const [label, ic, tone] = LABELS[e.action] ?? [e.action, "activity"];
  const detail = describeDetail(e);
  return el(
    "div",
    { class: `log-row${fresh ? " fresh" : ""}` },
    el("div", { class: `log-icon ${tone ?? ""}` }, icon(ic)),
    el(
      "div",
      { class: "stack", style: null },
      el("div", { class: "row wrap" }, el("span", { class: "what" }, label), e.device_name ? el("span", { class: "badge" }, e.device_name) : null),
      el("span", { class: "who" }, `${e.actor}${e.ip ? ` · ${e.ip}` : ""} · ${dateTime(e.ts)}`),
      detail ? el("span", { class: "detail mono" }, detail) : null,
    ),
  );
}

export function activityView({ main }) {
  let filter = "";
  let oldest = null;
  let entries = [];
  const seen = new Set();
  const log = el("div", { class: "log" });
  const more = el("button", { type: "button" }, "Load older");
  const buttons = FILTERS.map((f) => {
    const b = el("button", { type: "button", "aria-pressed": String(f.id === filter) }, f.label);
    b.addEventListener("click", () => {
      filter = f.id;
      buttons.forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      render();
    });
    return b;
  });

  main.append(
    el(
      "div",
      { class: "stack" },
      el("h1", null, "Activity"),
      el("p", { class: "muted small" }, "Every remote action is recorded here: who, when and from where."),
      el("div", { class: "segmented", role: "group", "aria-label": "Filter" }, buttons),
      el("div", { class: "card" }, log),
      el("div", { class: "row" }, el("div", { class: "spacer" }), more, el("div", { class: "spacer" })),
    ),
  );

  function render() {
    const shown = entries.filter((e) => matches(e, filter));
    log.replaceChildren(...(shown.length ? shown.map((e) => auditRow(e)) : [el("p", { class: "muted" }, "Nothing here yet.")]));
  }

  async function loadMore() {
    const page = await get(`/audit?limit=100${oldest ? `&before=${oldest}` : ""}`);
    for (const e of page) if (!seen.has(e.id)) (seen.add(e.id), entries.push(e));
    if (page.length) oldest = page.at(-1).id;
    more.classList.toggle("hidden", page.length < 100);
    render();
  }
  more.addEventListener("click", busy(more, loadMore));

  const off = store.on("audit", (e) => {
    if (seen.has(e.id)) return;
    seen.add(e.id);
    entries.unshift(e);
    if (!matches(e, filter)) return;
    log.querySelector("p.muted")?.remove();
    log.prepend(auditRow(e, true));
  });

  loadMore().catch((err) => log.replaceChildren(el("p", { class: "error-text" }, err.message)));
  return off;
}
