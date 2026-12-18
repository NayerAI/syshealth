// SysHealth dashboard. Plain ES module, no build step.

// =================================================================== utils
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function fmtBytes(n, digits = 1) {
  if (n == null || isNaN(n)) return "–";
  const u = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  while (Math.abs(n) >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : digits)} ${u[i]}`;
}
const fmtRate = (n) => (n == null ? "–" : `${fmtBytes(n)}/s`);
const fmtPct = (n, d = 0) => (n == null || isNaN(n) ? "–" : `${Number(n).toFixed(d)}%`);
const fmtNum = (n, d = 0) => (n == null || isNaN(n) ? "–" : Number(n).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
function fmtDur(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}
const ago = (ts) => (ts ? `${fmtDur(Date.now() / 1000 - ts)} ago` : "never");
// minute resolution, so a periodic refresh doesn't change the text every few seconds
const agoCoarse = (ts) => (!ts ? "never" : Date.now() / 1000 - ts < 60 ? "just now"
  : `${fmtDur(Math.floor((Date.now() / 1000 - ts) / 60) * 60)} ago`);
function fmtTime(ts, withDate) {
  const d = new Date(ts * 1000);
  const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return withDate ? `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${t}` : t;
}
const level = (v, warn, crit) => (v == null ? "" : v >= crit ? "crit" : v >= warn ? "warn" : "");
/** Replace an element's HTML only when it actually changed (avoids needless relayout/repaint). */
function setHTML(el, html) {
  if (el.__html === html) return false;
  el.__html = html;
  el.innerHTML = html;
  return true;
}
const isSecret = (name) => /(PASS|SECRET|TOKEN|KEY|API|CREDENTIAL|PRIVATE)/i.test(name);

const ICON = {
  up: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor" opacity=".2"/><path d="M4.5 8.2l2.3 2.3 4.7-4.9" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  down: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor" opacity=".2"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  warning: '<svg viewBox="0 0 16 16" class="icon"><path d="M8 1.5l7 12.5H1z" fill="currentColor"/><path d="M8 6v3.6M8 11.6v.4" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/></svg>',
  critical: '<svg viewBox="0 0 16 16" class="icon"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M8 4.5v4.2M8 11v.4" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>',
  pending: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="2" fill="none" stroke-dasharray="3 3"/></svg>',
  chev: '<svg class="chev" viewBox="0 0 16 16"><path d="M6 3.5L10.5 8 6 12.5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  edit: '<svg viewBox="0 0 16 16"><path d="M10.5 2.5l3 3L6 13H3v-3z" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/></svg>',
  trash: '<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  plus: '<svg viewBox="0 0 16 16"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
};
const statusPill = (s) => `<span class="pill ${s}">${ICON[s] || ""}${s === "up" ? "Up" : s === "down" ? "Down" : esc(s)}</span>`;

// ================================================================ session
const KEY_STORE = "syshealth.session";
const session = {
  get key() { return localStorage.getItem(KEY_STORE) || ""; },
  set key(v) { if (v) localStorage.setItem(KEY_STORE, v); else localStorage.removeItem(KEY_STORE); },
  info: null,
};
// the server's SYSHEALTH_INSTALL_URL, else its own /install.sh (which pre-fills its URL)
let installUrl = "";
fetch("/api/config").then((r) => r.json()).then((c) => { installUrl = c.install_url || ""; }).catch(() => {});
function installCommand(key) {
  const own = `${location.origin}/install.sh`;
  const src = installUrl || own;
  const url = src.startsWith(`${location.origin}/`) ? "" : `SYSHEALTH_URL=${location.origin} `;
  return `curl -fsSL ${src} | ${url}SYSHEALTH_API=${key} bash`;
}

async function api(method, path, body) {
  const headers = body ? { "Content-Type": "application/json" } : {};
  if (session.key) headers["X-SysHealth-Key"] = session.key;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 401 && path !== "/api/sessions") { signOut("That API key doesn't belong to any session on this server."); }
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    const err = new Error((data && (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail))) || res.statusText);
    err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = `toast glass ${kind}`;
  el.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "error" ? 7000 : 4000);
}

// ================================================================= tooltip
const tip = {
  el: null,
  show(html, x, y) {
    this.el ||= $("#tooltip");
    this.el.innerHTML = html;
    this.el.classList.add("show");
    const r = this.el.getBoundingClientRect();
    let left = x + 14, top = y + 14;
    if (left + r.width > innerWidth - 8) left = x - r.width - 14;
    if (top + r.height > innerHeight - 8) top = y - r.height - 14;
    this.el.style.left = `${left}px`; this.el.style.top = `${top}px`;
  },
  hide() { (this.el ||= $("#tooltip")).classList.remove("show"); },
};

// ================================================================== state
const state = {
  clients: {},
  view: "dashboard",
  systems: [],
  now: Date.now() / 1000,
  config: { interval: 15, down_after: 60 },
  dashHours: 24,
  sysHours: 24,
  open: new Set(),
  selected: new Set(),
  details: new Map(),
  graph: null,
  lastOk: 0,
};
const RANGES = [[24, "24 h"], [24 * 7, "7 d"], [24 * 30, "30 d"]];

// ============================================================== segmented
function placeLens(seg) {
  const lens = $(".lens", seg);
  const btn = $('button[aria-selected="true"]', seg);
  if (!lens || !btn) return;
  lens.style.left = `${btn.offsetLeft}px`;
  lens.style.width = `${btn.offsetWidth}px`;
}
function setupSegmented(seg, onPick) {
  seg.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    $$("button", seg).forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    placeLens(seg);
    onPick(b);
  });
  requestAnimationFrame(() => placeLens(seg));
}
function rangeControl(el, current, onPick) {
  el.innerHTML = `<span class="lens"></span>` + RANGES.map(([h, l]) =>
    `<button data-h="${h}" aria-selected="${h === current}">${l}</button>`).join("");
  if (!el.dataset.bound) {
    el.dataset.bound = "1";
    setupSegmented(el, (b) => onPick(Number(b.dataset.h)));
  }
  requestAnimationFrame(() => placeLens(el));
}

// ================================================================== charts
/** Line chart with crosshair tooltip. One y-axis; series share a unit. */
function lineChart(el, { series, start, end, yMax = 100, unit = "%", height = 150, gap, fmt, onHover, onLeave, symmetric }) {
  const W = Math.max(260, el.clientWidth || 480), H = height;
  const m = { l: 34, r: 10, t: 10, b: 22 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  let max = yMax;
  if (max == null) {
    max = Math.max(1, ...series.flatMap((s) => s.points.map((p) => p[1] ?? 0)));
    max = niceCeil(max);
  }
  let min = 0;
  if (symmetric) {
    // scale to the 98th percentile so one jump (a usage reset, a restart) doesn't flatten the rest
    const abs = series.flatMap((s) => s.points.map((p) => Math.abs(p[1] ?? 0))).sort((a, b) => a - b);
    max = niceCeil(Math.max(1e-6, (abs[Math.floor((abs.length - 1) * 0.98)] || 0) * 1.15));
    min = -max;
  }
  const x = (t) => m.l + ((t - start) / (end - start)) * iw;
  const y = (v) => m.t + ih - ((Math.max(min, Math.min(v, max)) - min) / (max - min)) * ih;
  const ticksY = symmetric ? [min, 0, max] : [0, max / 2, max];
  const ticksX = timeTicks(start, end, 4);
  const withDate = end - start > 86400 * 1.5;
  const fmtV = fmt || ((v) => (unit === "%" ? fmtPct(v, v < 10 ? 1 : 0) : fmtNum(v, 2)));
  const paths = series.map((s) => {
    let d = "", prev = null;
    for (const [t, v] of s.points) {
      if (v == null) { prev = null; continue; }
      const cmd = prev == null || (gap && t - prev > gap) ? "M" : "L";
      d += `${cmd}${x(t).toFixed(1)},${y(v).toFixed(1)}`;
      prev = t;
    }
    return `<path class="line" d="${d}" stroke="${s.color}"/>`;
  }).join("");
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${esc(series.map((s) => s.name).join(", "))} chart">
    <g class="axis">
      ${ticksY.map((v) => `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/>
        <text x="${m.l - 6}" y="${y(v) + 3.5}" text-anchor="end">${unit === "%" ? Math.round(v) + "%" : fmt ? fmt(v) : fmtNum(v, Number.isInteger(v) ? 0 : 1)}</text>`).join("")}
      ${ticksX.map((t) => `<text x="${x(t)}" y="${H - 6}" text-anchor="middle">${fmtTime(t, withDate)}</text>`).join("")}
    </g>
    ${paths}
    <line class="xhair" y1="${m.t}" y2="${m.t + ih}" x1="0" x2="0" visibility="hidden"/>
    <g class="dots"></g>
    <rect x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/>
  </svg>`;
  const svg = $("svg", el), xh = $(".xhair", el), dots = $(".dots", el);
  const ref = series[0]?.points || [];
  const nearest = (t) => {
    let best = 0;
    for (let i = 1; i < ref.length; i++) if (Math.abs(ref[i][0] - t) < Math.abs(ref[best][0] - t)) best = i;
    return best;
  };
  const mark = (best) => {
    const tt = ref[best][0];
    xh.setAttribute("x1", x(tt)); xh.setAttribute("x2", x(tt)); xh.setAttribute("visibility", "visible");
    dots.innerHTML = series.map((s) => {
      const p = s.points[best];
      return p && p[1] != null ? `<circle cx="${x(p[0])}" cy="${y(p[1])}" r="4" fill="${s.color}" stroke="${css("--glass-strong") || "#fff"}" stroke-width="2"/>` : "";
    }).join("");
    return tt;
  };
  const handle = {
    showAt(t) { if (ref.length) mark(nearest(t)); },
    hide() { dots.innerHTML = ""; xh.setAttribute("visibility", "hidden"); },
  };
  $("rect", svg).addEventListener("mousemove", (ev) => {
    if (!ref.length) return;
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * W;
    const best = nearest(start + ((px - m.l) / iw) * (end - start));
    const tt = mark(best);
    onHover?.(tt, handle);
    tip.show(`<div class="tt-title">${fmtTime(tt, true)}</div>` + series.map((s) => {
      const p = s.points[best];
      return `<div class="tt-row"><span><span class="sw" style="background:${s.color}"></span>${esc(s.name)}</span><b>${p && p[1] != null ? fmtV(p[1]) : "–"}</b></div>`;
    }).join(""), ev.clientX, ev.clientY);
  });
  $("rect", svg).addEventListener("mouseleave", () => { tip.hide(); handle.hide(); onLeave?.(); });
  return handle;
}
function niceCeil(v) {
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const f of [1, 2, 2.5, 5, 10]) if (f * p >= v) return f * p;
  return 10 * p;
}
function timeTicks(start, end, n) {
  const span = end - start;
  const steps = [300, 900, 1800, 3600, 7200, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400, 7 * 86400];
  const step = steps.find((s) => span / s <= n) || steps[steps.length - 1];
  const off = new Date().getTimezoneOffset() * 60;
  const out = [];
  for (let t = Math.ceil((start - off) / step) * step + off; t < end; t += step) if (t > start + span * 0.04 && t < end - span * 0.04) out.push(t);
  return out;
}

/** Availability timeline: one track per system, up = green, down = red (hatched). */
function availChart(el, data, { names = true } = {}) {
  const { start, end, systems } = data;
  if (!systems.length) { el.innerHTML = `<div class="empty">No systems yet.</div>`; return; }
  const pct = (t) => ((t - start) / (end - start)) * 100;
  const withDate = end - start > 86400 * 1.5;
  const ticks = [start, start + (end - start) / 4, start + (end - start) / 2, start + (3 * (end - start)) / 4, end];
  el.innerHTML = `<div class="avail" style="${names ? "" : "grid-template-columns: 1fr 64px"}">
    ${systems.map((s, i) => `
      ${names ? `<div class="an" title="${esc(s.name)}">${esc(s.name)}</div>` : ""}
      <div class="avail-track" data-i="${i}" role="img" aria-label="${esc(s.name)} availability ${fmtPct(s.uptime_pct, 2)}">
        ${s.up.map(([a, b]) => `<div class="seg up" style="left:${pct(a)}%;width:${Math.max(0.15, pct(b) - pct(a))}%"></div>`).join("")}
        ${s.down.map(([a, b]) => `<div class="seg down" style="left:${pct(a)}%;width:${Math.max(0.3, pct(b) - pct(a))}%"></div>`).join("")}
      </div>
      <div class="ap">${fmtPct(s.uptime_pct, s.uptime_pct != null && s.uptime_pct < 99.95 ? 2 : 1)}</div>`).join("")}
    <div class="avail-axis" style="${names ? "" : "grid-column:1"}">${ticks.map((t) => `<span>${fmtTime(t, withDate)}</span>`).join("")}</div>
  </div>
  <div class="legend" style="margin-top:10px">
    <span><span class="sw" style="background:var(--good)"></span>Up</span>
    <span><span class="sw" style="background:var(--critical)"></span>Down (no heartbeat)</span>
    <span><span class="sw" style="background:var(--inset)"></span>Not monitored yet</span>
  </div>`;
  $$(".avail-track", el).forEach((tr) => {
    const s = systems[Number(tr.dataset.i)];
    tr.addEventListener("mousemove", (ev) => {
      const r = tr.getBoundingClientRect();
      const t = start + ((ev.clientX - r.left) / r.width) * (end - start);
      const seg = s.down.find(([a, b]) => t >= a && t <= b) ? ["Down", s.down.find(([a, b]) => t >= a && t <= b)]
        : s.up.find(([a, b]) => t >= a && t <= b) ? ["Up", s.up.find(([a, b]) => t >= a && t <= b)] : null;
      const body = seg
        ? `<div class="tt-row"><span>${seg[0] === "Down" ? statusPill("down") : statusPill("up")}</span><b>${fmtDur(seg[1][1] - seg[1][0])}</b></div>
           <div class="muted">${fmtTime(seg[1][0], true)} – ${fmtTime(seg[1][1], true)}</div>`
        : `<div class="muted">Not monitored at ${fmtTime(t, true)}</div>`;
      tip.show(`<div class="tt-title">${esc(s.name)}</div>${body}`, ev.clientX, ev.clientY);
    });
    tr.addEventListener("mouseleave", () => tip.hide());
  });
}

const meter = (k, v, warn = 80, crit = 92) => `<div class="meter"><span class="k">${k}</span>
  <div class="bar ${level(v, warn, crit)}"><span style="width:${Math.min(100, v || 0)}%"></span></div>
  <span class="v">${fmtPct(v)}</span></div>`;

