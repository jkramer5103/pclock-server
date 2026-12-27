import { get, post, setUnauthorizedHandler, store } from "./api.js";
import { clear, el, icon, toast } from "./ui.js";
import { devicesView } from "./views/devices.js";
import { deviceView } from "./views/device.js";
import { activityView } from "./views/activity.js";
import { settingsView } from "./views/settings.js";

const root = document.getElementById("app");
let me = null;
let cleanup = null;

/* ------------------------------------------------------------------ login */

function loginView() {
  store.disconnect();
  me = null;
  const err = el("p", { class: "error-text hidden", role: "alert" });
  const password = el("input", { type: "password", name: "password", autocomplete: "current-password", required: true, autofocus: true });
  const totp = el("input", { type: "text", name: "totp", inputmode: "numeric", autocomplete: "one-time-code", pattern: "[0-9]{6}", maxlength: "6" });
  const totpField = el("label", { class: "field hidden" }, "Authenticator code", totp);
  const submit = el("button", { class: "primary big", type: "submit" }, "Sign in");

  const form = el(
    "form",
    { class: "card login stack" },
    el("div", { class: "brand" }, el("span", { class: "brand-dot" }), "pclock"),
    el("p", { class: "muted small" }, "Remote control for your own PCs."),
    el("label", { class: "field" }, "Admin password", password),
    totpField,
    err,
    submit,
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    submit.disabled = true;
    err.classList.add("hidden");
    try {
      await post("/login", { password: password.value, totp: totp.value || undefined });
      start();
    } catch (ex) {
      if (ex.body?.error === "totp_required") {
        totpField.classList.remove("hidden");
        totp.focus();
      } else {
        err.textContent = ex.message;
        err.classList.remove("hidden");
        if (!totpField.classList.contains("hidden")) totp.value = "";
      }
    } finally {
      submit.disabled = false;
    }
  });
  clear(root).append(el("div", { class: "login-wrap" }, form));
}

setUnauthorizedHandler(() => {
  if (me) toast("Your session ended. Please sign in again.", "error");
  loginView();
});

/* ------------------------------------------------------------------ shell */

const NAV = [
  { href: "#/", label: "Devices", icon: "devices", match: (r) => r[0] === "" || r[0] === "device" },
  { href: "#/activity", label: "Activity", icon: "activity", match: (r) => r[0] === "activity" },
  { href: "#/settings", label: "Settings", icon: "settings", match: (r) => r[0] === "settings" },
];

let main, topnav, tabbar, banner;

function shell() {
  main = el("main");
  topnav = el("nav", { class: "topnav", "aria-label": "Main" });
  tabbar = el("nav", { class: "tabbar", "aria-label": "Main" });
  banner = el("div", { class: "conn-banner hidden", role: "status" }, "Reconnecting to server…");
  const logout = el("button", { class: "ghost icon", title: "Sign out", "aria-label": "Sign out" }, icon("logout"));
  logout.addEventListener("click", async () => {
    await post("/logout").catch(() => {});
    loginView();
  });
  clear(root).append(
    el(
      "div",
      { class: "app" },
      el("header", { class: "topbar" }, el("a", { href: "#/", class: "brand", style: null }, el("span", { class: "brand-dot" }), "pclock"), topnav, el("div", { class: "spacer" }), logout),
      banner,
      main,
      tabbar,
    ),
  );
  store.on("connection", (up) => banner.classList.toggle("hidden", up));
}

function renderNav(route) {
  const items = (cls) =>
    NAV.map((n) => el("a", { href: n.href, class: n.match(route) ? "active" : "", "aria-current": n.match(route) ? "page" : null }, cls === "tab" ? icon(n.icon) : null, n.label));
  topnav.replaceChildren(...items("top"));
  tabbar.replaceChildren(...items("tab"));
}

function route() {
  if (!me) return;
  const parts = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  cleanup?.();
  cleanup = null;
  clear(main);
  renderNav(parts);
  window.scrollTo(0, 0);
  const ctx = { main, me };
  switch (parts[0]) {
    case "device":
      cleanup = deviceView(ctx, parts[1], parts[2] || "overview");
      break;
    case "activity":
      cleanup = activityView(ctx);
      break;
    case "settings":
      cleanup = settingsView(ctx);
      break;
    default:
      cleanup = devicesView(ctx);
  }
}

window.addEventListener("hashchange", route);

async function start() {
  try {
    me = await get("/me");
  } catch {
    return loginView();
  }
  shell();
  store.start();
  route();
}

start();
