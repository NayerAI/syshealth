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
const INSTALL_URL = "https://raw.githubusercontent.com/NayerAI/syshealth/main/install.sh";
const DEFAULT_SERVER = "https://syshealth.wsbrg.com";
function installCommand(key) {
  const url = location.origin === DEFAULT_SERVER ? "" : `SYSHEALTH_URL=${location.origin} `;
  return `curl -fsSL ${INSTALL_URL} | ${url}SYSHEALTH_API=${key} bash`;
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
function lineChart(el, { series, start, end, yMax = 100, unit = "%", height = 150, gap }) {
  const W = Math.max(260, el.clientWidth || 480), H = height;
  const m = { l: 34, r: 10, t: 10, b: 22 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  let max = yMax;
  if (max == null) {
    max = Math.max(1, ...series.flatMap((s) => s.points.map((p) => p[1] ?? 0)));
    max = niceCeil(max);
  }
  const x = (t) => m.l + ((t - start) / (end - start)) * iw;
  const y = (v) => m.t + ih - (Math.min(v, max) / max) * ih;
  const ticksY = [0, max / 2, max];
  const ticksX = timeTicks(start, end, 4);
  const withDate = end - start > 86400 * 1.5;
  const fmtV = (v) => (unit === "%" ? fmtPct(v, v < 10 ? 1 : 0) : fmtNum(v, 2));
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
        <text x="${m.l - 6}" y="${y(v) + 3.5}" text-anchor="end">${unit === "%" ? Math.round(v) + "%" : fmtNum(v, 1)}</text>`).join("")}
      ${ticksX.map((t) => `<text x="${x(t)}" y="${H - 6}" text-anchor="middle">${fmtTime(t, withDate)}</text>`).join("")}
    </g>
    ${paths}
    <line class="xhair" y1="${m.t}" y2="${m.t + ih}" x1="0" x2="0" visibility="hidden"/>
    <g class="dots"></g>
    <rect x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/>
  </svg>`;
  const svg = $("svg", el), xh = $(".xhair", el), dots = $(".dots", el);
  const ref = series[0]?.points || [];
  $("rect", svg).addEventListener("mousemove", (ev) => {
    if (!ref.length) return;
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * W;
    const t = start + ((px - m.l) / iw) * (end - start);
    let best = 0;
    for (let i = 1; i < ref.length; i++) if (Math.abs(ref[i][0] - t) < Math.abs(ref[best][0] - t)) best = i;
    const tt = ref[best][0];
    xh.setAttribute("x1", x(tt)); xh.setAttribute("x2", x(tt)); xh.setAttribute("visibility", "visible");
    dots.innerHTML = series.map((s) => {
      const p = s.points[best];
      return p && p[1] != null ? `<circle cx="${x(p[0])}" cy="${y(p[1])}" r="4" fill="${s.color}" stroke="${css("--glass-strong") || "#fff"}" stroke-width="2"/>` : "";
    }).join("");
    tip.show(`<div class="tt-title">${fmtTime(tt, true)}</div>` + series.map((s) => {
      const p = s.points[best];
      return `<div class="tt-row"><span><span class="sw" style="background:${s.color}"></span>${esc(s.name)}</span><b>${p ? fmtV(p[1]) : "–"}</b></div>`;
    }).join(""), ev.clientX, ev.clientY);
  });
  $("rect", svg).addEventListener("mouseleave", () => { tip.hide(); dots.innerHTML = ""; xh.setAttribute("visibility", "hidden"); });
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
  open(html, bind) {
    this.el ||= $("#dialog");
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
// The session's ftst dashboard (github.com/NayerAI/ftst), fetched through the
// server with the ftst key it remembers for this session. Polled every 2 s only while this tab is shown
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
  if (f.key_ok === false && !f.missing.length) return `<span class="pill warning">${ICON.warning}Other FTST key</span>`;
  return `<span class="pill down">${ICON.down}No FTST</span>`;
}
function ftstSupportDetail(f) {
  if (f.ok) return `reports to <span class="mono">${esc(f.host)}</span>`;
  const parts = [];
  if (f.missing.length) parts.push(`missing ${f.missing.map((m) => `<span class="mono">${m}</span>`).join(", ")}`);
  if (f.key_ok === false) parts.push(`<span class="mono">FTST_API</span> is another FTST dashboard's key`);
  return parts.join("; ");
}

function renderProgress() {
  const d = ftst.data;
  if (!d) { setHTML($("#ftstRuns"), `<div class="empty">Loading…</div>`); return; }
  const now = (d.ftst_now || d.now) + (Date.now() - ftst.fetchedAt) / 1000;
  const sysById = new Map(d.systems.map((s) => [s.id, s]));
  if (ftst.selected && !sysById.has(ftst.selected)) ftst.selected = null;
  const sel = ftst.selected ? sysById.get(ftst.selected) : null;

  // toolbar
  const ready = d.systems.filter((s) => s.ftst.ok).length;
  setHTML($("#ftstStatus"), d.ok
    ? `<span class="pill up" title="${esc(d.url)}${d.version ? " · ftst " + esc(d.version) : ""}">${ICON.up}FTST connected</span>`
    : `<span class="pill critical" title="${esc(d.error || "")}">${ICON.critical}FTST unreachable</span>`);
  $("#ftstSupport").textContent = d.systems.length ? `${ready} of ${d.systems.length} systems have FTST support` : "";
  $("#ftstTitle").textContent = sel ? `Progress on ${sel.name}` : "Progress";
  $("#ftstShowAll").hidden = !sel;

  // runs
  const root = $("#ftstRuns");
  if (!d.ok) {
    ftst.runEls.clear();
    setHTML(root, `<div class="empty">${esc(d.error || "FTST is unreachable.")}</div>`);
  } else {
    let runs = d.runs;
    if (sel) runs = runs.filter((r) => r.system_id === sel.id);
    const shown = ftst.filter === "active" ? runs.filter(isActiveRun) : runs;
    if (!shown.length) {
      ftst.runEls.clear();
      const why = runs.length ? "Nothing running right now. Switch to All to see finished runs."
        : sel ? (sel.ftst.ok ? `No progress bars from ${esc(sel.name)} yet. Use <span class="mono">from ftst import tqdm</span> in your code.`
          : `${esc(sel.name)} has no FTST support yet: ${ftstSupportDetail(sel.ftst)}.`)
        : d.no_key ? `No FTST dashboard for this session yet. Use “Set FTST variables…” to pick an FTST API key or create a new dashboard.`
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
    const delay = ftst.failures ? Math.min(30000, FTST_POLL_MS * 2 ** ftst.failures) : ftst.data?.ok === false ? 15000 : FTST_POLL_MS;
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
  const host0 = def.host || (location.hostname.startsWith("syshealth.") ? `https://ftst.${location.hostname.slice(10)}` : "");
  dlg.open(`<h2>Set FTST variables</h2>
    <div class="muted">Writes <span class="mono">FTST_HOST</span>, <span class="mono">FTST_USER</span>, <span class="mono">FTST_PASSWORD</span> and <span class="mono">FTST_API</span> as exports into ~/.bashrc. This tab shows the FTST dashboard of that API key.</div>
    <div class="body">
      <label class="field">FTST host<input type="text" id="fHost" class="mono" value="${esc(host0)}" placeholder="https://ftst.example.com" autocomplete="off" spellcheck="false"></label>
      <div class="row" style="align-items:end">
        <label class="field" style="flex:1">User<input type="text" id="fUser" class="mono" value="${esc(def.user || "")}" autocomplete="off" spellcheck="false"></label>
        <label class="field" style="flex:1">Password<input type="password" id="fPass" class="mono" value="${esc(def.password || "")}" autocomplete="new-password"></label>
        <button class="btn small" type="button" id="fShow" style="margin-bottom:4px">Show</button>
      </div>
      <div class="faint" style="font-size:12px">User and password are the basic auth login Caddy checks in front of the FTST service.${def.host ? " Prefilled from the systems that have them." : ""}</div>
      <label class="field">FTST API key<input type="text" id="fKey" class="mono" value="${esc(d.api_key || "")}" placeholder="Leave empty to create a new FTST dashboard" autocomplete="off" spellcheck="false"></label>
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
      $("#fPreview", root).innerHTML = l.length ? l.map((s) => `<div class="r"><span>${esc(s.name)}</span><span>${s.ftst.ok ? "<b>update</b>" : s.ftst.missing.length === 4 ? "<b>add</b>" : "<b>complete</b>"}${s.status === "down" ? ` <span class="faint">when it's back up</span>` : ""}</span></div>`).join("")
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
      const api_key = $("#fKey", root).value.trim();
      if (!host || !user || !password) { toast("Host, user and password are all needed.", "error"); return; }
      dlg.close();
      try {
        const r = await api("POST", "/api/ftst/propagate", { systems: list().map((s) => s.id), host, user, password, api_key });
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
      api("GET", "/api/clients").then((c) => { state.clients = c; renderUpdateButton(); }).catch(() => {});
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
  switchView(["dashboard", "connections", "systems", "progress"].includes(v) ? v : "dashboard");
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
    if (!document.hidden) { refresh(true); pollProgress(); }
  });
  $("#sessionBtn").addEventListener("click", sessionDialog);
  setupSegmented($("#tabs"), (b) => switchView(b.dataset.view));
  graph.init();
  initProgress();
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