// =============================================================== dashboard
async function renderDashboard() {
  const sys = state.systems;
  const up = sys.filter((s) => s.status === "up");
  const down = sys.filter((s) => s.status === "down");
  const alerts = up.flatMap((s) => s.alerts.map((a) => ({ ...a, sys: s })));
  const avgCpu = up.length ? up.reduce((a, s) => a + (s.cpu || 0), 0) / up.length : null;
  setHTML($("#tiles"), `
    <div class="glass tile"><div class="label">Systems up</div><div class="value">${up.length}<span class="faint" style="font-size:20px"> / ${sys.length}</span></div><div class="sub">reporting heartbeats</div></div>
    <div class="glass tile"><div class="label">Down</div><div class="value" style="color:${down.length ? "var(--critical-text)" : "inherit"}">${down.length}</div><div class="sub">${down.length ? esc(down.map((s) => s.name).join(", ")) : "all systems reporting"}</div></div>
    <div class="glass tile"><div class="label">Alerts</div><div class="value">${alerts.length}</div><div class="sub">${alerts.filter((a) => a.level === "critical").length} critical</div></div>
    <div class="glass tile"><div class="label">Average CPU</div><div class="value">${fmtPct(avgCpu)}</div><div class="sub">across systems that are up</div></div>`);
  $("#alertCount").textContent = alerts.length ? `${alerts.length}` : "";
  alerts.sort((a, b) => (a.level === b.level ? 0 : a.level === "critical" ? -1 : 1));
  const alertsChanged = setHTML($("#alerts"), alerts.length
    ? alerts.map((a) => `<div class="alert ${a.level}" data-id="${a.sys.id}">${ICON[a.level]}
        <div><div class="sys">${esc(a.sys.name)} <span class="pill ${a.level}" style="margin-left:4px">${a.level === "critical" ? "Critical" : "Warning"}</span></div>
        <div class="muted">${esc(a.text)}</div></div></div>`).join("")
    : `<div class="empty">No alerts. Open files, disk I/O, ARC hit rate, memory and disk space look fine.</div>`);
  if (alertsChanged) $$("#alerts .alert").forEach((el) => el.addEventListener("click", () => openSystem(el.dataset.id)));

  const cardsChanged = setHTML($("#sysCards"), sys.length ? sys.map((s) => {
    const chips = [];
    if (s.fd_max_pct != null) chips.push([`Open files ${fmtPct(s.fd_max_pct)} of limit`, level(s.fd_max_pct, 80, 95)]);
    if (s.io_util != null) chips.push([`Disk busy ${fmtPct(s.io_util)}`, level(s.io_util, 70, 90)]);
    if (s.arc_hit != null) chips.push([`ARC hit ${fmtPct(s.arc_hit)}`, s.arc_hit < 50 ? "crit" : s.arc_hit < 80 ? "warn" : ""]);
    return `<div class="glass sys-card ${s.status}" data-id="${s.id}">
      <div class="head"><span class="name" title="${esc(s.hostname)}">${esc(s.name)}</span><div class="spacer"></div>${statusPill(s.status)}</div>
      <div class="meters">${meter("CPU", s.cpu)}${meter("Mem", s.mem)}${meter("Disk", s.disk, 85, 95)}</div>
      <div class="chips">${chips.map(([t, l]) => `<span class="chip ${l === "crit" ? "critical" : l === "warn" ? "warning" : ""}">${t}</span>`).join("")}</div>
      <div class="meta"><span>${esc(s.ips[0] || s.hostname)}</span><span>${s.status === "up" ? `load ${fmtNum(s.load?.[0], 2)}` : `last seen ${agoCoarse(s.last_seen)}`}</span></div>
    </div>`;
  }).join("") : `<div class="glass card empty" style="grid-column: 1/-1">No systems have reported yet. Install the client on an agent:
      <div class="keybox" style="margin-top:12px;text-align:left"><span class="mono">${esc(installCommand(session.key))}</span></div></div>`);
  if (cardsChanged) $$("#sysCards .sys-card").forEach((el) => el.addEventListener("click", () => openSystem(el.dataset.id)));
}
async function renderDashAvail() {
  rangeControl($('[data-range="dash"]'), state.dashHours, (h) => { state.dashHours = h; renderDashAvail(); });
  try {
    const data = await api("GET", `/api/availability?hours=${state.dashHours}`);
    availChart($("#dashAvail"), data);
  } catch (e) { $("#dashAvail").innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

function openSystem(id) {
  state.open.add(id);
  switchView("systems");
  setTimeout(() => document.getElementById(`sys-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 120);
}

// ================================================================= dialogs
const dlg = {
  el: null,
  closers: [],
  /** Run fn once when the dialog that is open now closes (or is replaced by another). */
  onClose(fn) { this.closers.push(fn); },
  _runClosers() { const fns = this.closers.splice(0); fns.forEach((f) => f()); },
  open(html, bind, { wide = false } = {}) {
    if (!this.el) {
      this.el = $("#dialog");
      // "close" is dispatched later; by then another dialog may already be open
      this.el.addEventListener("close", () => { if (!this.el.open) this._runClosers(); });
    }
    this._runClosers();
    this.el.classList.toggle("wide", wide);
    $("#dialogBody").innerHTML = html;
    if (!this.el.open) this.el.showModal();
    $$("[data-close]", this.el).forEach((b) => b.addEventListener("click", () => this.close()));
    bind?.($("#dialogBody"));
    $("input:not([type=checkbox]):not([type=radio]), textarea", this.el)?.focus();
  },
  close() { this.el?.close(); },
  get isOpen() { return !!this.el?.open; },
};
function confirmDialog(title, text, okLabel, danger = true) {
  return new Promise((resolve) => {
    dlg.open(`<h2>${esc(title)}</h2><div class="body"><div class="muted">${text}</div></div>
      <div class="foot"><button class="btn" data-close>Cancel</button><button class="btn ${danger ? "danger solid" : "primary"}" id="dlgOk">${esc(okLabel)}</button></div>`,
    (root) => {
      $("#dlgOk", root).addEventListener("click", () => { resolve(true); dlg.close(); });
      $("#dialog").addEventListener("close", () => resolve(false), { once: true });
    });
  });
}

// ================================================================== graph
const NODE_W = 168, NODE_H = 56;
const graph = {
  svg: null, nodes: [], edges: [], pending: [], pos: {}, mode: "connect", drag: null, size: { w: 800, h: 600 },

  init() {
    this.svg = $("#graph");
    setupSegmented($("#graphMode"), (b) => {
      this.mode = b.dataset.mode;
      $("#graphHint").textContent = this.mode === "connect"
        ? "Drag from one system to another to let it SSH there. Click a line to remove it."
        : "Drag systems to arrange them. The layout is saved.";
    });
    $("#graphRelayout").addEventListener("click", () => { this.autoLayout(true); this.saveLayout(); this.draw(); });
    this.svg.addEventListener("pointerdown", (e) => this.onDown(e));
    this.svg.addEventListener("pointermove", (e) => this.onMove(e));
    this.svg.addEventListener("pointerup", (e) => this.onUp(e));
    this.svg.addEventListener("pointercancel", () => { this.drag = null; this.draw(); });
    new ResizeObserver(() => { if (state.view === "connections") this.draw(); }).observe(this.svg);
  },

  async load() {
    const g = await api("GET", "/api/graph");
    state.graph = g;
    if (this.drag) return;
    this.nodes = g.nodes; this.edges = g.edges; this.pending = g.pending;
    for (const [k, v] of Object.entries(g.layout || {})) if (!this.pos[k] || !this._dirty) this.pos[k] = v;
    this.autoLayout(false);
    const sig = JSON.stringify([g.nodes, g.edges, g.pending]);
    if (sig !== this._sig) { this._sig = sig; this.draw(); }
    for (const f of g.failed || []) {
      if (this._seenFail?.has(f.id)) continue;
      (this._seenFail ||= new Set()).add(f.id);
      if (this._loadedOnce) toast(`Could not ${f.op} connection on ${this.name(f.target)}: ${f.result}`, "error");
    }
    this._loadedOnce = true;
  },

  name(id) { return this.nodes.find((n) => n.id === id)?.name || "unknown"; },

  autoLayout(force) {
    const missing = this.nodes.filter((n) => !this.pos[n.id]);
    if (!force && !missing.length) return;
    const N = this.nodes.length;
    const R = Math.max(160, N * 42);
    const list = force ? this.nodes : missing;
    list.forEach((n, i) => {
      const a = (2 * Math.PI * (this.nodes.indexOf(n))) / Math.max(1, N) - Math.PI / 2;
      this.pos[n.id] = { x: Math.cos(a) * R * 1.3, y: Math.sin(a) * R * 0.8 };
    });
    if (!force) return;
    // a short force pass: repel all nodes, pull connected ones together
    const ids = this.nodes.map((n) => n.id);
    for (let it = 0; it < 250; it++) {
      const f = Object.fromEntries(ids.map((id) => [id, { x: 0, y: 0 }]));
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        const a = this.pos[ids[i]], b = this.pos[ids[j]];
        let dx = a.x - b.x, dy = a.y - b.y; const d2 = Math.max(100, dx * dx + dy * dy); const d = Math.sqrt(d2);
        const k = 60000 / d2; dx /= d; dy /= d;
        f[ids[i]].x += dx * k; f[ids[i]].y += dy * k; f[ids[j]].x -= dx * k; f[ids[j]].y -= dy * k;
      }
      for (const e of this.edges) {
        const a = this.pos[e.source], b = this.pos[e.target]; if (!a || !b) continue;
        const dx = b.x - a.x, dy = b.y - a.y; const d = Math.hypot(dx, dy) || 1; const k = (d - 260) * 0.02;
        f[e.source].x += (dx / d) * k; f[e.source].y += (dy / d) * k; f[e.target].x -= (dx / d) * k; f[e.target].y -= (dy / d) * k;
      }
      for (const id of ids) {
        const p = this.pos[id];
        p.x += Math.max(-20, Math.min(20, f[id].x - p.x * 0.004));
        p.y += Math.max(-20, Math.min(20, f[id].y - p.y * 0.006));
      }
    }
  },

  async saveLayout() {
    try { await api("PUT", "/api/graph/layout", this.pos); } catch (e) { toast(`Layout not saved: ${e.message}`, "error"); }
  },

  pt(e) {
    const p = this.svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY;
    return p.matrixTransform(this.svg.getScreenCTM().inverse());
  },
  nodeAt(p) {
    for (const n of [...this.nodes].reverse()) {
      const q = this.pos[n.id];
      if (q && Math.abs(p.x - q.x) <= NODE_W / 2 && Math.abs(p.y - q.y) <= NODE_H / 2) return n;
    }
    return null;
  },

  onDown(e) {
    const p = this.pt(e);
    const n = this.nodeAt(p);
    if (!n) return;
    this.svg.setPointerCapture(e.pointerId);
    const move = this.mode === "arrange" || e.shiftKey;
    this.drag = { node: n, move, start: p, cur: p, moved: false, off: { x: p.x - this.pos[n.id].x, y: p.y - this.pos[n.id].y } };
    tip.hide();
  },
  onMove(e) {
    const p = this.pt(e);
    if (!this.drag) {
      const n = this.nodeAt(p);
      $$(".node", this.svg).forEach((el) => el.classList.toggle("hover", !!n && el.dataset.id === n.id));
      return;
    }
    const d = this.drag;
    d.cur = p;
    if (Math.hypot(p.x - d.start.x, p.y - d.start.y) > 4) d.moved = true;
    if (d.move) { this.pos[d.node.id] = { x: p.x - d.off.x, y: p.y - d.off.y }; this._dirty = true; }
    this.draw();
  },
  onUp(e) {
    const d = this.drag; this.drag = null;
    if (!d) return;
    const p = this.pt(e);
    if (d.move) { if (d.moved) this.saveLayout(); this.draw(); if (!d.moved) this.nodeInfo(d.node); return; }
    const target = this.nodeAt(p);
    this.draw();
    if (!d.moved) { this.nodeInfo(d.node); return; }
    if (target && target.id !== d.node.id) connectSystems(d.node.id, target.id);
  },

  nodeInfo(n) {
    const out = this.edges.filter((e) => e.source === n.id).map((e) => this.name(e.target));
    const inc = this.edges.filter((e) => e.target === n.id).map((e) => this.name(e.source));
    dlg.open(`<h2>${esc(n.name)}</h2><div class="muted">${esc(n.username || "")}@${esc(n.hostname)} · ${esc(n.ips.join(", ") || "no IP")}</div>
      <div class="body">
        <div><h3>Public keys</h3>${n.keys.length ? n.keys.map((k) => `<div class="mono">${esc(k.type)} ${esc(k.fingerprint)} <span class="faint">${esc(k.comment || k.file || "")}</span></div>`).join("") : `<div class="muted">No public keys in ~/.ssh</div>`}</div>
        <div class="row"><div style="flex:1"><h3>Can SSH into</h3>${out.length ? esc(out.join(", ")) : '<span class="faint">nothing</span>'}</div>
        <div style="flex:1"><h3>Reachable from</h3>${inc.length ? esc(inc.join(", ")) : '<span class="faint">nothing</span>'}</div></div>
      </div>
      <div class="foot"><button class="btn" data-close>Close</button><button class="btn primary" id="goSys">Open system</button></div>`,
    (root) => $("#goSys", root).addEventListener("click", () => { dlg.close(); openSystem(n.id); }));
  },

  edgeDialog(a, b) {
    const ab = this.edges.find((e) => e.source === a && e.target === b);
    const ba = this.edges.find((e) => e.source === b && e.target === a);
    const dir = (e, s, t) => e ? `<div class="dir"><span class="arrow-t">${esc(this.name(s))} → ${esc(this.name(t))}</span>
        <span class="mono faint" style="flex:1 1 0">${e.keys.map((k) => esc(k.fingerprint)).join(", ")}</span>
        <button class="btn small danger" data-del="${s}|${t}">Remove</button></div>` : "";
    dlg.open(`<h2>SSH connection</h2><div class="muted">Removing a direction deletes the source's public key from the target's <span class="mono">authorized_keys</span>.</div>
      <div class="body">${dir(ab, a, b)}${dir(ba, b, a)}</div>
      <div class="foot"><button class="btn" data-close>Close</button>${ab && ba ? `<button class="btn danger solid" id="delBoth">Remove both directions</button>` : ""}</div>`,
    (root) => {
      $$("[data-del]", root).forEach((btn) => btn.addEventListener("click", async () => {
        const [s, t] = btn.dataset.del.split("|");
        await removeConnection(s, t); dlg.close();
      }));
      $("#delBoth", root)?.addEventListener("click", async () => {
        await removeConnection(a, b); await removeConnection(b, a); dlg.close();
      });
    });
  },

  draw() {
    if (!this.svg || state.view !== "connections") return;
    const r = this.svg.getBoundingClientRect();
    const w = r.width || 800, h = r.height || 600;
    this.svg.setAttribute("viewBox", `${-w / 2} ${-h / 2} ${w} ${h}`);
    const has = (s, t) => this.edges.some((e) => e.source === s && e.target === t);
    const removing = new Set(this.pending.filter((p) => p.op === "remove").map((p) => `${p.source}|${p.target}`));
    const all = [
      ...this.edges.map((e) => ({ ...e, cls: removing.has(`${e.source}|${e.target}`) ? "removing" : "" })),
      ...this.pending.filter((p) => p.op === "add" && !has(p.source, p.target) && p.source)
        .map((p) => ({ source: p.source, target: p.target, cls: "pending", keys: [] })),
    ];
    const pairs = new Set(all.map((e) => `${e.source}|${e.target}`));
    const edgeSvg = all.map((e, i) => {
      const a = this.pos[e.source], b = this.pos[e.target];
      if (!a || !b) return "";
      const both = pairs.has(`${e.target}|${e.source}`);
      const { d, p0, p2 } = this.edgePath(a, b, both ? 24 : 0);
      const plain = !e.cls;
      const marker = e.cls === "removing" ? "chevR" : "chev";
      return `<g class="edge-g" data-s="${e.source}" data-t="${e.target}">
        ${plain ? `<linearGradient id="eg${i}" gradientUnits="userSpaceOnUse" x1="${p0.x}" y1="${p0.y}" x2="${p2.x}" y2="${p2.y}">
          <stop offset="0" stop-color="var(--accent)" stop-opacity=".18"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".95"/></linearGradient>` : ""}
        <path class="edge-hit" d="${d}"/>
        <path class="edge-track" d="${d}"/>
        <path class="edge ${e.cls}" d="${d}" ${plain ? `stroke="url(#eg${i})"` : ""} marker-end="url(#${marker})"/>
      </g>`;
    }).join("");
    let dragSvg = "";
    const d = this.drag;
    let targetId = null;
    if (d && !d.move && d.moved) {
      const a = this.pos[d.node.id];
      const t = this.nodeAt(d.cur);
      targetId = t && t.id !== d.node.id ? t.id : null;
      const end = targetId ? this.clip(a, this.pos[targetId]) : d.cur;
      dragSvg = `<path class="drag-line" d="M${a.x},${a.y}L${end.x},${end.y}" marker-end="url(#chev)"/>`;
    }
    const nodeSvg = this.nodes.map((n) => {
      const p = this.pos[n.id]; if (!p) return "";
      const cls = ["node", n.status, d?.node.id === n.id && !d.move && d.moved ? "source" : "", targetId === n.id ? "target" : ""].join(" ");
      const color = n.status === "up" ? "var(--good)" : "var(--critical)";
      return `<g class="${cls}" data-id="${n.id}" transform="translate(${p.x},${p.y})">
        <rect class="bubble" x="${-NODE_W / 2}" y="${-NODE_H / 2}" width="${NODE_W}" height="${NODE_H}" rx="18"/>
        <rect class="rim" x="${-NODE_W / 2 + 1.5}" y="${-NODE_H / 2 + 1.5}" width="${NODE_W - 3}" height="${NODE_H / 2}" rx="16"/>
        <circle cx="${-NODE_W / 2 + 17}" cy="-6" r="5" fill="${color}"/>
        <text class="n" x="6" y="-2">${esc(trunc(n.name, 18))}</text>
        <text class="s" x="6" y="15">${n.status === "down" ? "Down" : esc(trunc(n.ips[0] || n.hostname, 22))} · ${n.keys.length} key${n.keys.length === 1 ? "" : "s"}</text>
      </g>`;
    }).join("");
    this.svg.innerHTML = `<defs>
        <marker id="chev" viewBox="0 0 14 14" refX="10" refY="7" markerWidth="14" markerHeight="14" markerUnits="userSpaceOnUse" orient="auto"><path class="chev" d="M4.5 3 L10 7 L4.5 11"/></marker>
        <marker id="chevR" viewBox="0 0 14 14" refX="10" refY="7" markerWidth="14" markerHeight="14" markerUnits="userSpaceOnUse" orient="auto"><path class="chev red" d="M4.5 3 L10 7 L4.5 11"/></marker>
        <filter id="nodeShadow" x="-30%" y="-40%" width="160%" height="200%"><feDropShadow dx="0" dy="6" stdDeviation="8" flood-opacity=".16"/></filter>
      </defs>
      ${this.nodes.length ? "" : `<text x="0" y="0" text-anchor="middle" fill="var(--text-tertiary)">No systems yet</text>`}
      <g>${edgeSvg}</g>${dragSvg}<g>${nodeSvg}</g>`;
    $$(".edge-g", this.svg).forEach((g) => {
      g.addEventListener("click", () => this.edgeDialog(g.dataset.s, g.dataset.t));
      g.addEventListener("mousemove", (ev) => tip.show(`${esc(this.name(g.dataset.s))} → ${esc(this.name(g.dataset.t))}<div class="muted">Click to remove</div>`, ev.clientX, ev.clientY));
      g.addEventListener("mouseleave", () => tip.hide());
    });
  },

  // point where the segment from the center of a towards b leaves b's box
  clip(a, b, pad = 6) {
    const dx = a.x - b.x, dy = a.y - b.y;
    const sx = (NODE_W / 2 + pad) / Math.abs(dx || 1e-9), sy = (NODE_H / 2 + pad) / Math.abs(dy || 1e-9);
    const s = Math.min(sx, sy, 1);
    return { x: b.x + dx * s, y: b.y + dy * s };
  },
  edgePath(a, b, bend) {
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len, ny = dx / len;
    const c = { x: (a.x + b.x) / 2 + nx * bend, y: (a.y + b.y) / 2 + ny * bend };
    const inBox = (p, q, pad) => Math.abs(p.x - q.x) <= NODE_W / 2 + pad && Math.abs(p.y - q.y) <= NODE_H / 2 + pad;
    const at = (t) => ({ x: (1 - t) ** 2 * a.x + 2 * (1 - t) * t * c.x + t * t * b.x, y: (1 - t) ** 2 * a.y + 2 * (1 - t) * t * c.y + t * t * b.y });
    let t0 = 0, t1 = 1;
    while (t0 < 0.5 && inBox(at(t0), a, 3)) t0 += 0.005;
    while (t1 > 0.5 && inBox(at(t1), b, 7)) t1 -= 0.005;
    // control point of the trimmed sub-curve (blossom of t0, t1)
    const p0 = at(t0), p2 = at(t1);
    const w0 = (1 - t0) * (1 - t1), w1 = (1 - t0) * t1 + t0 * (1 - t1), w2 = t0 * t1;
    const ctrl = { x: w0 * a.x + w1 * c.x + w2 * b.x, y: w0 * a.y + w1 * c.y + w2 * b.y };
    return { p0, p2, d: `M${p0.x.toFixed(1)},${p0.y.toFixed(1)}Q${ctrl.x.toFixed(1)},${ctrl.y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}` };
  },
};
const trunc = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + "…" : s || "");

function keygenDialog(src, tgt) {
  const sys = state.systems.find((s) => s.id === src.id);
  const ok = sys && vcmp(sys.client_version, "0.1.3") >= 0;
  dlg.open(`<h2>${esc(src.name)} has no SSH key</h2>
    <div class="muted">To let ${esc(src.name)} SSH into ${esc(tgt?.name)}, it needs a key pair.</div>
    <div class="body">${ok
      ? `<div>Generate a new <span class="mono">ed25519</span> key without a passphrase as <span class="mono">~/.ssh/id_ed25519</span> on ${esc(src.name)}, then add its public key to ${esc(tgt?.name)}'s <span class="mono">authorized_keys</span>. The private key never leaves ${esc(src.name)}.</div>`
      : `<div style="color:var(--warning-text)">${esc(src.name)} runs client ${esc(sys?.client_version || "?")}, which can't generate keys. Update it to 0.1.3 or newer first (Systems tab, "Update clients").</div>`}
    </div>
    <div class="foot"><button class="btn" data-close>Cancel</button>${ok ? `<button class="btn primary" id="genKey">Generate key and connect</button>` : ""}</div>`,
  (root) => $("#genKey", root)?.addEventListener("click", () => { dlg.close(); connectSystems(src.id, tgt.id, undefined, { generate: true }); }));
}

async function connectSystems(sourceId, targetId, fingerprint, opts = {}) {
  const src = state.graph?.nodes.find((n) => n.id === sourceId);
  const tgt = state.graph?.nodes.find((n) => n.id === targetId);
  if (state.graph?.edges.some((e) => e.source === sourceId && e.target === targetId)) {
    toast(`${src?.name} can already SSH into ${tgt?.name}.`); return;
  }
  if (src && !src.keys.length && !opts.generate) { keygenDialog(src, tgt); return; }
  if (!fingerprint && src && src.keys.length > 1) {
    let pick = src.keys[0].fingerprint;
    dlg.open(`<h2>Choose a key</h2><div class="muted">${esc(src.name)} has ${src.keys.length} public keys. Which one should ${esc(tgt?.name)} accept?</div>
      <div class="body">${src.keys.map((k, i) => `<label class="choice ${i === 0 ? "selected" : ""}">
          <input type="radio" name="key" value="${esc(k.fingerprint)}" ${i === 0 ? "checked" : ""}>
          <div><div><b>${esc(k.file || k.type)}</b> <span class="faint">${esc(k.type)}</span></div>
          <div class="mono faint">${esc(k.fingerprint)}</div>${k.comment ? `<div class="muted">${esc(k.comment)}</div>` : ""}</div></label>`).join("")}</div>
      <div class="foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="useKey">Connect</button></div>`,
    (root) => {
      $$("input[name=key]", root).forEach((r) => r.addEventListener("change", () => {
        pick = r.value; $$(".choice", root).forEach((c) => c.classList.toggle("selected", c.contains(r)));
      }));
      $("#useKey", root).addEventListener("click", () => { dlg.close(); connectSystems(sourceId, targetId, pick); });
    });
    return;
  }
  try {
    const r = await api("POST", "/api/connections", { source: sourceId, target: targetId, fingerprint, generate_key: !!opts.generate });
    toast(r.generating
      ? `Generating a key on ${src?.name}, then adding it to ${tgt?.name}. Takes a few seconds while both are up.`
      : `Adding ${src?.name}'s key to ${tgt?.name}. It applies within seconds while ${tgt?.name} is up.`);
  } catch (e) {
    if (e.status === 409 && e.data?.keys) { src.keys = e.data.keys; return connectSystems(sourceId, targetId); }
    if (e.status === 409 && e.data?.detail === "no_key") { keygenDialog(src || { id: sourceId, name: e.data.name }, tgt); return; }
    toast(e.message, "error");
  }
  refreshNow(); setTimeout(refreshNow, 6000);
}
async function removeConnection(s, t) {
  try {
    await api("DELETE", `/api/connections?source=${encodeURIComponent(s)}&target=${encodeURIComponent(t)}`);
    toast(`Removing ${graph.name(s)} → ${graph.name(t)}.`);
  } catch (e) { toast(e.message, "error"); }
  refreshNow(); setTimeout(refreshNow, 6000);
}

// ================================================================ systems
function renderSystems() {
  const filter = $("#sysFilter").value.trim().toLowerCase();
  const list = state.systems.filter((s) => !filter || `${s.name} ${s.hostname} ${s.ips.join(" ")}`.toLowerCase().includes(filter));
  const root = $("#sysList");
  if (!state.systems.length) { root.innerHTML = `<div class="glass card empty">No systems have reported yet.</div>`; return; }
  const ids = list.map((s) => s.id);
  // drop rows that are gone
  $$(".sys-row", root).forEach((el) => { if (!ids.includes(el.dataset.id)) el.remove(); });
  list.forEach((s, i) => {
    let row = document.getElementById(`sys-${s.id}`);
    if (!row) {
      row = document.createElement("div");
      row.className = "glass sys-row"; row.id = `sys-${s.id}`; row.dataset.id = s.id;
      row.innerHTML = `<div class="sys-row-head"></div><div class="sys-detail"></div>`;
      row.querySelector(".sys-row-head").addEventListener("click", (e) => {
        if (e.target.closest("input")) return;
        if (state.open.has(s.id)) state.open.delete(s.id); else state.open.add(s.id);
        row.classList.toggle("open", state.open.has(s.id));
        if (state.open.has(s.id)) renderDetail(s.id);
      });
    }
    if (root.children[i] !== row) root.insertBefore(row, root.children[i] || null);
    row.classList.toggle("open", state.open.has(s.id));
    const alerts = s.alerts.length;
    setHTML(row.querySelector(".sys-row-head"), `
      <input type="checkbox" class="sel" ${state.selected.has(s.id) ? "checked" : ""} aria-label="Select ${esc(s.name)}">
      ${ICON.chev}
      <div style="min-width:0"><div class="title">${esc(s.name)} ${outdated(s) ? `<span class="chip update" title="Client ${esc(s.client_version)}, latest is ${esc(state.clients.latest)}">update to ${esc(state.clients.latest)}</span>` : ""}</div><div class="sub">${esc(s.username || "")}@${esc(s.hostname)} · ${esc(s.ips.join(", "))} · client ${esc(s.client_version || "?")}</div></div>
      <div>${statusPill(s.status)}</div>
      ${["cpu", "mem", "disk"].map((k) => `<div class="mini"><div class="t"><span>${k === "cpu" ? "CPU" : k === "mem" ? "Memory" : "Disk"}</span><b>${fmtPct(s[k])}</b></div>
        <div class="bar ${level(s[k], k === "disk" ? 85 : 80, k === "disk" ? 95 : 92)}"><span style="width:${Math.min(100, s[k] || 0)}%"></span></div></div>`).join("")}
      <div class="seen" style="text-align:right">${alerts ? `<span class="pill ${s.alerts.some((a) => a.level === "critical") ? "critical" : "warning"}">${alerts} alert${alerts > 1 ? "s" : ""}</span>` : s.pending ? `<span class="pill pending">${ICON.pending}${s.pending} pending</span>` : `<span class="faint" style="font-size:12px">${s.status === "up" ? "seen " + agoCoarse(s.last_seen) : "down since " + agoCoarse(s.last_seen).slice(0, -4)}</span>`}</div>`);
    row.querySelector(".sel").checked = state.selected.has(s.id);
    // open cards refresh every 15 s; opening one or changing its range redraws right away
    if (state.open.has(s.id) && !row.contains(document.activeElement)
        && Date.now() - (row.__detailAt || 0) > 15000) renderDetail(s.id);
  });
  updateSelection();
}
function updateSelection() {
  for (const id of [...state.selected]) if (!state.systems.some((s) => s.id === id)) state.selected.delete(id);
  const n = state.selected.size;
  $("#selCount").textContent = `${n} selected`;
  $("#bulkSet").disabled = $("#bulkDel").disabled = n === 0;
  const all = $("#selAll");
  all.checked = n > 0 && n === state.systems.length;
  all.indeterminate = n > 0 && n < state.systems.length;
}

async function renderDetail(id) {
  const row = document.getElementById(`sys-${id}`);
  if (!row) return;
  const el = row.querySelector(".sys-detail");
  row.__detailAt = Date.now();
  let s, hist, avail, cmds;
  try {
    [s, hist, avail, cmds] = await Promise.all([
      api("GET", `/api/systems/${id}`),
      api("GET", `/api/systems/${id}/history?hours=${state.sysHours}`),
      api("GET", `/api/availability?hours=${state.sysHours}&system=${id}`),
      api("GET", `/api/commands?system=${id}&limit=12`),
    ]);
  } catch (e) {
    // keep what is shown; only say something if there is nothing to keep
    if (!el.children.length) el.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    return;
  }
  if (!row.classList.contains("open")) return;  // collapsed while loading
  state.details.set(id, s);
  if (row.contains(document.activeElement) && document.activeElement.tagName !== "BUTTON") return;
  const st = s.state || {};
  const mem = st.memory || {};
  const cpu = st.cpu || {};
  const files = st.files || {};
  const zfs = st.zfs;
  const g = state.graph;
  const nm = (x) => g?.nodes.find((n) => n.id === x)?.name || "unknown";
  const outE = (g?.edges || []).filter((e) => e.source === id);
  const inE = (g?.edges || []).filter((e) => e.target === id);
  // keys in authorized_keys that don't belong to a known system
  const knownFps = new Set((g?.nodes || []).flatMap((n) => n.keys.map((k) => k.fingerprint)));
  const foreign = (s.ssh?.authorized_keys || []).filter((k) => !knownFps.has(k.fingerprint));
  const others = state.systems.filter((x) => x.id !== id && !outE.some((e) => e.target === x.id));
  const hasArc = zfs && zfs.arc;
  const samples = hist.samples;
  const pts = (k) => samples.map((p) => [p.ts, p[k]]);
  const gap = Math.max(hist.bucket * 2.5, state.config.down_after);

  el.innerHTML = `
    <div class="row" style="margin-top:14px; flex-wrap: wrap">
      <span class="muted">${esc(st.os || "")} · kernel ${esc(st.kernel || "?")} · ${fmtNum(cpu.count)} CPUs · ${fmtBytes(mem.total)} RAM · up ${st.boot_time ? fmtDur(Date.now() / 1000 - st.boot_time) : "?"} · client ${esc(s.client_version || "?")}</span>
      ${outdated(s) ? `<button class="btn small" data-act="update">Update client to ${esc(state.clients.latest)}</button>` : ""}
      <div class="spacer"></div>
      <div class="segmented range" data-range="sys"></div>
      <button class="btn small" data-act="rename">${ICON.edit}Rename</button>
      <button class="btn small danger" data-act="forget">${ICON.trash}Remove</button>
    </div>
    <div class="detail-grid">
      <div class="panel span-3"><h3>CPU</h3><div class="big">${fmtPct(s.cpu)}</div>
        <dl class="kv"><dt>Load (1/5/15)</dt><dd>${(cpu.load || []).map((v) => fmtNum(v, 2)).join(" / ")}</dd><dt>I/O wait</dt><dd>${fmtPct(cpu.iowait, 1)}</dd><dt>Steal</dt><dd>${fmtPct(cpu.steal, 1)}</dd></dl></div>
      <div class="panel span-3"><h3>Memory</h3><div class="big">${fmtPct(mem.percent)}</div>
        <dl class="kv"><dt>Used</dt><dd>${fmtBytes(mem.used)} of ${fmtBytes(mem.total)}</dd><dt>Available</dt><dd>${fmtBytes(mem.available)}</dd>${mem.arc ? `<dt>ZFS ARC (counted as free)</dt><dd>${fmtBytes(mem.arc)}</dd>` : ""}<dt>Page cache</dt><dd>${fmtBytes(mem.cached)}</dd><dt>Swap</dt><dd>${fmtBytes(mem.swap_used)} (${fmtPct(mem.swap_percent)})</dd></dl></div>
      <div class="panel span-3"><h3>Open files</h3><div class="big">${fmtPct(s.fd_max_pct)}</div>
        <dl class="kv"><dt>Worst process</dt><dd>${esc(files.processes?.[0] ? `${files.processes[0].name} ${files.processes[0].fds}/${files.processes[0].soft}` : "–")}</dd>
        <dt>System handles</dt><dd>${files.system ? `${fmtNum(files.system.allocated)} / ${files.system.max > 1e15 ? "unlimited" : fmtNum(files.system.max)}` : "–"}</dd>
        <dt>Not readable</dt><dd>${fmtNum(files.permission_denied)} of ${fmtNum(files.scanned)} procs</dd></dl></div>
      <div class="panel span-3"><h3>${hasArc ? "ZFS ARC" : "Disk I/O"}</h3>
        ${hasArc ? `<div class="big">${fmtPct(zfs.arc.hit_rate, 1)}</div><dl class="kv"><dt>Hit rate (demand)</dt><dd>${fmtPct(zfs.arc.demand_hit_rate, 1)}</dd><dt>ARC size</dt><dd>${fmtBytes(zfs.arc.size)} of ${fmtBytes(zfs.arc.max)}</dd><dt>Reads</dt><dd>${fmtNum(zfs.arc.reads_per_s)}/s</dd></dl>`
        : `<div class="big">${fmtPct(s.io_util)}</div><dl class="kv"><dt>Busiest disk</dt><dd>${esc(st.disk_io?.[0]?.device || "–")}</dd><dt>Await</dt><dd>${fmtNum(st.disk_io?.[0]?.await_ms, 1)} ms</dd></dl>`}</div>

      <div class="panel span-6"><h3>CPU and memory</h3><div class="chart" data-chart="cpumem"></div>
        <div class="legend"><span><span class="sw" style="background:var(--series-1)"></span>CPU</span><span><span class="sw" style="background:var(--series-2)"></span>Memory</span></div></div>
      <div class="panel span-6"><h3>Availability</h3><div data-chart="avail" style="margin-top:8px"></div></div>
      <div class="panel span-4"><h3>Highest open files, % of limit</h3><div class="chart" data-chart="fd"></div></div>
      <div class="panel span-4"><h3>Busiest disk, % utilization</h3><div class="chart" data-chart="io"></div></div>
      <div class="panel span-4"><h3>${hasArc ? "ZFS ARC hit rate" : "CPU I/O wait"}</h3><div class="chart" data-chart="arc"></div></div>

      <div class="panel span-12"><h3>Open files per process</h3><div class="tbl-scroll">
        ${files.processes?.length ? `<table class="t"><thead><tr><th>Process</th><th class="num">PID</th><th>User</th><th class="num">Open</th><th class="num">Soft limit</th><th class="num">Hard limit</th><th class="num">Used</th></tr></thead><tbody>
        ${files.processes.map((p) => `<tr><td class="cmd" title="${esc(p.cmd)}"><b>${esc(p.name)}</b> <span class="faint mono">${esc(p.cmd)}</span></td><td class="num">${p.pid}</td><td>${esc(p.user)}</td>
          <td class="num">${fmtNum(p.fds)}</td><td class="num">${p.soft < 0 ? "unlimited" : fmtNum(p.soft)}</td><td class="num">${p.hard < 0 ? "unlimited" : fmtNum(p.hard)}</td>
          <td class="num">${fmtPct(p.percent, 1)}<span class="bar ${level(p.percent, 80, 95)}"><span style="width:${Math.min(100, p.percent)}%"></span></span></td></tr>`).join("")}
        </tbody></table>` : `<div class="empty">No process data.</div>`}
        ${files.permission_denied ? `<div class="faint" style="margin-top:6px;font-size:12px">${files.permission_denied} processes belong to other users and can't be read without root. Your own processes are all included.</div>` : ""}
      </div></div>

      <div class="panel span-6"><h3>Disk I/O (like iostat -x)</h3><div class="tbl-scroll">
        ${st.disk_io?.length ? `<table class="t"><thead><tr><th>Device</th><th class="num">Read</th><th class="num">Write</th><th class="num">r/s</th><th class="num">w/s</th><th class="num">await</th><th class="num">%util</th></tr></thead><tbody>
        ${st.disk_io.map((d) => `<tr><td class="mono">${esc(d.device)}</td><td class="num">${fmtRate(d.read_bps)}</td><td class="num">${fmtRate(d.write_bps)}</td><td class="num">${fmtNum(d.read_iops)}</td><td class="num">${fmtNum(d.write_iops)}</td><td class="num">${fmtNum(d.await_ms, 1)} ms</td>
          <td class="num">${fmtPct(d.util)}<span class="bar ${level(d.util, 70, 90)}"><span style="width:${Math.min(100, d.util)}%"></span></span></td></tr>`).join("")}</tbody></table>` : `<div class="empty">Waiting for a second sample.</div>`}
      </div></div>
      <div class="panel span-6"><h3>Processes doing I/O (like iotop -o)</h3><div class="tbl-scroll">
        ${st.proc_io?.length ? `<table class="t"><thead><tr><th>Process</th><th class="num">PID</th><th class="num">Read</th><th class="num">Write</th></tr></thead><tbody>
        ${st.proc_io.map((p) => `<tr><td class="cmd" title="${esc(p.cmd)}"><b>${esc(p.name)}</b> <span class="faint mono">${esc(p.cmd)}</span></td><td class="num">${p.pid}</td><td class="num">${fmtRate(p.read_bps)}</td><td class="num">${fmtRate(p.write_bps)}</td></tr>`).join("")}</tbody></table>` : `<div class="empty">No process I/O in the last interval.</div>`}
      </div></div>

      ${zfs ? `<div class="panel span-12"><h3>ZFS pools (like zpool iostat)</h3><div class="tbl-scroll">
        ${zfs.pools?.length ? `<table class="t"><thead><tr><th>Pool</th><th>Health</th><th class="num">Used</th><th class="num">Free</th><th class="num">Frag</th><th class="num">Read ops/s</th><th class="num">Write ops/s</th><th class="num">Read</th><th class="num">Write</th></tr></thead><tbody>
        ${zfs.pools.map((p) => `<tr><td class="mono">${esc(p.name)}</td><td>${p.health === "ONLINE" ? statusPill("up").replace("Up", "Online") : `<span class="pill critical">${ICON.critical}${esc(p.health)}</span>`}</td>
          <td class="num">${fmtBytes(p.alloc)} (${fmtPct(p.cap)})</td><td class="num">${fmtBytes(p.free)}</td><td class="num">${fmtPct(p.frag)}</td><td class="num">${fmtNum(p.read_ops)}</td><td class="num">${fmtNum(p.write_ops)}</td><td class="num">${fmtRate(p.read_bps)}</td><td class="num">${fmtRate(p.write_bps)}</td></tr>`).join("")}
        </tbody></table>` : `<div class="empty">zpool not available to the client.</div>`}</div></div>` : ""}

      <div class="panel span-6"><h3>Filesystems</h3>
        <table class="t"><thead><tr><th>Mount</th><th>Type</th><th class="num">Used</th><th class="num">Size</th><th class="num">Full</th></tr></thead><tbody>
        ${(st.disks || []).map((d) => `<tr><td class="mono" title="${esc(d.device)}">${esc(d.mount)}</td><td>${esc(d.fstype)}</td><td class="num">${fmtBytes(d.used)}</td><td class="num">${fmtBytes(d.total)}</td>
          <td class="num">${fmtPct(d.percent)}<span class="bar ${level(d.percent, 85, 95)}"><span style="width:${d.percent}%"></span></span></td></tr>`).join("")}</tbody></table></div>

      <div class="panel span-6"><h3>SSH connections</h3>
        <div style="display:grid;gap:6px">
        ${outE.map((e) => `<div class="dir"><span class="arrow-t">→ ${esc(nm(e.target))}</span><span class="faint mono" style="flex:1 1 0">${e.keys.map((k) => esc(k.fingerprint.slice(0, 20) + "…")).join(", ")}</span><button class="btn small danger" data-rmconn="${id}|${e.target}">Remove</button></div>`).join("")}
        ${inE.map((e) => `<div class="dir"><span class="arrow-t">← ${esc(nm(e.source))}</span><span class="faint mono" style="flex:1 1 0">${e.keys.map((k) => esc(k.fingerprint.slice(0, 20) + "…")).join(", ")}</span><button class="btn small danger" data-rmconn="${e.source}|${id}">Remove</button></div>`).join("")}
        ${!outE.length && !inE.length ? `<div class="faint">No SSH connections with other systems.</div>` : ""}
        </div>
        ${others.length ? `<div class="row" style="margin-top:10px"><span class="muted">Let this system SSH into</span><select id="addTo-${id}">${others.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join("")}</select><button class="btn small" data-addconn="${id}">${ICON.plus}Connect</button></div>` : ""}
        <h3 style="margin-top:14px">Own public keys</h3>
        ${(s.ssh?.public_keys || []).map((k) => `<div class="mono" style="font-size:12px">${esc(k.file)} · ${esc(k.type)} · ${esc(k.fingerprint)}</div>`).join("") || `<div class="faint">None in ~/.ssh</div>`}
        ${foreign.length ? `<h3 style="margin-top:14px">Other authorized keys</h3>${foreign.map((k) => `<div class="mono" style="font-size:12px">${esc(k.type)} · ${esc(k.fingerprint)} <span class="faint">${esc(k.comment)}</span></div>`).join("")}` : ""}
      </div>

      <div class="panel span-12">
        <div class="section-head"><h3 style="margin:0">Environment variables in ~/.bashrc</h3><div class="spacer"></div><button class="btn small" data-act="addenv">${ICON.plus}Add variable</button></div>
        ${s.env?.length ? `<table class="t"><thead><tr><th>Name</th><th>Value</th><th class="num">Line</th><th></th></tr></thead><tbody>
        ${s.env.map((e) => `<tr class="env-row"><td class="mono"><b>${esc(e.name)}</b></td>
          <td class="val mono">${isSecret(e.name) ? `<span class="secret" data-reveal="${esc(e.value)}" title="Click to reveal">••••••••</span>` : esc(e.value)}</td>
          <td class="num faint">${e.line}</td>
          <td class="actions"><button class="btn small" data-editenv="${esc(e.name)}">${ICON.edit}Edit</button> <button class="btn small danger" data-delenv="${esc(e.name)}">${ICON.trash}</button></td></tr>`).join("")}</tbody></table>`
        : `<div class="empty">No exported variables found in ~/.bashrc.</div>`}
      </div>

      ${cmds.commands.length ? `<div class="panel span-12"><h3>Recent changes</h3><table class="t"><tbody>
        ${cmds.commands.map((c) => `<tr><td class="faint" style="white-space:nowrap">${fmtTime(c.created, true)}</td><td>${describeCmd(c)}</td><td class="cmd-status">${cmdStatus(c)}</td><td class="faint">${esc(c.result || "")}</td></tr>`).join("")}
      </tbody></table></div>` : ""}
    </div>`;

  rangeControl($('[data-range="sys"]', el), state.sysHours, (h) => { state.sysHours = h; state.open.forEach(renderDetail); });
  lineChart($('[data-chart="cpumem"]', el), { start: hist.start, end: hist.end, gap,
    series: [{ name: "CPU", color: css("--series-1"), points: pts("cpu") }, { name: "Memory", color: css("--series-2"), points: pts("mem") }] });
  lineChart($('[data-chart="fd"]', el), { start: hist.start, end: hist.end, gap, height: 120, series: [{ name: "Open files", color: css("--series-1"), points: pts("fd_pct") }] });
  lineChart($('[data-chart="io"]', el), { start: hist.start, end: hist.end, gap, height: 120, series: [{ name: "Disk util", color: css("--series-1"), points: pts("io_util") }] });
  lineChart($('[data-chart="arc"]', el), { start: hist.start, end: hist.end, gap, height: 120,
    series: [hasArc ? { name: "ARC hit rate", color: css("--series-1"), points: pts("arc_hit") } : { name: "I/O wait", color: css("--series-1"), points: pts("iowait") }] });
  availChart($('[data-chart="avail"]', el), avail, { names: false });

  $$("[data-reveal]", el).forEach((x) => x.addEventListener("click", () => { x.textContent = x.dataset.reveal; x.classList.remove("secret"); }));
  $$("[data-editenv]", el).forEach((b) => b.addEventListener("click", () => envDialog([id], s.env.find((e) => e.name === b.dataset.editenv))));
  $$("[data-delenv]", el).forEach((b) => b.addEventListener("click", async () => {
    if (await confirmDialog(`Delete ${b.dataset.delenv}?`, `The <span class="mono">export ${esc(b.dataset.delenv)}=…</span> line is removed from ~/.bashrc on ${esc(s.name)}. A backup is kept as ~/.bashrc.syshealth.bak.`, "Delete"))
      envSubmit({ systems: [id], action: "delete", name: b.dataset.delenv });
  }));
  $('[data-act="addenv"]', el).addEventListener("click", () => envDialog([id], null));
  $('[data-act="rename"]', el).addEventListener("click", () => renameDialog(s));
  $('[data-act="update"]', el)?.addEventListener("click", () => updateDialog([id]));
  $('[data-act="forget"]', el).addEventListener("click", async () => {
    if (await confirmDialog(`Remove ${s.name}?`, "This deletes its history from the dashboard. If its client is still running, it shows up again with the next heartbeat.", "Remove")) {
      await api("DELETE", `/api/systems/${id}`); state.open.delete(id); refresh();
    }
  });
  $$("[data-rmconn]", el).forEach((b) => b.addEventListener("click", () => { const [a, c] = b.dataset.rmconn.split("|"); graph.edgeDialog(a, c); }));
  $("[data-addconn]", el)?.addEventListener("click", () => connectSystems(id, $(`#addTo-${id}`, el).value));
}

// ========================================================= client updates
const vt = (v) => (v || "").split(/\D+/).filter(Boolean).slice(0, 3).map(Number);
function vcmp(a, b) {
  const x = vt(a), y = vt(b);
  for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; }
  return 0;
}
const outdated = (s) => !!(state.clients?.latest && s.client_version && vcmp(s.client_version, state.clients.latest) < 0);
const canSelfUpdate = (s) => vcmp(s.client_version, state.clients?.self_update_since || "0.1.2") >= 0;
function renderUpdateButton() {
  const n = state.systems.filter(outdated).length;
  const b = $("#updClients");
  b.hidden = !n;
  b.textContent = `Update clients (${n} outdated)`;
}
function updateDialog(ids) {
  const list = state.systems.filter((s) => ids.includes(s.id));
  const latest = state.clients?.latest;
  const what = (s) => !outdated(s) ? `<span class="faint">up to date</span>`
    : canSelfUpdate(s) ? (s.status === "up" ? "<b>will update</b>" : "<b>updates when it's back up</b>")
    : `<span style="color:var(--warning-text)">too old, re-run the install command once</span>`;
  const n = list.filter((s) => outdated(s) && canSelfUpdate(s)).length;
  dlg.open(`<h2>Update clients to ${esc(latest || "?")}</h2>
    <div class="muted">Each client upgrades itself and restarts within a few seconds. Settings, keys and history stay as they are.</div>
    <div class="body"><div class="preview">${list.map((s) => `<div class="r"><span>${esc(s.name)} <span class="faint">${esc(s.client_version || "?")}</span></span><span>${what(s)}</span></div>`).join("")}</div></div>
    <div class="foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="updGo" ${n ? "" : "disabled"}>Update ${n} client${n === 1 ? "" : "s"}</button></div>`,
  (root) => $("#updGo", root).addEventListener("click", async () => {
    dlg.close();
    try {
      const r = await api("POST", "/api/clients/update", { systems: ids });
      const q = r.results.filter((x) => x.result === "queued").length;
      toast(`Updating ${q} client${q === 1 ? "" : "s"} to ${r.latest}.`);
    } catch (e) { toast(e.message, "error"); }
    refreshNow(); setTimeout(refreshNow, 15000); setTimeout(refreshNow, 45000);
  }));
}

function describeCmd(c) {
  const p = c.payload || {};
  switch (c.kind) {
    case "env_set": return `Set <span class="mono">${esc(p.name)}</span>`;
    case "env_delete": return `Delete <span class="mono">${esc(p.name)}</span>`;
    case "ssh_keygen": return `Generate SSH key`;
    case "self_update": return `Update client to ${esc(p.version)}`;
    case "agent_launch": return `Start ${esc(AGENT_INFO[p.kind]?.label || p.kind)} in <span class="mono">${esc(p.name)}</span>`;
    case "agent_stop": return `Stop <span class="mono">${esc(p.name)}</span>`;
    case "slurm_refresh": return `Refresh Slurm data`;
    case "env_rename": return `Rename <span class="mono">${esc(p.name)}</span> to <span class="mono">${esc(p.new_name)}</span>`;
    case "authorized_key_add": return `Authorize key from ${esc(graph.name(p.source))}`;
    case "authorized_key_remove": return `Remove key of ${esc(graph.name(p.source))}`;
    default: return esc(c.kind);
  }
}
function cmdStatus(c) {
  if (c.status === "done") return `<span class="pill up">${ICON.up}Applied</span>`;
  if (c.status === "failed") return `<span class="pill critical">${ICON.critical}Failed</span>`;
  return `<span class="pill pending">${ICON.pending}${c.status === "sent" ? "Sent" : "Waiting"}</span>`;
}

function renameDialog(s) {
  dlg.open(`<h2>Rename ${esc(s.name)}</h2><div class="body"><label class="field">Display name<input type="text" id="dn" value="${esc(s.display_name || "")}" placeholder="${esc(s.hostname)}"></label>
    <div class="faint">Leave empty to use the hostname.</div></div>
    <div class="foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="dnOk">Save</button></div>`,
  (root) => $("#dnOk", root).addEventListener("click", async () => {
    await api("PATCH", `/api/systems/${s.id}`, { display_name: $("#dn", root).value }); dlg.close(); refresh();
  }));
}

/** Add / edit a variable on one or many systems. */
async function envDialog(ids, existing, mode = "set") {
  // make sure we know each selected system's variables for the preview
  await Promise.all(ids.filter((i) => !state.details.has(i)).map(async (i) => state.details.set(i, await api("GET", `/api/systems/${i}`))));
  const names = (i) => state.details.get(i)?.name || i;
  const envOf = (i) => Object.fromEntries((state.details.get(i)?.env || []).map((e) => [e.name, e.value]));
  const single = ids.length === 1;
  const del = mode === "delete";
  const title = del ? `Delete a variable on ${ids.length} system${ids.length > 1 ? "s" : ""}`
    : existing ? `Edit ${existing.name}` : single ? `Add a variable to ${names(ids[0])}` : `Set a variable on ${ids.length} systems`;
  dlg.open(`<h2>${esc(title)}</h2>
    <div class="muted">${del ? "Systems that don't have it are left alone." : single ? "Written as an <span class=\"mono\">export</span> line in ~/.bashrc." : "Updated where it already exists, added at the end of ~/.bashrc where it doesn't."}</div>
    <div class="body">
      <label class="field">Name<input type="text" id="envName" class="mono" value="${esc(existing?.name || "")}" placeholder="MY_VARIABLE" autocomplete="off" spellcheck="false"></label>
      ${del ? "" : `<label class="field">Value<input type="text" id="envVal" class="mono" value="${esc(existing?.value || "")}" autocomplete="off" spellcheck="false"></label>
      <div class="faint" style="font-size:12px">Written in double quotes, so <span class="mono">$HOME</span> and <span class="mono">$PATH</span> still expand. New shells pick it up; running processes keep their old environment.</div>`}
      ${single && !existing && !del ? "" : `<div class="preview" id="envPreview"></div>`}
    </div>
    <div class="foot"><button class="btn" data-close>Cancel</button><button class="btn ${del ? "danger solid" : "primary"}" id="envOk">${del ? "Delete" : existing ? "Save" : single ? "Add" : "Apply"}</button></div>`,
  (root) => {
    const nameIn = $("#envName", root), valIn = $("#envVal", root), prev = $("#envPreview", root);
    const update = () => {
      if (!prev) return;
      const n = nameIn.value.trim();
      if (!n) { prev.innerHTML = `<span class="faint">Enter a name to see what changes.</span>`; return; }
      prev.innerHTML = ids.map((i) => {
        const env = envOf(i);
        let what;
        if (del) what = n in env ? "<b>delete</b>" : `<span class="faint">not set, skip</span>`;
        else if (existing && n !== existing.name) what = n in env ? "<b>rename, replaces existing</b>" : "<b>rename</b>";
        else what = n in env ? (env[n] === valIn.value ? `<span class="faint">unchanged</span>` : "<b>update</b>") : "<b>add</b>";
        return `<div class="r"><span>${esc(names(i))}</span><span>${what}</span></div>`;
      }).join("");
    };
    nameIn.addEventListener("input", update); valIn?.addEventListener("input", update); update();
    const submit = () => {
      const n = nameIn.value.trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) { toast("Names use letters, digits and _ and can't start with a digit.", "error"); return; }
      if (del) envSubmit({ systems: ids, action: "delete", name: n });
      else if (existing && n !== existing.name) envSubmit({ systems: ids, action: "rename", name: existing.name, new_name: n, value: valIn.value });
      else envSubmit({ systems: ids, action: "set", name: n, value: valIn.value });
      dlg.close();
    };
    $("#envOk", root).addEventListener("click", submit);
    root.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.tagName === "INPUT") submit(); });
  });
}
async function envSubmit(body) {
  try {
    const r = await api("POST", "/api/env", body);
    const counts = {};
    r.results.forEach((x) => { counts[x.result] = (counts[x.result] || 0) + 1; });
    const parts = Object.entries(counts).map(([k, v]) => `${k} on ${v}`);
    toast(`${body.name}: ${parts.join(", ")}. Applies within seconds on systems that are up.`);
  } catch (e) { toast(e.message, "error"); }
  setTimeout(refreshNow, 1500); setTimeout(refreshNow, 6000);
  refresh();
}

