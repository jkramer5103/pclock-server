// Single-series time chart (SVG). One measure per chart — metrics with
// different units are drawn as small multiples, never on a shared axis.
import { el } from "./ui.js";

const NS = "http://www.w3.org/2000/svg";
const H = 140;
const PAD = { top: 8, right: 8, bottom: 20, left: 34 };

function svgEl(tag, attrs) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs ?? {})) n.setAttribute(k, String(v));
  return n;
}

function niceTicks(min, max, count = 3) {
  const span = max - min || 1;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) ?? 10 * mag;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(+v.toFixed(6));
  return ticks;
}

function fmtTime(ts, rangeMs) {
  const d = new Date(ts);
  if (rangeMs > 2 * 86_400_000) return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
  return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/**
 * @param {object} o
 * @param {{ts:number, v:number|null}[]} o.points
 * @param {[number, number]} o.domain   time range shown
 * @param {[number, number] | null} o.fixedY  e.g. [0, 100] for percentages
 * @param {(v:number)=>string} o.format
 * @param {number} o.gapMs  break the line when samples are further apart
 */
export function lineChart(o) {
  const root = el("div", { class: "chart", tabindex: "0", role: "img" });
  const tip = el("div", { class: "tooltip hidden" });
  root.append(tip);
  const pts = o.points.filter((p) => p.v !== null && p.v !== undefined);
  root.setAttribute("aria-label", pts.length ? `${o.label}: ${pts.length} samples, latest ${o.format(pts.at(-1).v)}` : `${o.label}: no data`);

  let svg;
  let active = -1;
  let geom;

  function draw() {
    const W = Math.max(root.clientWidth, 200);
    svg?.remove();
    svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none" });
    root.prepend(svg);
    const [t0, t1] = o.domain;
    const plotW = W - PAD.left - PAD.right;
    const plotH = H - PAD.top - PAD.bottom;

    let [y0, y1] = o.fixedY ?? [Math.min(...pts.map((p) => p.v)), Math.max(...pts.map((p) => p.v))];
    if (!o.fixedY) {
      const padY = (y1 - y0) * 0.15 || 2;
      y0 -= padY;
      y1 += padY;
    }
    const ticks = niceTicks(y0, y1);
    if (!o.fixedY && ticks.length) {
      y0 = ticks[0];
      y1 = ticks.at(-1);
    }
    const x = (t) => PAD.left + ((t - t0) / (t1 - t0)) * plotW;
    const y = (v) => PAD.top + plotH - ((v - y0) / (y1 - y0 || 1)) * plotH;
    geom = { x, y, W };

    for (const t of ticks) {
      if (t < y0 - 1e-9 || t > y1 + 1e-9) continue;
      const gy = y(t);
      svg.append(svgEl("line", { class: t === y0 ? "baseline" : "gridline", x1: PAD.left, x2: W - PAD.right, y1: gy, y2: gy }));
      const lbl = svgEl("text", { class: "axis-label", x: PAD.left - 6, y: gy + 4, "text-anchor": "end" });
      lbl.textContent = o.tickFormat ? o.tickFormat(t) : String(t);
      svg.append(lbl);
    }
    for (const [t, anchor] of [[t0, "start"], [(t0 + t1) / 2, "middle"], [t1, "end"]]) {
      const lbl = svgEl("text", { class: "axis-label", x: x(t), y: H - 4, "text-anchor": anchor });
      lbl.textContent = fmtTime(t, t1 - t0);
      svg.append(lbl);
    }

    if (!pts.length) {
      const empty = svgEl("text", { class: "empty", x: PAD.left + plotW / 2, y: PAD.top + plotH / 2, "text-anchor": "middle" });
      empty.textContent = "No data in this range";
      svg.append(empty);
      return;
    }

    // Split into runs at gaps (device offline) so the line never invents data.
    const runs = [[]];
    pts.forEach((p, i) => {
      if (i && p.ts - pts[i - 1].ts > o.gapMs) runs.push([]);
      runs.at(-1).push(p);
    });
    for (const run of runs) {
      const line = run.map((p, i) => `${i ? "L" : "M"}${x(p.ts).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
      if (run.length > 1) {
        const base = y(y0);
        svg.append(svgEl("path", { class: "area", d: `${line}L${x(run.at(-1).ts).toFixed(1)},${base}L${x(run[0].ts).toFixed(1)},${base}Z` }));
      }
      svg.append(svgEl("path", { class: "line", d: run.length > 1 ? line : `${line}l0.01,0` }));
    }
    if (active >= 0) showAt(active);
  }

  function showAt(i) {
    active = i;
    svg.querySelectorAll(".crosshair,.dot").forEach((n) => n.remove());
    const p = pts[i];
    const cx = geom.x(p.ts);
    svg.append(svgEl("line", { class: "crosshair", x1: cx, x2: cx, y1: PAD.top, y2: H - PAD.bottom }));
    svg.append(svgEl("circle", { class: "dot", cx, cy: geom.y(p.v), r: 4 }));
    tip.replaceChildren(
      el("span", { class: "key" }),
      el("strong", null, o.format(p.v)),
      el("span", { class: "muted" }, ` · ${new Date(p.ts).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`),
    );
    tip.classList.remove("hidden");
    const left = Math.min(Math.max(cx - tip.offsetWidth / 2, 0), geom.W - tip.offsetWidth);
    tip.style.left = `${left}px`;
    tip.style.top = `${Math.max(geom.y(p.v) - 44, -8)}px`;
  }

  function hide() {
    active = -1;
    tip.classList.add("hidden");
    svg?.querySelectorAll(".crosshair,.dot").forEach((n) => n.remove());
  }

  function nearest(clientX) {
    const r = root.getBoundingClientRect();
    const t = o.domain[0] + ((clientX - r.left - PAD.left) / (r.width - PAD.left - PAD.right)) * (o.domain[1] - o.domain[0]);
    let best = 0;
    for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i].ts - t) < Math.abs(pts[best].ts - t)) best = i;
    return best;
  }

  root.addEventListener("pointermove", (e) => pts.length && showAt(nearest(e.clientX)));
  root.addEventListener("pointerleave", hide);
  root.addEventListener("blur", hide);
  root.addEventListener("keydown", (e) => {
    if (!pts.length) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const start = active < 0 ? pts.length - 1 : active + (e.key === "ArrowRight" ? 1 : -1);
      showAt(Math.min(Math.max(start, 0), pts.length - 1));
    } else if (e.key === "Escape") hide();
  });

  new ResizeObserver(() => draw()).observe(root);
  return root;
}

/** Accessible table view of the same series. */
export function dataTable(rows, columns) {
  return el(
    "details",
    null,
    el("summary", null, "Show data table"),
    el(
      "div",
      { class: "table-scroll" },
      el(
        "table",
        { class: "data" },
        el("thead", null, el("tr", null, columns.map((c) => el("th", { scope: "col" }, c.label)))),
        el("tbody", null, [...rows].reverse().map((r) => el("tr", null, columns.map((c) => el("td", null, c.value(r)))))),
      ),
    ),
  );
}
