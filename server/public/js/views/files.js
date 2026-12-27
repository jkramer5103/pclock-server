import { get, upload } from "../api.js";
import { bytes, confirmAction, el, icon, toast } from "../ui.js";

export function filesTab(body, device) {
  const id = encodeURIComponent(device.id);
  let path = sessionStorage.getItem(`pclock.path.${device.id}`) || "~";
  let listing = null;
  let showHidden = false;

  const crumbs = el("nav", { class: "crumbs", "aria-label": "Path" });
  const list = el("div", { class: "file-list", role: "list" });
  const status = el("p", { class: "small muted" });
  const hiddenToggle = el("input", { type: "checkbox" });
  const fileInput = el("input", { type: "file", multiple: true, class: "hidden" });
  const uploadBtn = el("button", { type: "button" }, icon("upload"), "Upload here");
  const refresh = el("button", { type: "button", class: "icon ghost", title: "Refresh", "aria-label": "Refresh" }, icon("refresh"));
  const progress = el("div", { class: "stack hidden" });

  body.append(
    el(
      "div",
      { class: "stack" },
      el("div", { class: "row wrap" }, crumbs, el("div", { class: "spacer" }), refresh),
      el("div", { class: "row wrap" }, uploadBtn, fileInput, el("div", { class: "spacer" }), el("label", { class: "check small" }, hiddenToggle, "Show hidden")),
      progress,
      el("div", { class: "card tight" }, list),
      status,
    ),
  );

  function renderCrumbs(abs) {
    const parts = abs.split("/").filter(Boolean);
    const items = [];
    const home = listing?.home;
    const nav = (p) => el("button", { type: "button", onclick: () => load(p) }, p === "/" ? "/" : p.split("/").pop());
    items.push(nav("/"));
    let acc = "";
    for (const part of parts) {
      acc += `/${part}`;
      items.push(el("span", { class: "sep" }, "›"), acc === home ? el("button", { type: "button", onclick: ((p) => () => load(p))(acc) }, "~") : nav(acc));
    }
    crumbs.replaceChildren(...items);
  }

  function renderList() {
    if (!listing) return;
    const entries = listing.entries.filter((e) => showHidden || !e.hidden);
    const rows = [];
    if (listing.parent) {
      rows.push(el("div", { class: "file-row dir", role: "listitem", tabindex: "0", onclick: () => load(listing.parent), onkeydown: (e) => e.key === "Enter" && load(listing.parent) }, icon("back"), el("span", null, ".."), el("span")));
    }
    for (const e of entries) {
      const full = listing.path === "/" ? `/${e.name}` : `${listing.path}/${e.name}`;
      const open = () => (e.dir ? load(full) : downloadFile(full));
      rows.push(
        el(
          "div",
          { class: `file-row${e.dir ? " dir" : ""}`, role: "listitem", tabindex: "0", title: full, onclick: open, onkeydown: (ev) => ev.key === "Enter" && open() },
          icon(e.dir ? "folder" : "file"),
          el("span", { class: "ellipsis" }, e.name + (e.link ? " ↗" : "")),
          el("span", { class: "meta" }, ...(e.dir ? [] : [bytes(e.size), el("br")]), new Date(e.mtime).toLocaleDateString()),
        ),
      );
    }
    if (!entries.length) rows.push(el("p", { class: "muted small" }, "This folder is empty."));
    list.replaceChildren(...rows);
    const hiddenCount = listing.entries.length - entries.length;
    status.textContent = `${entries.length} item${entries.length === 1 ? "" : "s"}${hiddenCount ? ` · ${hiddenCount} hidden` : ""}`;
  }

  async function load(p) {
    list.replaceChildren(el("p", { class: "muted small" }, "Loading…"));
    try {
      listing = await get(`/devices/${id}/files?path=${encodeURIComponent(p)}`);
      path = listing.path;
      sessionStorage.setItem(`pclock.path.${device.id}`, path);
      renderCrumbs(path);
      renderList();
    } catch (err) {
      list.replaceChildren(el("p", { class: "error-text" }, err.message));
      if (p !== "~" && !listing) load("~");
    }
  }

  function downloadFile(full) {
    // A plain navigation lets the browser stream large files to disk.
    const a = el("a", { href: `/api/devices/${id}/files/download?path=${encodeURIComponent(full)}`, download: "" });
    document.body.append(a);
    a.click();
    a.remove();
  }

  async function uploadFiles(files) {
    for (const file of files) {
      const target = path === "/" ? `/${file.name}` : `${path}/${file.name}`;
      if (listing?.entries.some((e) => e.name === file.name)) {
        if (!(await confirmAction("Replace file?", `${file.name} already exists in this folder.`, "Replace", true))) continue;
      }
      const bar = el("span");
      const row = el("div", { class: "stack" }, el("span", { class: "small ellipsis" }, `Uploading ${file.name} (${bytes(file.size)})`), el("div", { class: "progress" }, bar));
      progress.append(row);
      progress.classList.remove("hidden");
      try {
        await upload(`/devices/${id}/files/upload?path=${encodeURIComponent(target)}`, file, (f) => (bar.style.width = `${f * 100}%`));
        toast(`Uploaded ${file.name}`);
      } catch (err) {
        toast(`${file.name}: ${err.message}`, "error");
      } finally {
        row.remove();
        if (!progress.children.length) progress.classList.add("hidden");
      }
    }
    load(path);
  }

  uploadBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const files = [...fileInput.files];
    fileInput.value = "";
    if (files.length) uploadFiles(files);
  });
  hiddenToggle.addEventListener("change", () => {
    showHidden = hiddenToggle.checked;
    renderList();
  });
  refresh.addEventListener("click", () => load(path));

  // Drag and drop onto the list on desktop.
  body.addEventListener("dragover", (e) => e.preventDefault());
  body.addEventListener("drop", (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files.length) uploadFiles([...e.dataTransfer.files]);
  });

  if (device.online) load(path);
  else list.replaceChildren(el("p", { class: "muted small" }, "Device is offline."));
  return () => {};
}