// ================================================================ progress
// ftst progress bars. SysHealth itself is the ftst
// server: clients report here with FTST_API = the session key. Polled every 2 s only while this tab is shown
// and the browser tab is visible; nothing animates between polls.
const FTST_POLL_MS = 2000;
const ftst = {
  data: null, fetchedAt: 0, timer: null, busy: false, failures: 0,
  selected: null,
  filter: localStorage.getItem("syshealth.ftstFilter") || "active",
  runEls: new Map(),
};
const isActiveRun = (r) => r.status === "running" || r.status === "idle";

function ftstNum(x, scale, divisor) {
  if (x == null || !isFinite(x)) return "?";
  if (scale) {
    const units = ["", "k", "M", "G", "T", "P", "E", "Z"]; divisor = divisor || 1000;
    for (const u of units) {
      if (Math.abs(x) < 999.5) return (Math.abs(x) < 9.995 ? x.toFixed(2) : Math.abs(x) < 99.95 ? x.toFixed(1) : x.toFixed(0)) + u;
      x /= divisor;
    }
    return x.toFixed(1) + "Y";
  }
  return Number.isInteger(x) ? x.toLocaleString() : (Math.round(x * 100) / 100).toLocaleString();
}
function ftstClock(s) {
  if (s == null || !isFinite(s) || s < 0) return "?";
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  const mm = String(m).padStart(2, "0"), ss = String(sec).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
function runTitle(run) {
  if (run.name) return run.name;
  const parts = (run.argv || "").trim().split(/\s+/);
  let first = parts[0];
  if (!first) return "python";
  if (/(^|\/)python[\d.]*$/.test(first) && parts[1]) first = parts[1] === "-m" && parts[2] ? parts[2] : parts[1];
  return first.split("/").pop() || run.argv;
}
const RUN_PILL = { running: "update", idle: "pending", finished: "up", stopped: "warning", lost: "critical" };

function barHTML(bar, run, now) {
  const total = bar.total, n = bar.n || 0;
  const known = total != null && total > 0;
  const frac = known ? Math.max(0, Math.min(1, n / total)) : null;
  const live = !bar.closed && isActiveRun(run);
  const done = bar.closed && (!known || n >= total);
  const cls = `pbar${live ? " live" : ""}${done ? " done" : ""}${!live && !done ? " halted" : ""}${known ? "" : " indeterminate"}${bar.position > 0 ? " child" : ""}`;
  const unit = bar.unit || "it", scale = bar.unit_scale, div = bar.unit_divisor;
  let elapsed = bar.elapsed || 0;
  if (live && bar.updated) elapsed += Math.max(0, now - bar.updated);
  const meta = [`<b>${ftstNum(n, scale, div)}${known ? " / " + ftstNum(total, scale, div) : ""}${scale ? "" : " "}${esc(unit)}</b>`];
  const rate = bar.rate;
  if (rate != null && isFinite(rate) && rate > 0) {
    meta.push(rate >= 1 ? `${ftstNum(rate, true, div).replace(/\.00(?=\D|$)/, "")}${scale ? "" : " "}${esc(unit)}/s` : `${ftstNum(1 / rate, false)} s/${esc(unit)}`);
  }
  meta.push(`elapsed <b>${ftstClock(elapsed)}</b>`);
  if (live && known && rate > 0) meta.push(`eta <b>${ftstClock((total - n) / rate)}</b>`);
  const chips = (bar.postfix || "").split(/,\s*/).filter(Boolean).map((p) => {
    const eq = p.indexOf("=");
    return `<span class="chip" title="${esc(p)}">${eq > 0 ? `${esc(p.slice(0, eq))} <b>${esc(p.slice(eq + 1))}</b>` : esc(p)}</span>`;
  }).join("");
  return `<div class="${cls}">
    <div class="pbar-top"><span class="desc" title="${esc(bar.desc || "")}">${esc(bar.desc || (bar.position > 0 ? "sub-task" : "progress"))}</span>
      <span class="pct">${known ? (frac * 100).toFixed(frac < 0.1 ? 1 : 0) + "%" : live ? "…" : ""}</span></div>
    <div class="bar"><span style="width:${known ? (frac * 100).toFixed(2) : 100}%"></span></div>
    <div class="pbar-meta">${meta.map((m) => `<span>${m}</span>`).join("")}</div>
    ${chips ? `<div class="chips">${chips}</div>` : ""}
  </div>`;
}

function runHTML(run, now, sysName) {
  let bars = run.bars.filter((b) => !(b.closed && b.leave === false));
  if (!bars.length && run.bars.length) bars = run.bars.slice(-1);
  const hidden = run.bars.length - bars.length;
  const started = run.started || run.first_seen;
  return `<div class="run-head">
      <div class="run-title"><b title="${esc(run.argv || "")}">${esc(runTitle(run))}</b>
        <small>${esc(sysName || run.host)} · pid <span class="mono">${esc(run.pid ?? "?")}</span> · started ${started ? agoCoarse(started) : "?"}${run.status === "lost" ? ` · last seen ${agoCoarse(run.last_seen)}` : ""}</small></div>
      <span class="pill ${RUN_PILL[run.status] || ""}">${esc(run.status)}</span>
      ${run.status === "running" ? "" : `<button class="btn icon small" data-del-run="${esc(run.id)}" title="Remove this run" aria-label="Remove this run">${ICON.trash}</button>`}
    </div>
    <div class="pbars">${bars.map((b) => barHTML(b, run, now)).join("")}</div>
    ${hidden > 0 ? `<div class="faint" style="font-size:12px;margin-top:6px">+ ${hidden} finished temporary bar${hidden === 1 ? "" : "s"}</div>` : ""}`;
}

function ftstSupportPill(f) {
  if (f.ok) return `<span class="pill up">${ICON.up}FTST ready</span>`;
  if (!f.missing.length && f.host_ok === false) return `<span class="pill warning">${ICON.warning}Other FTST server</span>`;
  if (!f.missing.length && f.key_ok === false) return `<span class="pill warning">${ICON.warning}Other FTST key</span>`;
  return `<span class="pill down">${ICON.down}No FTST</span>`;
}
function ftstSupportDetail(f) {
  if (f.ok) return `reports here`;
  const parts = [];
  if (f.missing.length) parts.push(`missing ${f.missing.map((m) => `<span class="mono">${m}</span>`).join(", ")}`);
  if (f.host_ok === false) parts.push(`reports to <span class="mono">${esc(f.host)}</span>, not here`);
  if (f.key_ok === false) parts.push(`<span class="mono">FTST_API</span> is not this session's key`);
  return parts.join("; ");
}

function renderProgress() {
  const d = ftst.data;
  if (!d) { setHTML($("#ftstRuns"), `<div class="empty">Loading…</div>`); return; }
  const now = d.now + (Date.now() - ftst.fetchedAt) / 1000;
  const sysById = new Map(d.systems.map((s) => [s.id, s]));
  if (ftst.selected && !sysById.has(ftst.selected)) ftst.selected = null;
  const sel = ftst.selected ? sysById.get(ftst.selected) : null;

  // toolbar
  const ready = d.systems.filter((s) => s.ftst.ok).length;
  $("#ftstSupport").textContent = d.systems.length ? `${ready} of ${d.systems.length} systems have FTST support` : "";
  $("#ftstTitle").textContent = sel ? `Progress on ${sel.name}` : "Progress";
  $("#ftstShowAll").hidden = !sel;

  // runs
  const root = $("#ftstRuns");
  {
    let runs = d.runs;
    if (sel) runs = runs.filter((r) => r.system_id === sel.id);
    const shown = ftst.filter === "active" ? runs.filter(isActiveRun) : runs;
    if (!shown.length) {
      ftst.runEls.clear();
      const why = runs.length ? "Nothing running right now. Switch to All to see finished runs."
        : sel ? (sel.ftst.ok ? `No progress bars from ${esc(sel.name)} yet. Use <span class="mono">from ftst import tqdm</span> in your code.`
          : `${esc(sel.name)} has no FTST support yet: ${ftstSupportDetail(sel.ftst)}.`)
        : `No progress bars yet. Set the FTST variables on your systems and use <span class="mono">from ftst import tqdm</span> instead of tqdm.`;
      setHTML(root, `<div class="empty">${why}</div>`);
    } else {
      if (root.__html) { root.innerHTML = ""; root.__html = null; }
      const ids = new Set(shown.map((r) => r.id));
      for (const [id, el] of ftst.runEls) if (!ids.has(id)) { el.remove(); ftst.runEls.delete(id); }
      shown.forEach((run, i) => {
        let el = ftst.runEls.get(run.id);
        if (!el) { el = document.createElement("div"); el.className = "run"; ftst.runEls.set(run.id, el); }
        setHTML(el, runHTML(run, now, sysById.get(run.system_id)?.name));
        if (root.children[i] !== el) root.insertBefore(el, root.children[i] || null);
      });
    }
  }

  // systems, split by FTST support
  const card = (s) => {
    const runs = (d.runs || []).filter((r) => r.system_id === s.id);
    const active = runs.filter(isActiveRun);
    const bars = active.flatMap((r) => r.bars.filter((b) => !b.closed && b.total > 0));
    const avg = bars.length ? bars.reduce((a, b) => a + Math.min(1, b.n / b.total), 0) / bars.length * 100 : null;
    return `<div class="glass sys-card ftst-card ${s.status}${s.id === ftst.selected ? " selected" : ""}" data-id="${s.id}">
      <div class="head"><span class="name" title="${esc(s.hostname)}">${esc(s.name)}</span><div class="spacer"></div>${ftstSupportPill(s.ftst)}</div>
      <div class="faint" style="font-size:12px;min-height:16px">${ftstSupportDetail(s.ftst)}</div>
      ${avg != null ? meter("Avg", avg, 101, 101) : ""}
      <div class="meta"><span>${active.length ? `${active.length} run${active.length === 1 ? "" : "s"} active` : runs.length ? `${runs.length} finished run${runs.length === 1 ? "" : "s"}` : "no runs"}</span>${statusPill(s.status)}</div>
    </div>`;
  };
  const yes = d.systems.filter((s) => s.ftst.ok), no = d.systems.filter((s) => !s.ftst.ok);
  const group = (title, list, hint) => list.length ? `<div class="section-head" style="margin: 22px 4px 12px"><h2>${title}</h2><span class="muted">${list.length}</span>${hint ? `<span class="faint" style="font-size:12.5px">${hint}</span>` : ""}</div>
    <div class="sys-cards">${list.map(card).join("")}</div>` : "";
  setHTML($("#ftstSystems"), d.systems.length
    ? group("Systems without FTST support", no, "Use “Set FTST variables…” to configure them.") + group("Systems with FTST support", yes, "Click a system to see its progress bars.")
    : `<div class="glass card empty" style="margin-top:16px">No systems have reported yet.</div>`);
}

async function pollProgress() {
  clearTimeout(ftst.timer); ftst.timer = null;
  if (state.view !== "progress" || document.hidden || !session.key) return;
  if (!ftst.busy) {
    ftst.busy = true;
    try {
      ftst.data = await api("GET", "/api/ftst");
      ftst.fetchedAt = Date.now(); ftst.failures = 0;
      if (!dlg.isOpen) renderProgress();
    } catch (e) {
      ftst.failures++;
    } finally { ftst.busy = false; }
  }
  if (state.view === "progress" && !document.hidden) {
    const delay = ftst.failures ? Math.min(30000, FTST_POLL_MS * 2 ** ftst.failures) : FTST_POLL_MS;
    ftst.timer = setTimeout(pollProgress, delay);
  }
}

function selectFtstSystem(id) {
  ftst.selected = ftst.selected === id ? null : id;
  renderProgress();
  if (ftst.selected) $("#view-progress").scrollIntoView({ behavior: "smooth", block: "start" });
}

function propagateDialog() {
  const d = ftst.data;
  if (!d) return;
  const def = d.defaults || {};
  const all = d.systems, without = all.filter((s) => !s.ftst.ok);
  let target = without.length && without.length < all.length ? "missing" : "all";
  dlg.open(`<h2>Set FTST variables</h2>
    <div class="muted">Writes <span class="mono">FTST_HOST</span>, <span class="mono">FTST_USER</span>, <span class="mono">FTST_PASSWORD</span> and <span class="mono">FTST_API</span> as exports into ~/.bashrc. They point ftst at this server with this session's API key, so the bars show up here.</div>
    <div class="body">
      <label class="field">FTST host<input type="text" id="fHost" class="mono" value="${esc(location.origin)}" placeholder="${esc(location.origin)}" autocomplete="off" spellcheck="false"></label>
      <div class="row" style="align-items:end">
        <label class="field" style="flex:1">User<input type="text" id="fUser" class="mono" value="${esc(def.user || "")}" autocomplete="off" spellcheck="false"></label>
        <label class="field" style="flex:1">Password<input type="password" id="fPass" class="mono" value="${esc(def.password || "")}" autocomplete="new-password"></label>
        <button class="btn small" type="button" id="fShow" style="margin-bottom:4px">Show</button>
      </div>
      <div class="faint" style="font-size:12px">User and password are the Caddy basic auth login of this server${def.user ? ", prefilled from the systems' SYSHEALTH_USER / SYSHEALTH_PASSWORD" : ""}.</div>
      <div class="segmented" id="fTarget"><span class="lens"></span>
        <button data-t="all" aria-selected="${target === "all"}">All ${all.length} systems</button>
        <button data-t="missing" aria-selected="${target === "missing"}" ${without.length ? "" : "disabled"}>Only the ${without.length} without FTST</button>
      </div>
      <div class="preview" id="fPreview"></div>
    </div>
    <div class="foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="fOk">Apply</button></div>`,
  (root) => {
    const list = () => (target === "all" ? all : without);
    const update = () => {
      const l = list();
      $("#fPreview", root).innerHTML = l.length ? l.map((s) => `<div class="r"><span>${esc(s.name)}</span><span>${s.ftst.missing.length === 4 ? "<b>add</b>" : s.ftst.missing.length ? "<b>complete</b>" : "<b>update</b>"}${s.status === "down" ? ` <span class="faint">when it's back up</span>` : ""}</span></div>`).join("")
        : `<span class="faint">No systems.</span>`;
      $("#fOk", root).textContent = `Apply to ${l.length} system${l.length === 1 ? "" : "s"}`;
      $("#fOk", root).disabled = !l.length;
    };
    setupSegmented($("#fTarget", root), (b) => { target = b.dataset.t; update(); });
    $("#fShow", root).addEventListener("click", (e) => {
      const p = $("#fPass", root); const show = p.type === "password";
      p.type = show ? "text" : "password"; e.target.textContent = show ? "Hide" : "Show";
    });
    update();
    const submit = async () => {
      const host = $("#fHost", root).value.trim(), user = $("#fUser", root).value.trim(), password = $("#fPass", root).value;
      if (!host || !user || !password) { toast("Host, user and password are all needed.", "error"); return; }
      dlg.close();
      try {
        const r = await api("POST", "/api/ftst/propagate", { systems: list().map((s) => s.id), host, user, password });
        const changed = r.results.filter((x) => x.changed.length).length;
        toast(changed ? `FTST variables set on ${changed} system${changed === 1 ? "" : "s"}. Applies within seconds on systems that are up; new shells pick them up.`
          : "All selected systems already had these values.");
      } catch (e) { toast(e.message, "error"); }
      setTimeout(pollProgress, 1500); setTimeout(pollProgress, 6000); setTimeout(pollProgress, 20000);
    };
    $("#fOk", root).addEventListener("click", submit);
    root.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.tagName === "INPUT") submit(); });
  });
}

