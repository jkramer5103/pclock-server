import { del, get, post, store } from "../api.js";
import { ago, busy, confirmAction, dateTime, dialog, el, icon, toast } from "../ui.js";

const SCOPE_INFO = {
  read: "See devices and telemetry",
  lock: "Lock devices",
  screen: "Screenshots and screen live view",
  camera: "Camera photos and live view",
  "files:read": "Browse and download files",
  "files:write": "Upload files",
};

export function settingsView({ main, me }) {
  const security = el("div", { class: "card stack" });
  const sessions = el("div", { class: "card stack" });
  const tokens = el("div", { class: "card stack" });
  main.append(el("div", { class: "stack" }, el("h1", null, "Settings"), security, tokens, sessions));

  renderSecurity(security, me);
  renderTokens(tokens);
  renderSessions(sessions);
  return () => {};
}

/* -------------------------------------------------------------- security */

function renderSecurity(box, me) {
  const current = el("input", { type: "password", autocomplete: "current-password", required: true });
  const next = el("input", { type: "password", autocomplete: "new-password", minlength: "12", required: true });
  const save = el("button", { class: "primary", type: "submit" }, "Change password");
  const form = el(
    "form",
    { class: "stack" },
    el("h2", null, "Password"),
    el("label", { class: "field" }, "Current password", current),
    el("label", { class: "field" }, "New password (at least 12 characters)", next),
    el("p", { class: "small muted" }, "Changing it signs out every other session."),
    el("div", { class: "row" }, save),
  );
  form.addEventListener(
    "submit",
    busy(save, async (e) => {
      e.preventDefault();
      await post("/settings/password", { current: current.value, next: next.value });
      current.value = next.value = "";
      toast("Password changed");
    }),
  );
  // busy() reads e from the first arg; prevent the native submit synchronously too.
  form.addEventListener("submit", (e) => e.preventDefault());

  const totpBox = el("div", { class: "stack section-divider" });
  box.replaceChildren(form, totpBox);
  renderTotp(totpBox, me.totpEnabled);
}