function initProgress() {
  setupSegmented($("#ftstFilter"), (b) => {
    ftst.filter = b.dataset.f; localStorage.setItem("syshealth.ftstFilter", ftst.filter); renderProgress();
  });
  $$("#ftstFilter button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.f === ftst.filter)));
  $("#ftstShowAll").addEventListener("click", () => selectFtstSystem(null));
  $("#ftstPropagate").addEventListener("click", propagateDialog);
  $("#ftstClear").addEventListener("click", async () => {
    try {
      const r = await api("DELETE", "/api/ftst/runs");
      toast(r.deleted ? `Removed ${r.deleted} run${r.deleted === 1 ? "" : "s"}.` : "Nothing to clear.");
    } catch (e) { toast(e.message, "error"); }
    pollProgress();
  });
  $("#ftstSystems").addEventListener("click", (e) => {
    const c = e.target.closest(".ftst-card");
    if (c) selectFtstSystem(c.dataset.id);
  });
  $("#ftstRuns").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-del-run]");
    if (!b) return;
    try { await api("DELETE", `/api/ftst/runs/${encodeURIComponent(b.dataset.delRun)}`); } catch (err) { toast(err.message, "error"); }
    pollProgress();
  });
}

// ================================================================== agents
// Coding agents in tmux sessions on the systems. The list polls every 4 s only
// while this tab (or the new-agent wizard) is open and the browser tab is
// visible. A terminal view polls its screen every 0.7 s only while it is open.
const AGENTS_POLL_MS = 4000;
const AGENT_INFO = {
  claude: { label: "Claude Code", short: "Claude", what: "Runs claude remote-control, so you can drive it from claude.ai/code or the Claude app." },
  opencode: { label: "opencode", short: "opencode", what: "Runs the opencode terminal UI. Watch and type here, or attach over SSH." },
  shell: { label: "Shell", short: "Shell", what: "" },
  install_claude: { label: "Claude Code install", short: "Install" },
  login_claude: { label: "Claude Code sign-in", short: "Sign-in" },
  install_opencode: { label: "opencode install", short: "Install" },
  tmux: { label: "tmux", short: "tmux" },
};
const agents = {
  data: null, timer: null, busy: false, failures: 0, seenCmds: new Set(), firstLoad: true,
  showAll: localStorage.getItem("syshealth.agentsAll") === "1",
  last: JSON.parse(localStorage.getItem("syshealth.agentLast") || "{}"),
};
const CLAUDE_URL = /https:\/\/claude\.ai\/code[^\s'"<>|│]*/g;
const PROMPT = /\((?:y\/n|Y\/n|y\/N)\)|\[(?:y\/N|Y\/n|y\/n)\]/i;

function linkify(text) {
  return esc(text).replace(/https?:\/\/[^\s<>"'|│]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
}

/** What a system still needs before it can run an agent of this kind ("" when ready). */
function agentNeeds(s, kind) {
  if (!s.supported) return { block: `client ${s.client_version || "?"} is too old; update it to ${agents.data?.since || "0.2.0"} first`, short: "Client too old" };
  if (s.status !== "up") return { block: "the system is down", short: "Down" };
  const t = s.tools || {};
  if (!t.at) return { checking: true, short: "Checking…" };
  const steps = [];
  if (!t.tmux) steps.push({ id: "tmux", text: "tmux is not installed. Install it with your package manager (for example <span class=\"mono\">sudo apt install tmux</span>), then check again.", manual: true });
  if (kind === "claude") {
    if (!t.claude) steps.push({ id: "install_claude", text: "Install Claude Code (the official installer, into ~/.local/bin, no sudo)", action: "Install" });
    else if (!t.claude.logged_in || t.claude.auth_method !== "claude.ai") {
      steps.push({ id: "login_claude", action: "Sign in",
        text: t.claude.logged_in ? `Claude Code is signed in with ${esc(t.claude.auth_method)}; Remote Control needs a claude.ai account. Sign in with one.`
          : "Sign in to Claude Code with your claude.ai account. Open the link it shows, then paste the code back into the terminal." });
    }
  } else if (kind === "opencode") {
    if (!t.opencode) steps.push({ id: "install_opencode", text: "Install opencode (the official installer, into ~/.opencode/bin, no sudo)", action: "Install" });
  }
  return { steps, short: steps.length ? (steps[0].manual ? "Needs tmux" : steps[0].action === "Sign in" ? "Needs sign-in" : "Needs install") : "Ready" };
}

function agentState(sess) {
  if (sess.kind === "tmux") return sess.attached ? `<span class="pill up">${ICON.up}Attached</span>` : `<span class="pill pending">tmux</span>`;
  if (sess.state === "exited") return `<span class="pill down">${ICON.down}Exited</span>`;
  if (sess.needs_input) return `<span class="pill warning">${ICON.warning}Waiting for you</span>`;
  return `<span class="pill up">${ICON.up}Running</span>`;
}

function renderAgents() {
  const d = agents.data;
  const root = $("#agentList");
  if (!d) { setHTML(root, `<div class="empty">Loading…</div>`); return; }
  const rows = [];
  let running = 0;
  for (const s of d.systems) {
    for (const c of s.commands) {
      if (c.kind !== "agent_launch") continue;
      if (c.status === "pending" || c.status === "sent") {
        rows.push(`<div class="agent-row"><div class="agent-kind ${esc(c.agent)}">${esc(AGENT_INFO[c.agent]?.short || c.agent)}</div>
          <div class="agent-main"><b>${esc(c.name)}</b><small>${esc(s.name)} · starting…</small></div><span class="pill pending">${ICON.pending}${s.status === "up" ? "Starting" : "Waiting for system"}</span><div></div></div>`);
      } else if (c.status === "failed") {
        rows.push(`<div class="agent-row failed"><div class="agent-kind ${esc(c.agent)}">${esc(AGENT_INFO[c.agent]?.short || c.agent)}</div>
          <div class="agent-main"><b>${esc(c.name)}</b><small>${esc(s.name)} · ${esc(c.result || "failed")}</small></div><span class="pill critical">${ICON.critical}Didn't start</span><div></div></div>`);
      }
    }
    for (const a of s.sessions) {
      if (a.kind === "tmux" && !agents.showAll) continue;
      if (a.kind !== "tmux" && a.state !== "exited") running++;
      const info = AGENT_INFO[a.kind] || { short: a.kind };
      const dir = (a.dir || "").replace(s.home || "\u0000", "~");
      rows.push(`<div class="agent-row" data-sys="${esc(s.id)}" data-name="${esc(a.name)}">
        <div class="agent-kind ${esc(a.kind)}">${esc(info.short)}</div>
        <div class="agent-main"><b>${esc(a.name)}</b><small>${esc(s.name)} · <span class="mono">${esc(dir)}</span> · started ${agoCoarse(a.created)}</small></div>
        ${agentState(a)}
        <div class="agent-actions">
          ${a.url ? `<a class="btn small" href="${esc(a.url)}" target="_blank" rel="noopener" title="Open this Remote Control session at claude.ai/code">Open in Claude</a>` : ""}
          <button class="btn small" data-term title="Watch the screen and type into it">Terminal</button>
          <button class="btn icon small danger" data-stop title="Stop: ends the tmux session" aria-label="Stop">${ICON.trash}</button>
        </div></div>`);
    }
  }
  const nSys = d.systems.filter((s) => s.sessions.some((a) => a.kind !== "tmux")).length;
  $("#agentsSummary").textContent = running ? `${running} agent${running === 1 ? "" : "s"} on ${nSys} system${nSys === 1 ? "" : "s"}` : "";
  setHTML(root, rows.length ? rows.join("") : `<div class="empty">${d.systems.length ? "No agents yet. Start one with “New agent”: it runs in a tmux session, so it keeps going when you close this page." : "No systems have reported yet."}</div>`);
}

async function pollAgents() {
  clearTimeout(agents.timer); agents.timer = null;
  const wanted = (state.view === "agents" || wizard.open) && !document.hidden && session.key;
  if (!wanted) return;
  if (!agents.busy) {
    agents.busy = true;
    try {
      agents.data = await api("GET", "/api/agents");
      agents.failures = 0;
      // tell about launches that failed since the last look
      for (const s of agents.data.systems) for (const c of s.commands) {
        if (agents.seenCmds.has(c.id) || c.status === "pending" || c.status === "sent") continue;
        agents.seenCmds.add(c.id);
        if (!agents.firstLoad && c.status === "failed") toast(`${s.name}: ${c.result}`, "error");
      }
      agents.firstLoad = false;
      if (state.view === "agents" && !dlg.isOpen) renderAgents();
      if (wizard.open) wizard.render();
    } catch (e) {
      agents.failures++;
    } finally { agents.busy = false; }
  }
  agents.timer = setTimeout(pollAgents, agents.failures ? Math.min(30000, AGENTS_POLL_MS * 2 ** agents.failures) : wizard.open ? 1500 : AGENTS_POLL_MS);
}

// ---------------------------------------------------------------- terminal
/** A live view of one tmux session: polls its screen, sends what you type. */
class Term {
  constructor(el, sys, name, { onGone } = {}) {
    Object.assign(this, { el, sys, name, onGone, timer: null, stopped: false, text: null, queue: [], flushT: null, live: false, gone: false });
    el.innerHTML = `<div class="term-wrap"><pre class="term" tabindex="0" aria-label="Terminal ${esc(name)}"><span class="faint">Connecting…</span></pre>
      <div class="term-status"><span class="term-live"></span><span class="term-hint">Click the screen to type into it.</span><div class="spacer"></div><span class="term-link"></span></div></div>
      <div class="term-keys">
        <span class="term-yn" hidden><button class="btn small primary" data-k='[{"text":"y"},{"key":"Enter"}]'>Yes (y)</button><button class="btn small" data-k='[{"text":"n"},{"key":"Enter"}]'>No (n)</button></span>
        <button class="btn small" data-k='[{"key":"Enter"}]'>Enter</button><button class="btn small" data-k='[{"key":"Escape"}]'>Esc</button>
        <button class="btn small" data-k='[{"key":"C-c"}]'>Ctrl-C</button><button class="btn small" data-k='[{"key":"Tab"}]'>Tab</button>
        <button class="btn small" data-k='[{"key":"Up"}]'>↑</button><button class="btn small" data-k='[{"key":"Down"}]'>↓</button>
        <form class="term-send"><input type="text" placeholder="Text to send" autocomplete="off" spellcheck="false"><button class="btn small" type="submit">Send ⏎</button></form>
      </div>`;
    this.pre = $(".term", el);
    this.pre.addEventListener("keydown", (e) => this.onKey(e));
    this.pre.addEventListener("paste", (e) => { e.preventDefault(); const t = e.clipboardData.getData("text"); if (t) this.send([{ text: t }]); });
    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-k]");
      if (b) { this.send(JSON.parse(b.dataset.k)); this.pre.focus(); }
    });
    $(".term-send", el).addEventListener("submit", (e) => {
      e.preventDefault();
      const i = $("input", e.target);
      const keys = i.value ? [{ text: i.value }, { key: "Enter" }] : [{ key: "Enter" }];
      i.value = ""; this.send(keys);
    });
    this.poll();
  }
  onKey(e) {
    if (e.metaKey || e.isComposing) return;  // keep the browser's own shortcuts (copy etc.)
    const named = { Enter: "Enter", Escape: "Escape", Backspace: "BSpace", Delete: "DC", ArrowUp: "Up", ArrowDown: "Down",
      ArrowLeft: "Left", ArrowRight: "Right", Home: "Home", End: "End", PageUp: "PPage", PageDown: "NPage" };
    let k = null;
    if (e.key === "Tab") k = { key: e.shiftKey ? "BTab" : "Tab" };
    else if (named[e.key]) k = { key: named[e.key] };
    else if (/^F([1-9]|1[0-2])$/.test(e.key)) k = { key: e.key };
    else if (e.ctrlKey && /^[a-z]$/i.test(e.key)) { if (e.key.toLowerCase() === "v") return; k = { key: `C-${e.key.toLowerCase()}` }; }
    else if (e.altKey && /^[a-z]$/i.test(e.key)) k = { key: `M-${e.key.toLowerCase()}` };
    else if (e.key.length === 1 && !e.ctrlKey) k = { text: e.key };
    if (!k) return;
    e.preventDefault(); e.stopPropagation();
    this.send([k]);
  }
  send(keys) {
    // merge typed characters, send at most every 40 ms
    for (const k of keys) {
      const last = this.queue[this.queue.length - 1];
      if (k.text && last?.text) last.text += k.text; else this.queue.push({ ...k });
    }
    if (!this.flushT) this.flushT = setTimeout(() => this.flush(), 40);
  }
  async flush() {
    this.flushT = null;
    const keys = this.queue.splice(0);
    if (!keys.length || this.stopped) return;
    try { await api("POST", `/api/agents/${this.sys}/${encodeURIComponent(this.name)}/keys`, { keys }); }
    catch (e) { toast(e.message, "error"); }
    clearTimeout(this.timer); this.timer = setTimeout(() => this.poll(), 250);
  }
  async poll() {
    clearTimeout(this.timer); this.timer = null;
    if (this.stopped) return;
    if (!document.hidden) {
      try {
        const r = await api("GET", `/api/agents/${this.sys}/${encodeURIComponent(this.name)}/screen`);
        this.render(r);
      } catch (e) { $(".term-live", this.el).textContent = "Server unreachable"; }
    }
    if (!this.stopped && !this.gone) this.timer = setTimeout(() => this.poll(), document.hidden ? 3000 : 700);
  }
  render(r) {
    const live = $(".term-live", this.el);
    live.textContent = r.gone ? "Session ended" : r.live ? "Live" : r.text != null ? "Reconnecting…" : "Connecting… (the system picks this up within a few seconds)";
    live.className = `term-live ${r.gone ? "ended" : r.live ? "on" : ""}`;
    if (r.text != null && r.text !== this.text) {
      this.text = r.text;
      const atBottom = this.pre.scrollHeight - this.pre.scrollTop - this.pre.clientHeight < 30;
      const body = r.text.replace(/\s+$/, "");
      this.pre.innerHTML = linkify(body) || `<span class="faint">(empty screen)</span>`;
      if (atBottom || !this.seen) this.pre.scrollTop = this.pre.scrollHeight;
      this.seen = true;
      const tail = body.split("\n").filter((l) => l.trim()).pop() || "";
      $(".term-yn", this.el).hidden = !PROMPT.test(tail);
      const urls = body.match(CLAUDE_URL);
      if (urls) setHTML($(".term-link", this.el), `<a class="btn small primary" href="${esc(urls[urls.length - 1])}" target="_blank" rel="noopener">Open in Claude</a>`);
    }
    if (r.gone && !this.gone) { this.gone = true; this.onGone?.(); }
  }
  stop() { this.stopped = true; clearTimeout(this.timer); clearTimeout(this.flushT); }
}

/** Open the terminal of one session in the dialog. */
function termDialog(sysId, name) {
  const s = agents.data?.systems.find((x) => x.id === sysId);
  const a = s?.sessions.find((x) => x.name === name);
  let term = null;
  dlg.open(`<div class="row"><h2 style="margin:0">${esc(name)}</h2><span class="muted">on ${esc(s?.name || "?")}</span><div class="spacer"></div><button class="btn small" data-close>Close</button></div>
    <div class="faint" style="font-size:12.5px;margin-top:4px">Over SSH: <span class="mono">tmux attach -t ${esc(name)}</span>${a?.kind === "claude" ? ". Remote Control asks once to enable it and to trust the folder: answer with Yes." : ""}</div>
    <div class="body" id="termHost"></div>`, (root) => {
    term = new Term($("#termHost", root), sysId, name, { onGone: () => pollAgents() });
    dlg.onClose(() => { term.stop(); if (state.view === "agents") renderAgents(); });
    setTimeout(() => term.pre.focus(), 50);
  }, { wide: true });
}

// ------------------------------------------------------------------ wizard
// Step 1: pick the agent. Step 2: pick a system; only if that system lacks
// something (tmux, the agent, a claude.ai sign-in) does a setup list appear,
// with one button per missing piece. Step 3: folder (and the permission mode
// for Claude Code), then Start, which opens the new session's terminal.
const wizard = {
  open: false, step: 1, kind: null, sys: null, term: null, setupName: null, probeAsked: {},
  start(kind) {
    this.open = true; this.step = kind ? 2 : 1; this.kind = kind || null; this.sys = null; this.stopTerm();
    this.autoPicked = false;
    dlg.open(`<div id="wiz"></div>`, () => {}, { wide: true });
    dlg.onClose(() => { this.open = false; this.stopTerm(); renderAgents(); });
    $("#wiz").addEventListener("click", (e) => this.onClick(e));
    $("#wiz").addEventListener("keydown", (e) => { if (e.key === "Enter" && this.step === 3 && e.target.tagName === "INPUT") { e.preventDefault(); this.launch(); } });
    this.render(true);
    pollAgents();
  },
  stopTerm() { this.term?.stop(); this.term = null; this.setupName = null; },
  system() { return agents.data?.systems.find((s) => s.id === this.sys); },
  head() {
    const steps = ["Agent", "System", "Start"];
    return `<div class="wiz-steps">${steps.map((t, i) => `<span class="${i + 1 === this.step ? "on" : i + 1 < this.step ? "done" : ""}">${i + 1}. ${t}</span>`).join("")}</div>`;
  },
  render(force = false) {
    const root = $("#wiz");
    if (!root) return;
    if (this.step === 3 && !force) return;  // don't wipe what is being typed
    if (this.step === 2 && this.term) { this.renderSetupList(); return; }
    let html = this.head();
    const d = agents.data;
    if (this.step === 1) {
      html += `<h2>New agent</h2><div class="body"><div class="agent-cards">
        ${["claude", "opencode"].map((k) => `<button class="agent-card" data-kind="${k}"><span class="agent-kind ${k}">${AGENT_INFO[k].short}</span><b>${AGENT_INFO[k].label}</b><span class="muted">${AGENT_INFO[k].what}</span></button>`).join("")}
      </div></div><div class="foot"><button class="btn" data-close>Cancel</button></div>`;
    } else if (this.step === 2) {
      html += `<h2>${AGENT_INFO[this.kind].label}: which system?</h2><div class="body">`;
      if (!d) html += `<div class="empty">Loading…</div>`;
      else {
        if (!this.sys && !this.autoPicked && d.systems.length === 1 && !agentNeeds(d.systems[0], this.kind).block) {
          this.sys = d.systems[0].id; this.autoPicked = true;
        }
        html += `<div class="wiz-systems">${d.systems.map((s) => {
          const n = agentNeeds(s, this.kind);
          const pill = n.block ? `<span class="pill down">${esc(n.short)}</span>` : n.checking ? `<span class="pill pending">${ICON.pending}Checking…</span>`
            : n.steps.length ? `<span class="pill warning">${esc(n.short)}</span>` : `<span class="pill up">${ICON.up}Ready</span>`;
          const ver = this.kind === "claude" ? s.tools?.claude?.version : s.tools?.opencode?.version;
          return `<button class="choice wiz-sys ${s.id === this.sys ? "selected" : ""}" data-sys="${esc(s.id)}" ${n.block ? "disabled" : ""}>
            <span style="flex:1;min-width:0;text-align:left"><b>${esc(s.name)}</b><br><small class="faint">${esc(s.username || "")}@${esc(s.hostname)}${ver ? ` · ${esc(AGENT_INFO[this.kind].label)} ${esc(ver)}` : ""}${n.block ? ` · ${esc(n.block)}` : ""}</small></span>${pill}</button>`;
        }).join("") || `<div class="empty">No systems have reported yet.</div>`}</div><div id="wizSetup"></div>`;
      }
      html += `</div><div class="foot"><button class="btn" data-back>Back</button><div class="spacer"></div><button class="btn" data-close>Cancel</button></div>`;
    }
    setHTML(root, html);
    if (this.step === 2) this.renderSetupList();
    // systems whose tools were never checked get checked once
    if (this.step === 2 && d) for (const s of d.systems) {
      if (s.supported && s.status === "up" && !s.tools?.at && !s.probing && !this.probeAsked[s.id]) {
        this.probeAsked[s.id] = true; api("POST", "/api/agents/probe", { system: s.id }).catch(() => {});
      }
    }
  },
  renderSetupList() {
    const host = $("#wizSetup");
    const s = this.system();
    if (!host) return;
    if (!s) { host.innerHTML = ""; return; }
    const n = agentNeeds(s, this.kind);
    if (n.block || n.checking) { host.innerHTML = ""; return; }
    // nothing missing (any more): go straight on, unless a setup session still runs
    if (!n.steps.length && !this.setupName) { this.toStep3(); return; }
    let list = host.querySelector(".setup-list");
    if (!list) {
      host.innerHTML = `<h3 style="margin-top:6px">Set up ${esc(s.name)}</h3><div class="setup-list"></div><div class="setup-term"></div>`;
      list = host.querySelector(".setup-list");
    }
    setHTML(list, (n.steps.length ? n.steps.map((st) => `<div class="setup-step"><span class="dot"></span><span style="flex:1">${st.text}</span>
      ${st.manual ? "" : `<button class="btn small primary" data-setup="${st.id}" ${this.setupName ? "disabled" : ""}>${st.action}</button>`}</div>`).join("")
      : `<div class="setup-step ok"><span class="dot"></span><span style="flex:1">All set.</span><button class="btn small primary" data-next>Continue</button></div>`)
      + `<div class="faint" style="font-size:12px;display:flex;gap:8px;align-items:center">${s.probing ? "Checking…" : `Checked ${agoCoarse(s.tools.at)}.`} <button class="btn small" data-recheck ${s.probing ? "disabled" : ""}>Check again</button></div>`);
  },
  toStep3() {
    this.step = 3; this.stopTerm();
    const s = this.system();
    agents.last = { kind: this.kind, sys: this.sys }; localStorage.setItem("syshealth.agentLast", JSON.stringify(agents.last));
    const dirs = s.dirs || [];
    const claude = this.kind === "claude";
    setHTML($("#wiz"), `${this.head()}<h2>Start ${AGENT_INFO[this.kind].label} on ${esc(s.name)}</h2>
      <div class="body">
        <label class="field">Folder<input type="text" id="wDir" class="mono" list="wDirs" value="${esc(dirs[0] ? dirs[0].replace(s.home || "\u0000", "~") : "~")}" autocomplete="off" spellcheck="false"></label>
        <datalist id="wDirs">${dirs.map((x) => `<option value="${esc(x.replace(s.home || "\u0000", "~"))}">`).join("")}</datalist>
        <label class="faint" style="font-size:12.5px;display:flex;gap:6px;align-items:center;margin-top:-6px"><input type="checkbox" id="wMk"> Create the folder if it doesn't exist</label>
        ${claude ? `<label class="field">Permission mode<select id="wMode">
          <option value="default">Ask before edits and commands (default)</option><option value="acceptEdits">Accept edits automatically</option>
          <option value="plan">Plan only</option><option value="bypassPermissions">Bypass all permission checks</option></select></label>` : ""}
        ${!claude && !(s.tools?.opencode?.providers || []).length ? `<div class="faint" style="font-size:12.5px">No model provider found yet: once opencode runs, type <span class="mono">/connect</span> in its terminal to sign in to one.</div>` : ""}
        <details><summary class="faint" style="font-size:12.5px;cursor:pointer">Session name</summary>
          <label class="field" style="margin-top:8px">tmux session name<input type="text" id="wName" class="mono" placeholder="automatic" maxlength="40" autocomplete="off" spellcheck="false"></label></details>
      </div>
      <div class="foot"><button class="btn" data-back>Back</button><div class="spacer"></div><button class="btn" data-close>Cancel</button><button class="btn primary" id="wGo">Start</button></div>`);
    $("#wDir").focus();
  },
  async launch() {
    const s = this.system();
    const name = $("#wName")?.value.trim() || "";
    if (name && !/^[A-Za-z0-9_-]{1,40}$/.test(name)) { toast("Session names use letters, digits, - and _.", "error"); return; }
    $("#wGo").disabled = true;
    try {
      const r = await api("POST", "/api/agents/launch", { system: s.id, kind: this.kind, name, dir: $("#wDir").value.trim() || "~",
        create_dir: $("#wMk").checked, permission_mode: $("#wMode")?.value || "default" });
      dlg.close();
      await pollAgents();
      termDialog(s.id, r.name);
    } catch (e) { toast(e.message, "error"); $("#wGo").disabled = false; }
  },
  async onClick(e) {
    const t = e.target;
    if (t.closest("[data-close]")) { dlg.close(); return; }
    if (t.closest("[data-kind]")) { this.kind = t.closest("[data-kind]").dataset.kind; this.step = 2; this.render(true); return; }
    if (t.closest("[data-back]")) { this.stopTerm(); this.autoPicked = true; if (this.step === 3) { this.step = 2; this.sys = null; } else { this.step = 1; } this.render(true); return; }
    if (t.closest("#wGo")) { this.launch(); return; }
    if (t.closest("[data-next]")) { this.toStep3(); return; }
    const sysBtn = t.closest("[data-sys]");
    if (sysBtn && !sysBtn.disabled) { this.sys = sysBtn.dataset.sys; this.stopTerm(); this.render(true); return; }
    if (t.closest("[data-recheck]")) {
      try { await api("POST", "/api/agents/probe", { system: this.sys }); } catch (err) { toast(err.message, "error"); }
      pollAgents(); return;
    }
    const setup = t.closest("[data-setup]");
    if (setup) {
      try {
        const r = await api("POST", "/api/agents/launch", { system: this.sys, kind: setup.dataset.setup });
        this.setupName = r.name;
        const host = $(".setup-term");
        this.term = new Term(host, this.sys, r.name, { onGone: async () => {
          // the setup session ends on success: check the tools again
          try { await api("POST", "/api/agents/probe", { system: this.sys }); } catch { /* shown on next poll */ }
          this.setupName = null; pollAgents();
        } });
        setTimeout(() => this.term?.pre.focus(), 50);
        this.renderSetupList();
      } catch (err) { toast(err.message, "error"); }
    }
  },
};