function renderTotp(box, enabled) {
  const head = el(
    "div",
    { class: "row" },
    el("h2", null, "Two-factor sign-in"),
    el("div", { class: "spacer" }),
    enabled ? el("span", { class: "badge good" }, icon("shield"), "On") : el("span", { class: "badge warn" }, "Off"),
  );
  if (enabled) {
    const off = el("button", { type: "button", class: "danger" }, "Turn off");
    off.addEventListener(
      "click",
      busy(off, async () => {
        const pw = el("input", { type: "password", autocomplete: "current-password", "aria-label": "Password" });
        const v = await dialog({ title: "Turn off two-factor?", body: el("label", { class: "field" }, "Confirm with your password", pw), actions: [{ label: "Cancel", value: null, class: "ghost" }, { label: "Turn off", value: "ok", class: "danger solid" }] });
        if (v !== "ok") return;
        await post("/settings/totp/disable", { password: pw.value });
        toast("Two-factor turned off");
        renderTotp(box, false);
      }),
    );
    box.replaceChildren(head, el("p", { class: "small ink-2" }, "Sign-ins need your password and a code from your authenticator app."), el("div", { class: "row" }, off));
    return;
  }
  const setup = el("button", { type: "button", class: "primary" }, icon("shield"), "Set up");
  setup.addEventListener(
    "click",
    busy(setup, async () => {
      const s = await post("/settings/totp/setup");
      const code = el("input", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", maxlength: "6", placeholder: "123456", "aria-label": "Code" });
      const confirm = el("button", { type: "button", class: "primary" }, "Confirm");
      confirm.addEventListener(
        "click",
        busy(confirm, async () => {
          await post("/settings/totp/confirm", { code: code.value });
          toast("Two-factor is on");
          renderTotp(box, true);
        }),
      );
      box.replaceChildren(
        head,
        el("p", { class: "small ink-2" }, "Scan this with your authenticator app, then enter the 6-digit code it shows."),
        el("img", { class: "qr", src: s.qr, alt: "Two-factor QR code" }),
        el("details", null, el("summary", null, "Can't scan? Enter the key manually"), el("p", { class: "secret" }, s.secret)),
        el("div", { class: "row" }, code, confirm),
      );
      code.focus();
    }),
  );
  box.replaceChildren(head, el("p", { class: "small ink-2" }, "Strongly recommended: anyone with your password could otherwise watch your camera and screen."), el("div", { class: "row" }, setup));
}

/* ---------------------------------------------------------------- tokens */

async function renderTokens(box) {
  const { tokens, scopes } = await get("/tokens");
  const create = el("button", { type: "button", class: "primary" }, icon("key"), "New token");
  create.addEventListener("click", busy(create, () => createToken(box, scopes)));
  box.replaceChildren(
    el("div", { class: "row" }, el("h2", null, "API tokens"), el("div", { class: "spacer" }), create),
    el("p", { class: "small ink-2" }, "For scripts and phone shortcuts, e.g. ", el("code", null, `curl -X POST -H "Authorization: Bearer pct_…" ${location.origin}/api/lock`)),
    ...(tokens.length
      ? tokens.map((t) => {
          const rm = el("button", { type: "button", class: "ghost icon danger", title: "Delete", "aria-label": `Delete ${t.name}` }, icon("trash"));
          rm.addEventListener(
            "click",
            busy(rm, async () => {
              if (!(await confirmAction("Delete token?", `Anything using “${t.name}” stops working immediately.`, "Delete", true))) return;
              await del(`/tokens/${t.id}`);
              renderTokens(box);
            }),
          );
          const devs = t.deviceIds ? t.deviceIds.map((id) => store.devices.get(id)?.name ?? "removed device").join(", ") : "all devices";
          return el(
            "div",
            { class: "list-row" },
            el("div", { class: "stack", style: null }, el("strong", null, t.name), el("span", { class: "small muted" }, `${t.prefix}… · ${t.scopes.join(", ")} · ${devs}`), el("span", { class: "small muted" }, `Created ${dateTime(t.createdAt)} · last used ${ago(t.lastUsed)}`)),
            el("div", { class: "spacer" }),
            rm,
          );
        })
      : [el("p", { class: "muted small" }, "No tokens yet.")]),
  );
}

async function createToken(box, scopes) {
  const name = el("input", { type: "text", placeholder: "e.g. iPhone shortcut", maxlength: "100", "aria-label": "Name" });
  const scopeBoxes = scopes.map((s) => {
    const cb = el("input", { type: "checkbox", value: s });
    if (s === "lock") cb.checked = true;
    return { s, cb, row: el("label", { class: "check small" }, cb, el("span", null, el("strong", null, s), ` — ${SCOPE_INFO[s] ?? ""}`)) };
  });
  const devSelect = [...store.devices.values()].map((d) => {
    const cb = el("input", { type: "checkbox", value: d.id });
    return { d, cb, row: el("label", { class: "check small" }, cb, d.name) };
  });
  const v = await dialog({
    title: "New API token",
    body: el(
      "div",
      { class: "stack" },
      el("label", { class: "field" }, "Name", name),
      el("div", { class: "stack" }, el("span", { class: "small ink-2" }, "Permissions"), scopeBoxes.map((x) => x.row)),
      devSelect.length ? el("div", { class: "stack" }, el("span", { class: "small ink-2" }, "Limit to devices (none ticked = all)"), devSelect.map((x) => x.row)) : null,
    ),
    actions: [{ label: "Cancel", value: null, class: "ghost" }, { label: "Create", value: "ok", class: "primary" }],
  });
  if (v !== "ok") return;
  const chosen = scopeBoxes.filter((x) => x.cb.checked).map((x) => x.s);
  const devs = devSelect.filter((x) => x.cb.checked).map((x) => x.d.id);
  const res = await post("/tokens", { name: name.value.trim(), scopes: chosen, deviceIds: devs.length ? devs : undefined });
  await dialog({
    title: "Token created",
    body: el("div", { class: "stack" }, el("p", { class: "small ink-2" }, "Copy it now. It won't be shown again."), el("p", { class: "secret" }, res.token)),
    actions: [{ label: "Done", value: true, class: "primary" }],
  });
  renderTokens(box);
}

/* -------------------------------------------------------------- sessions */

async function renderSessions(box) {
  const list = await get("/sessions");
  box.replaceChildren(
    el("h2", null, "Signed-in sessions"),
    ...list.map((s) => {
      const revoke = el("button", { type: "button", class: s.current ? "ghost" : "ghost danger" }, s.current ? "Sign out" : "Revoke");
      revoke.addEventListener(
        "click",
        busy(revoke, async () => {
          await del(`/sessions/${encodeURIComponent(s.id)}`);
          if (s.current) location.reload();
          else renderSessions(box);
        }),
      );
      return el(
        "div",
        { class: "list-row" },
        el("div", { class: "stack", style: null }, el("span", { class: "small" }, browserName(s.userAgent), s.current ? el("span", { class: "badge good" }, "This device") : null), el("span", { class: "small muted" }, `${s.ip ?? "?"} · active ${ago(s.lastSeen)} · since ${dateTime(s.createdAt)}`)),
        el("div", { class: "spacer" }),
        revoke,
      );
    }),
  );
}

function browserName(ua) {
  if (!ua) return "Unknown browser ";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  const br = /Firefox\//.test(ua) ? "Firefox" : /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : /curl/.test(ua) ? "curl" : "Browser";
  return `${br}${os ? ` on ${os}` : ""} `;
}