function initAgents() {
  $("#agentNew").addEventListener("click", () => wizard.start());
  $("#agentsAll").checked = agents.showAll;
  $("#agentsAll").addEventListener("change", (e) => {
    agents.showAll = e.target.checked; localStorage.setItem("syshealth.agentsAll", agents.showAll ? "1" : "0"); renderAgents();
  });
  $("#agentList").addEventListener("click", async (e) => {
    const row = e.target.closest(".agent-row[data-sys]");
    if (!row) return;
    const { sys, name } = row.dataset;
    if (e.target.closest("[data-term]")) termDialog(sys, name);
    else if (e.target.closest("[data-stop]")) {
      if (!(await confirmDialog(`Stop ${name}?`, "Ends the tmux session and everything running in it.", "Stop"))) return;
      try { await api("DELETE", `/api/agents/${sys}/${encodeURIComponent(name)}`); toast(`Stopping ${name}.`); } catch (err) { toast(err.message, "error"); }
      setTimeout(pollAgents, 2500); setTimeout(pollAgents, 8000);
    }
  });
}

// ================================================================ clusters
// Slurm clusters: the user's running and pending jobs, fair share, partitions
// and jobs that ended in the last 24 h, as reported by clients that found
// squeue. Polled every 10 s only while this tab is shown and visible.
const CLUSTERS_POLL_MS = 10000;
const clusters = {
  data: null, fetchedAt: 0, timer: null, busy: false, failures: 0, cards: new Map(),
  hours: Number(localStorage.getItem("syshealth.clusterHours")) || 24 * 7,
  open: new Set(JSON.parse(localStorage.getItem("syshealth.clusterOpen") || "[]")),
};
const JOB_STATE = {
  R: ["up", "Running"], PD: ["pending", "Pending"], CG: ["warning", "Completing"], CF: ["pending", "Configuring"],
  S: ["warning", "Suspended"], ST: ["warning", "Stopped"], RQ: ["pending", "Requeued"], RH: ["pending", "Requeue held"],
  RS: ["pending", "Resizing"], SI: ["pending", "Signaling"], SO: ["pending", "Staging out"],
};
const ENDED_STATE = { COMPLETED: "up", FAILED: "critical", TIMEOUT: "warning", CANCELLED: "warning", NODE_FAIL: "critical",
  OUT_OF_MEMORY: "critical", PREEMPTED: "warning", BOOT_FAIL: "critical", DEADLINE: "warning" };

function slurmClock(s) {
  if (s == null || !isFinite(s)) return "–";
  s = Math.max(0, Math.round(s));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const hms = `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return d ? `${d}-${hms.padStart(8, "0")}` : hms;
}
function inFuture(ts, now) {
  if (!ts) return "";
  const dt = ts - now;
  return dt > 60 ? `in ${fmtDur(dt)}` : dt > -60 ? "now" : `${fmtDur(-dt)} ago`;
}
const fairLevel = (f) => (f == null ? "" : f < 0.1 ? "crit" : f < 0.3 ? "warn" : "");
const shortReason = (r) => (r || "").replace(/^Nodes required for job are DOWN, DRAINED or reserved for jobs in higher priority partitions$/, "Nodes busy or reserved (higher-priority partitions)");

function jobStatePill(j) {
  const [cls, label] = JOB_STATE[j.state] || ["pending", j.state_long || j.state];
  return `<span class="pill ${cls}">${cls === "up" ? ICON.up : ""}${esc(label)}</span>`;
}

function clusterHTML(c, now) {
  const d = c.data || {};
  const age = d.jobs_at ? now - d.jobs_at : null;
  const jobs = d.jobs || [];
  const running = jobs.filter((j) => j.state !== "PD");
  const pending = jobs.filter((j) => j.state === "PD");
  const sum = (list, f) => list.reduce((a, j) => a + (f(j) || 0), 0);
  const runCpus = sum(running, (j) => j.cpus), runNodes = sum(running, (j) => j.nodes);
  const pendTasks = sum(pending, (j) => j.array_tasks || 1);
  const nextStart = pending.map((j) => j.start).filter((t) => t && t > now - 60).sort((a, b) => a - b)[0];
  const shares = d.fairshare || [];
  const fair = shares.length ? shares[shares.length - 1] : null;
  const src = c.systems.find((s) => s.id === c.source) || c.systems[0];
  const refreshing = c.systems.some((s) => s.refreshing);
  const stale = src?.status !== "up" || age == null || age > 300;
  const errs = Object.entries(d.errors || {});
  const drift = d.jobs_at ? Math.max(0, now - d.jobs_at) : 0;  // elapsed keeps going since the squeue call

  const tiles = `<div class="tiles cluster-tiles">
    <div class="tile inset-tile"><div class="label">Running</div><div class="value">${running.length}</div>
      <div class="sub">${running.length ? `${fmtNum(runCpus)} CPUs on ${fmtNum(runNodes)} node${runNodes === 1 ? "" : "s"}` : "no jobs running"}</div></div>
    <div class="tile inset-tile"><div class="label">Pending</div><div class="value">${pendTasks}</div>
      <div class="sub">${pending.length ? `${pending.length} line${pending.length === 1 ? "" : "s"} in the queue${pendTasks !== pending.length ? " (array tasks counted)" : ""}` : "nothing waiting"}</div></div>
    <div class="tile inset-tile"><div class="label">Next expected start</div><div class="value small-value">${nextStart ? esc(inFuture(nextStart, now)) : "–"}</div>
      <div class="sub">${nextStart ? esc(fmtTime(nextStart, true)) : pending.length ? "Slurm has no estimate yet" : "no pending jobs"}</div></div>
    <div class="tile inset-tile" title="sshare FairShare: 1 = you have used nothing, 0.5 = exactly your share, near 0 = far over your share. Lower means lower priority for new jobs.">
      <div class="label">Fair share</div>
      <div class="value" style="color:${fairLevel(fair?.fairshare) === "crit" ? "var(--critical-text)" : fairLevel(fair?.fairshare) === "warn" ? "var(--warning-text)" : "inherit"}">${fair?.fairshare != null ? fair.fairshare.toFixed(3) : "–"}</div>
      <div class="bar ${fairLevel(fair?.fairshare)}" style="margin-top:6px"><span style="width:${fair?.fairshare != null ? (Math.min(1, fair.fairshare) * 100).toFixed(1) : 0}%"></span></div>
      <div class="sub">${fair ? `account <span class="mono">${esc(fair.account)}</span>${fair.effective_usage != null ? ` · usage ${(fair.effective_usage * 100).toFixed(1)}% of ${(fair.norm_shares * 100).toFixed(1)}% share` : ""}` : d.errors?.sshare ? "sshare failed" : "not reported yet"}</div></div>
  </div>`;

  const runTable = running.length ? `<div class="tbl"><table class="t jobs"><thead><tr><th>Job</th><th>Name</th><th>Partition</th><th>State</th>
      <th class="num">Elapsed</th><th class="num">Limit</th><th class="num">Nodes</th><th class="num">CPUs</th><th>GRES</th><th>Node list</th><th class="num">Started</th></tr></thead><tbody>
    ${running.map((j) => {
      const el = j.elapsed != null ? j.elapsed + (j.state === "R" ? drift : 0) : null;
      const frac = el != null && j.limit ? Math.min(1, el / j.limit) : null;
      return `<tr><td class="mono">${esc(j.id)}</td><td class="cmd" title="${esc(j.name)}">${esc(j.name)}</td><td>${esc(j.partition)}</td><td>${jobStatePill(j)}</td>
        <td class="num">${slurmClock(el)}${frac != null ? `<span class="bar ${level(frac * 100, 80, 95)}" title="${(frac * 100).toFixed(0)}% of the time limit"><span style="width:${(frac * 100).toFixed(1)}%"></span></span>` : ""}</td>
        <td class="num">${j.limit != null ? slurmClock(j.limit) : esc(j.limit_raw || "–")}</td><td class="num">${fmtNum(j.nodes)}</td><td class="num">${fmtNum(j.cpus)}</td>
        <td class="mono faint">${esc((j.tres || "").replace(/gres\//g, "")) || "–"}</td><td class="mono cmd" title="${esc(j.nodelist)}">${esc(j.nodelist)}</td>
        <td class="num" title="${j.start ? esc(new Date(j.start * 1000).toLocaleString()) : ""}">${j.start ? esc(fmtTime(j.start, now - j.start > 20 * 3600)) : "–"}</td></tr>`;
    }).join("")}</tbody></table></div>` : `<div class="empty">No jobs running.</div>`;

  const pendTable = pending.length ? `<div class="tbl"><table class="t jobs"><thead><tr><th>Job</th><th>Name</th><th>Partition</th><th class="num">Tasks</th>
      <th class="num">Nodes</th><th class="num">CPUs</th><th class="num">Limit</th><th>Reason</th><th class="num">Expected start</th></tr></thead><tbody>
    ${pending.map((j) => `<tr><td class="mono">${esc(j.id)}</td><td class="cmd" title="${esc(j.name)}">${esc(j.name)}</td><td>${esc(j.partition)}</td>
        <td class="num">${fmtNum(j.array_tasks || 1)}</td><td class="num">${fmtNum(j.nodes)}</td><td class="num">${fmtNum(j.cpus)}</td>
        <td class="num">${j.limit != null ? slurmClock(j.limit) : esc(j.limit_raw || "–")}</td>
        <td class="reason" title="${esc(j.reason)}">${esc(shortReason(j.reason))}</td>
        <td class="num" title="${j.start ? esc(new Date(j.start * 1000).toLocaleString()) : "Slurm has no estimate yet"}">${j.start ? `${esc(fmtTime(j.start, true))} <span class="faint">${esc(inFuture(j.start, now))}</span>` : "–"}</td></tr>`).join("")}
    </tbody></table></div>` : `<div class="empty">Nothing waiting in the queue.</div>`;

  const parts = d.partitions || [];
  const partTable = parts.length ? `<div class="tbl"><table class="t"><thead><tr><th>Partition</th><th>State</th><th class="num">Time limit</th>
      <th class="num">Nodes busy / idle / other</th><th class="num">CPUs in use</th><th>GRES</th></tr></thead><tbody>
    ${parts.map((p) => {
      const [ca, , co, ct] = p.cpus, pct = ct ? (ca / ct) * 100 : null;
      return `<tr><td><b>${esc(p.name)}</b>${p.default ? ` <span class="chip">default</span>` : ""}</td>
        <td>${p.avail === "up" ? `<span class="pill up">${ICON.up}up</span>` : `<span class="pill down">${esc(p.avail)}</span>`}</td>
        <td class="num">${p.limit != null ? slurmClock(p.limit) : esc(p.limit_raw)}</td>
        <td class="num">${p.nodes[0]} / ${p.nodes[1]} / ${p.nodes[2]} <span class="faint">of ${p.nodes[3]}</span></td>
        <td class="num">${fmtNum(ca)} <span class="faint">of ${fmtNum(ct - co)}</span><span class="bar ${level(pct, 85, 97)}"><span style="width:${(pct || 0).toFixed(1)}%"></span></span></td>
        <td class="mono faint">${esc(p.gres.join(", ")) || "–"}</td></tr>`;
    }).join("")}</tbody></table></div>` : `<div class="empty">${d.errors?.sinfo ? "sinfo failed." : "Not reported yet."}</div>`;

  const recent = d.recent || [];
  const recentTable = recent.length ? `<div class="tbl"><table class="t"><thead><tr><th>Job</th><th>Name</th><th>Partition</th><th>State</th><th>Exit code</th>
      <th class="num">Elapsed</th><th class="num">CPUs</th><th class="num">Ended</th></tr></thead><tbody>
    ${recent.map((j) => `<tr><td class="mono">${esc(j.id)}</td><td class="cmd" title="${esc(j.name)}">${esc(j.name)}</td><td>${esc(j.partition)}</td>
        <td><span class="pill ${ENDED_STATE[j.state] || "pending"}">${esc(j.state.toLowerCase().replace(/_/g, " "))}</span></td>
        <td class="mono">${esc(j.exit_code)}</td><td class="num">${slurmClock(j.elapsed)}</td><td class="num">${fmtNum(j.cpus)}</td>
        <td class="num">${j.end ? esc(fmtTime(j.end, now - j.end > 20 * 3600)) : "–"}</td></tr>`).join("")}
    </tbody></table></div>` : `<div class="empty">${d.errors?.sacct ? "Job accounting (sacct) is not available on this cluster." : d.recent ? "No jobs ended in the last 24 hours." : "Not reported yet."}</div>`;

  const failed = recent.filter((j) => ENDED_STATE[j.state] === "critical").length;
  const u = d.usage;
  let usageBody = "", usageCount = "";
  if (u && u.groups) {
    const fh = (sec) => fmtNum(sec / 3600, sec < 36000 ? 1 : 0);
    const share = (x) => (u.total ? (x / u.total) * 100 : 0);
    const raw = fair?.raw_usage;
    const cover = raw ? u.total / raw : null;
    const fairTree = !/NO_FAIR_TREE/i.test(d.priority?.flags || "");  // Fair Tree is the default since Slurm 19.05
    const rows = u.groups.map((g) => `<tr><td class="mono">${esc(g.id)}${g.tasks > 1 ? `<span class="faint">_[…]</span>` : ""}</td><td class="cmd" title="${esc(g.name)}">${esc(g.name)}</td><td>${esc(g.partition)}</td>
        <td class="num">${fmtNum(g.tasks)}</td><td class="num">${g.running ? `<span class="pill up">${g.running} running</span>` : `<span class="faint">ended ${esc(agoCoarse(g.last_end))}</span>`}</td>
        <td class="num">${fh(g.usage)}</td><td class="num">${fmtPct(share(g.usage), share(g.usage) < 10 ? 1 : 0)}<span class="bar"><span style="width:${share(g.usage).toFixed(1)}%"></span></span></td></tr>`).join("");
    const other = u.other ? `<tr class="faint"><td colspan="2">${u.other.jobs} smaller job${u.other.jobs === 1 ? "" : "s"}</td><td></td><td class="num">${fmtNum(u.other.tasks)}</td><td class="num">${u.other.running ? `${u.other.running} running` : ""}</td>
        <td class="num">${fh(u.other.usage)}</td><td class="num">${fmtPct(share(u.other.usage), 1)}</td></tr>` : "";
    const hl = u.half_life ? `half-life of ${fmtDur(u.half_life)}` : "no decay configured";
    usageBody = u.groups.length ? `<p class="faint cl-explain">Estimated from <span class="mono">sacct</span> over the last ${fmtNum(u.days)} days: each job's billing (CPUs if no billing weight) × run time, decayed with the cluster's ${esc(hl)}. This decayed usage is what pushes your fair share down.
        ${u.rate ? `Jobs running now add <b>${fmtNum(u.rate)}</b> billing-hours every hour.` : "Nothing of yours is running, so your usage only decays now."}
        ${cover != null ? `The estimate is ${fmtPct(cover * 100)} of the usage <span class="mono">sshare</span> reports${cover < 0.7 || cover > 1.3 ? " (older jobs, other weights or a usage reset explain the difference)" : ""}.` : ""}
        ${fairTree ? "With Fair Tree, fair share also depends on how your usage ranks against others in your account, so read this as what drives your usage rather than an exact split of the number." : ""}</p>
      <div class="tbl"><table class="t"><thead><tr><th>Job</th><th>Name</th><th>Partition</th><th class="num">Tasks</th><th class="num">Now</th><th class="num">Decayed usage (billing·h)</th><th class="num">Share</th></tr></thead>
      <tbody>${rows}${other}</tbody></table></div>`
      : `<div class="empty">No jobs ran in the last ${fmtNum(u.days)} days, so nothing is lowering your fair share.</div>`;
    usageCount = u.groups.length ? `${u.groups.length + (u.other?.jobs || 0)} job${u.groups.length + (u.other?.jobs || 0) === 1 ? "" : "s"}` : "";
  } else {
    usageBody = `<div class="empty">${d.errors?.sacct ? "Needs job accounting (sacct), which isn't available on this cluster." : "Not reported yet (needs client 0.3.1; it updates every 10 min)."}</div>`;
  }
  const section = (key, title, count, body, openByDefault = false) => {
    const id = `${c.name}|${key}`;
    // the stored set holds the sections whose state differs from their default
    return `<details class="cl-sec" data-key="${esc(id)}" data-default="${openByDefault ? 1 : 0}"${clusters.open.has(id) !== openByDefault ? " open" : ""}><summary>${ICON.chev}<h3>${title}</h3><span class="muted">${count}</span></summary>${body}</details>`;
  };
  const top = `<div class="section-head">
      <h2>${esc(c.name)}</h2><span class="muted">as <span class="mono">${esc(c.user)}</span></span>
      ${stale ? `<span class="pill warning">${ICON.warning}${src?.status !== "up" ? `${esc(src?.name || "system")} is down` : "Stale"}</span>` : ""}
      <div class="spacer"></div>
      <span class="faint" style="font-size:12.5px">via ${c.systems.map((s) => esc(s.name)).join(", ")} · ${d.jobs_at ? `squeue ${esc(agoCoarse(d.jobs_at))}` : "waiting for first report"}</span>
      <button class="btn small" data-refresh="${esc(c.source)}" ${refreshing || src?.status !== "up" ? "disabled" : ""}>${refreshing ? "Refreshing…" : "Refresh"}</button>
    </div>
    ${errs.length ? `<div class="chips" style="margin:-4px 0 12px">${errs.map(([k, v]) => `<span class="chip ${k === "sacct" ? "" : "warning"}" title="${esc(v)}"><span class="mono">${esc(k)}</span>: ${esc(trunc(v, 90))}</span>`).join("")}</div>` : ""}
    ${tiles}`;
  const bottom = `${section("usage", "What used your fair share", usageCount, usageBody, true)}
    <div class="section-head" style="margin-top:18px"><h3 style="margin:0">Running</h3><span class="muted">${running.length}</span></div>
    ${runTable}
    <div class="section-head" style="margin-top:18px"><h3 style="margin:0">Pending</h3><span class="muted">${pending.length}</span></div>
    ${pendTable}
    ${d.jobs_truncated ? `<div class="faint" style="font-size:12px;margin-top:6px">Showing the first ${jobs.length} of ${d.jobs_truncated} queue lines.</div>` : ""}
    ${section("recent", "Ended in the last 24 h", `${recent.length}${failed ? ` · <span style="color:var(--critical-text)">${failed} failed</span>` : ""}`, recentTable)}
    ${section("partitions", "Partitions", parts.length, partTable)}
    ${shares.length > 1 ? section("shares", "Fair share by account", shares.length, `<div class="tbl"><table class="t"><thead><tr><th>Account</th><th class="num">Fair share</th><th class="num">Effective usage</th><th class="num">Normalized share</th><th class="num">Raw usage</th></tr></thead><tbody>
      ${shares.map((r) => `<tr><td class="mono">${esc(r.account)}</td><td class="num">${r.fairshare != null ? r.fairshare.toFixed(6) : "–"}</td><td class="num">${r.effective_usage != null ? (r.effective_usage * 100).toFixed(2) + "%" : "–"}</td><td class="num">${r.norm_shares != null ? (r.norm_shares * 100).toFixed(2) + "%" : "–"}</td><td class="num">${fmtNum(r.raw_usage)}</td></tr>`).join("")}</tbody></table></div>`) : ""}`;
  return { top, bottom };
}

function renderClusters() {
  const d = clusters.data;
  const root = $("#clusterList");
  if (!d) { setHTML(root, `<div class="glass card empty">Loading…</div>`); return; }
  const now = d.now + (Date.now() - clusters.fetchedAt) / 1000;
  const notes = [];
  if (d.old_clients.length) {
    notes.push(`${d.old_clients.length === 1 ? `${esc(d.old_clients[0].name)} runs` : `${d.old_clients.length} systems run`} a client older than ${esc(d.since)}, which can't report Slurm.
      <a href="#systems" data-goto="systems">Update clients</a> in the Systems tab to see their clusters.`);
  }
  setHTML($("#clustersNote"), notes.map((n) => `<div class="glass card note">${ICON.warning}<div>${n}</div></div>`).join(""));
  const nJobs = d.clusters.reduce((a, c) => a + (c.data?.jobs?.length || 0), 0);
  $("#clustersSummary").textContent = d.clusters.length
    ? `${d.clusters.length} cluster${d.clusters.length === 1 ? "" : "s"} · ${nJobs} queue line${nJobs === 1 ? "" : "s"}${d.without_slurm ? ` · ${d.without_slurm} system${d.without_slurm === 1 ? "" : "s"} without Slurm` : ""}`
    : "";
  if (!d.clusters.length) {
    clusters.cards.clear();
    setHTML(root, `<div class="glass card empty">No Slurm clusters yet. A system shows up here when its client (${esc(d.since)} or newer) finds <span class="mono">squeue</span>, for example on a cluster's login node.</div>`);
    return;
  }
  if (root.__html) { root.innerHTML = ""; root.__html = null; }
  const ids = new Set(d.clusters.map(clusterId));
  for (const [id, el] of clusters.cards) if (!ids.has(id)) { el.remove(); clusters.cards.delete(id); }
  d.clusters.forEach((c, i) => {
    const id = clusterId(c);
    let el = clusters.cards.get(id);
    if (!el) {
      el = document.createElement("div");
      el.className = "glass card cluster";
      el.innerHTML = `<div class="cl-top"></div>
        <div class="cl-charts">
          <div class="section-head" style="margin:18px 0 6px"><h3 style="margin:0">History</h3>
            <span class="faint" style="font-size:12.5px">Hover a chart to see all of them at the same moment</span>
            <div class="spacer"></div><div class="segmented range"></div></div>
          <div class="cl-chart"><div class="chart-label">Fair share <span class="faint">(1 = nothing used, 0.5 = used exactly your share, near 0 = far over it)</span></div><div class="chart" data-c="fs"></div></div>
          <div class="cl-chart"><div class="chart-label">Fair share change per day <span class="faint">(below 0: falling, i.e. you use more than your share right now)</span></div><div class="chart" data-c="dfs"></div></div>
          <div class="cl-chart"><div class="chart-label">Allocated CPUs <span class="legend cl-legend"><span><span class="sw" style="background:var(--series-1)"></span>Running</span><span><span class="sw" style="background:var(--series-2)"></span>Pending</span></span></div><div class="chart" data-c="cpu"></div></div>
          <div class="cl-chart" data-gpu hidden><div class="chart-label">Allocated GPUs <span class="legend cl-legend"><span><span class="sw" style="background:var(--series-1)"></span>Running</span><span><span class="sw" style="background:var(--series-2)"></span>Pending</span></span></div><div class="chart" data-c="gpu"></div></div>
        </div>
        <div class="cl-bottom"></div>`;
      el.dataset.id = id;
      clusters.cards.set(id, el);
      rangeControl($(".range", el), clusters.hours, (h) => {
        clusters.hours = h; localStorage.setItem("syshealth.clusterHours", String(h));
        for (const card of clusters.cards.values()) {
          card.__histAt = 0;
          const seg = $(".range", card);
          $$("button", seg).forEach((b) => b.setAttribute("aria-selected", String(Number(b.dataset.h) === h)));
          placeLens(seg);
        }
        loadClusterHistory();
      });
    }
    const { top, bottom } = clusterHTML(c, now);
    setHTML($(".cl-top", el), top);
    setHTML($(".cl-bottom", el), bottom);
    el.__cluster = c;
    if (root.children[i] !== el) root.insertBefore(el, root.children[i] || null);
  });
  loadClusterHistory();
}

const clusterId = (c) => `${c.key}|${c.user}`;
const CLUSTER_HIST_MS = 60000;

/** Fetch (at most once a minute per cluster, or on a range change) and draw the history charts. */
async function loadClusterHistory() {
  for (const el of clusters.cards.values()) {
    const c = el.__cluster;
    if (!c || el.__histBusy || Date.now() - (el.__histAt || 0) < CLUSTER_HIST_MS) continue;
    el.__histBusy = true;
    try {
      const h = await api("GET", `/api/clusters/history?cluster=${encodeURIComponent(c.key)}&user=${encodeURIComponent(c.user)}&hours=${clusters.hours}`);
      el.__hist = h; el.__histAt = Date.now();
      drawClusterHistory(el);
    } catch { /* the next poll tries again */ } finally { el.__histBusy = false; }
  }
}

/** d(fair share)/dt per day. sshare updates every 2 min, so each point is a slope over at least 30 min. */
function fairshareRate(h) {
  const pts = h.samples.filter((p) => p.fairshare != null);
  const win = Math.max(1800, h.bucket * 4);
  const out = [];
  let j = 0;
  for (let i = 0; i < pts.length; i++) {
    while (j < i && pts[i].ts - pts[j + 1].ts >= win) j++;
    const dt = pts[i].ts - pts[j].ts;
    out.push([pts[i].ts, dt >= win * 0.9 && dt < win * 3 ? ((pts[i].fairshare - pts[j].fairshare) / dt) * 86400 : null]);
  }
  // keep the x positions in step with the other charts (one point per sample)
  const byTs = new Map(out.map((p) => [p[0], p[1]]));
  return h.samples.map((p) => [p.ts, byTs.get(p.ts) ?? null]);
}

function drawClusterHistory(el) {
  const h = el.__hist;
  if (!h) return;
  if (!h.samples.length) {
    $$(".chart", el).forEach((c) => { c.innerHTML = `<div class="empty">No history yet. It fills in as the client reports.</div>`; });
    return;
  }
  const pts = (k) => h.samples.map((p) => [p.ts, p[k]]);
  const charts = [];
  const opts = { start: h.start, end: h.end, gap: Math.max(h.bucket * 3, 300), unit: "", height: 130,
    onHover: (t, src) => charts.forEach((ch) => ch !== src && ch.showAt(t)),
    onLeave: () => charts.forEach((ch) => ch.hide()) };
  charts.push(lineChart($('[data-c="fs"]', el), { ...opts, yMax: 1, fmt: (v) => fmtNum(v, 3),
    series: [{ name: "Fair share", color: css("--series-1"), points: pts("fairshare") }] }));
  charts.push(lineChart($('[data-c="dfs"]', el), { ...opts, symmetric: true, height: 110,
    fmt: (v) => (v === 0 ? "0" : (v > 0 ? "+" : "") + fmtNum(v, Math.abs(v) < 0.01 ? 4 : 3)),
    series: [{ name: "Change per day", color: css("--series-3"), points: fairshareRate(h) }] }));
  charts.push(lineChart($('[data-c="cpu"]', el), { ...opts, yMax: null, fmt: (v) => fmtNum(v),
    series: [{ name: "Running", color: css("--series-1"), points: pts("run_cpus") },
             { name: "Pending", color: css("--series-2"), points: pts("pend_cpus") }] }));
  const anyGpu = h.samples.some((p) => p.run_gpus || p.pend_gpus);
  $("[data-gpu]", el).hidden = !anyGpu;
  if (anyGpu) {
    charts.push(lineChart($('[data-c="gpu"]', el), { ...opts, yMax: null, fmt: (v) => fmtNum(v),
      series: [{ name: "Running", color: css("--series-1"), points: pts("run_gpus") },
               { name: "Pending", color: css("--series-2"), points: pts("pend_gpus") }] }));
  }
}

async function pollClusters() {
  clearTimeout(clusters.timer); clusters.timer = null;
  if (state.view !== "clusters" || document.hidden || !session.key) return;
  if (!clusters.busy) {
    clusters.busy = true;
    try {
      clusters.data = await api("GET", "/api/clusters");
      clusters.fetchedAt = Date.now(); clusters.failures = 0;
      if (!dlg.isOpen) renderClusters();
    } catch (e) {
      clusters.failures++;
    } finally { clusters.busy = false; }
  }
  if (state.view === "clusters" && !document.hidden) {
    clusters.timer = setTimeout(pollClusters, clusters.failures ? Math.min(60000, CLUSTERS_POLL_MS * 2 ** clusters.failures) : CLUSTERS_POLL_MS);
  }
}

function initClusters() {
  const root = $("#clusterList");
  root.addEventListener("toggle", (e) => {
    const k = e.target.dataset?.key;
    if (!k) return;
    if (e.target.open !== (e.target.dataset.default === "1")) clusters.open.add(k); else clusters.open.delete(k);
    localStorage.setItem("syshealth.clusterOpen", JSON.stringify([...clusters.open]));
    // keep the cached HTML in step with what the user opened, so the next poll doesn't undo it
    const part = e.target.closest(".cl-bottom");
    if (part) part.__html = null;
  }, true);
  root.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-refresh]");
    if (!b) return;
    b.disabled = true; b.textContent = "Refreshing…";
    try { await api("POST", "/api/clusters/refresh", { system: b.dataset.refresh }); } catch (err) { toast(err.message, "error"); }
    setTimeout(pollClusters, 1500); setTimeout(pollClusters, 5000); setTimeout(pollClusters, 12000);
  });
  $("#clustersNote").addEventListener("click", (e) => {
    const a = e.target.closest("[data-goto]");
    if (a) { e.preventDefault(); switchView(a.dataset.goto); }
  });
}

// ================================================================ routing
function switchView(v) {
  state.view = v;
  $$("#tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === v)));
  placeLens($("#tabs"));
  $$(".view").forEach((el) => el.classList.toggle("active", el.id === `view-${v}`));
  history.replaceState(null, "", `#${v}`);
  requestAnimationFrame(() => $$(".segmented").forEach(placeLens));
  refresh(true);
  if (v === "progress") { renderProgress(); pollProgress(); }
  if (v === "agents") { renderAgents(); pollAgents(); }
  if (v === "clusters") { renderClusters(); pollClusters(); }
}

let refreshing = false;
// after a change: also redraw open system cards right away
function refreshNow() { $$(".sys-row").forEach((r) => { r.__detailAt = 0; }); refresh(); }
async function refresh(full = false) {
  if (refreshing || !session.key || document.hidden) return;
  refreshing = true;
  try {
    const [sys, cfg] = await Promise.all([api("GET", "/api/systems"), full || !state.cfgLoaded ? api("GET", "/api/config") : null]);
    if (cfg) { state.config = cfg; state.cfgLoaded = true; }
    if (full || Date.now() - (state.clientsAt || 0) > 600000) {
      state.clientsAt = Date.now();
      api("GET", `/api/clients${state.view === "systems" ? "?refresh=1" : ""}`).then((c) => { state.clients = c; renderUpdateButton(); }).catch(() => {});
    }
    state.systems = sys.systems; state.now = sys.now; state.lastOk = Date.now();
    if (state.view !== "dashboard" || !state.graph || full) await graph.load().catch(() => {});
    if (dlg.isOpen && !full) return;
    if (state.view === "dashboard") { renderDashboard(); if (full || Date.now() - (state.lastAvail || 0) > 60000) { state.lastAvail = Date.now(); renderDashAvail(); } }
    if (state.view === "systems") { renderSystems(); renderUpdateButton(); }
    if (state.view === "connections" && full) graph.draw();
    $("#liveDot").classList.remove("stale"); $("#sessionBtn").title = "Live. Session, API key and install command";
  } catch (e) {
    $("#liveDot").classList.add("stale"); $("#sessionBtn").title = "Server unreachable";
  } finally { refreshing = false; }
}

// ======================================================= welcome screen
function showWelcome(msg) {
  document.body.classList.add("signed-out");
  $("#welcome").hidden = false;
  $("#welcomeChoose").hidden = false;
  $("#welcomeCreated").hidden = true;
  if (msg) toast(msg, "error");
}
function resetState() {
  Object.assign(agents, { data: null, firstLoad: true }); agents.seenCmds.clear(); $("#agentList").innerHTML = ""; $("#agentList").__html = null;
  clusters.data = null; clusters.cards.clear(); $("#clusterList").innerHTML = ""; $("#clusterList").__html = null;
  Object.assign(ftst, { data: null, selected: null }); ftst.runEls.clear(); $("#ftstRuns").innerHTML = ""; $("#ftstRuns").__html = null;
  Object.assign(state, { systems: [], graph: null, open: new Set(), selected: new Set(), details: new Map() });
  Object.assign(graph, { nodes: [], edges: [], pending: [], pos: {}, _sig: null, _loadedOnce: false });
  $("#sysList").innerHTML = "";
}
async function enter() {
  try {
    session.info = await api("GET", "/api/session");
  } catch (e) { return; }
  document.body.classList.remove("signed-out");
  $("#welcome").hidden = true;
  $("#sessionName").textContent = session.info.name;
  const v = location.hash.slice(1);
  switchView(["dashboard", "connections", "systems", "progress", "agents", "clusters"].includes(v) ? v : "dashboard");
}
function signOut(msg) {
  session.key = ""; session.info = null;
  resetState();
  showWelcome(msg);
}
function bindWelcome() {
  $("#createForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const r = await api("POST", "/api/sessions", { name: $("#newName").value });
      resetState();
      session.key = r.key;
      $("#createdKey").textContent = r.key;
      $("#createdCmd").textContent = installCommand(r.key);
      $("#welcomeChoose").hidden = true;
      $("#welcomeCreated").hidden = false;
    } catch (err) { toast(err.message, "error"); }
  });
  $("#joinForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const key = $("#joinKey").value.trim();
    if (!key) return;
    resetState();
    session.key = key;
    $("#joinKey").value = "";
    await enter();
  });
  $("#enterBtn").addEventListener("click", enter);
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-copy]");
    if (!b) return;
    const text = document.getElementById(b.dataset.copy).textContent;
    navigator.clipboard?.writeText(text).then(() => toast("Copied."), () => toast("Copy failed; select the text instead.", "error"));
  });
}
function sessionDialog() {
  const key = session.key;
  dlg.open(`<h2>Session</h2>
    <div class="body">
      <label class="field">Name<div class="row"><input type="text" id="sessName" value="${esc(session.info?.name || "")}" maxlength="80" style="flex:1"><button class="btn small" id="sessRename">Rename</button></div></label>
      <div class="field">API key
        <div class="keybox"><span class="mono secret" id="sessKey" data-key="${esc(key)}">${"•".repeat(16)}</span><button class="btn small" id="sessReveal">Show</button><button class="btn small" data-copy="sessKeyRaw">Copy</button></div>
        <span id="sessKeyRaw" hidden>${esc(key)}</span>
      </div>
      <div class="field">Install on an agent
        <div class="keybox"><span class="mono" id="sessCmd">${esc(installCommand(key))}</span><button class="btn small" data-copy="sessCmd">Copy</button></div>
      </div>
      <div class="faint">This browser remembers the session. Leaving only forgets it here; the systems keep reporting and you can join again with the key.</div>
    </div>
    <div class="foot"><button class="btn danger" id="sessLeave">Leave session</button><div class="spacer"></div><button class="btn" data-close>Close</button></div>`,
  (root) => {
    $("#sessReveal", root).addEventListener("click", () => { const k = $("#sessKey", root); k.textContent = k.dataset.key; k.classList.remove("secret"); });
    $("#sessRename", root).addEventListener("click", async () => {
      try {
        await api("PATCH", "/api/session", { name: $("#sessName", root).value });
        session.info.name = $("#sessName", root).value.trim();
        $("#sessionName").textContent = session.info.name;
        toast("Renamed.");
      } catch (e) { toast(e.message, "error"); }
    });
    $("#sessLeave", root).addEventListener("click", () => { dlg.close(); signOut(); });
  });
}

function init() {
  bindWelcome();
  $("#sysList").addEventListener("change", (e) => {
    if (!e.target.classList.contains("sel")) return;
    const id = e.target.closest(".sys-row").dataset.id;
    if (e.target.checked) state.selected.add(id); else state.selected.delete(id);
    updateSelection();
  });
  // Nothing runs while the tab is in the background.
  document.addEventListener("visibilitychange", () => {
    document.body.classList.toggle("tab-hidden", document.hidden);
    if (!document.hidden) { refresh(true); pollProgress(); pollAgents(); pollClusters(); }
  });
  $("#sessionBtn").addEventListener("click", sessionDialog);
  setupSegmented($("#tabs"), (b) => switchView(b.dataset.view));
  graph.init();
  initProgress();
  initAgents();
  initClusters();
  $("#sysFilter").addEventListener("input", renderSystems);
  $("#selAll").addEventListener("change", (e) => {
    state.selected = e.target.checked ? new Set(state.systems.map((s) => s.id)) : new Set();
    renderSystems();
  });
  $("#bulkSet").addEventListener("click", () => envDialog([...state.selected], null, "set"));
  $("#bulkDel").addEventListener("click", () => envDialog([...state.selected], null, "delete"));
  $("#updClients").addEventListener("click", () => updateDialog(state.selected.size ? [...state.selected] : state.systems.map((s) => s.id)));
  addEventListener("resize", () => { $$(".segmented").forEach(placeLens); });
  setInterval(() => refresh(false), 5000);
  if (session.key) enter(); else showWelcome();
}
init();
