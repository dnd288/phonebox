// PhoneBox Bento Dashboard — Minimalist Dark / Bento UI
// Talks directly to PhoneBox.Agent API/SSE (auto-detects Android WebView proxy vs local /panel/).

const IN_ANDROID = typeof window.Android !== 'undefined' || location.host === 'appassets.androidplatform.net';
const API = IN_ANDROID ? '/agent/api' : '/api';
const PANEL_HEADERS = { 'X-PhoneBox-Panel': '1' };

const $ = (id) => document.getElementById(id);

function callBridge(method, ...args) {
  try {
    if (typeof window.Android !== 'undefined' && typeof window.Android[method] === 'function') {
      return window.Android[method](window.__phoneboxKey || '', ...args);
    }
  } catch (_) {}
  return undefined;
}

const haptic = (kind = 'click') => {
  if (callBridge('haptic', kind) === undefined) callBridge('buzz', 15);
};

async function apiFetch(path, opts = {}) {
  const res = await fetch(API + path, {
    cache: 'no-store',
    ...opts,
    headers: { ...PANEL_HEADERS, ...(opts.headers || {}) },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ct = res.headers.get('content-type') || '';
  return ct.includes('json') ? res.json() : res.text();
}

// ---------------- State ----------------
let curView = 0;
let cfg = null;
let cfgVersion = null;
let lastState = null;
let lastWork = { sessions: [] };
let lastQuotas = [];
let lastApprovals = [];
let lastStateAt = 0;
let streamOn = false;
let nightActive = false;
let volDragUntil = 0;
let volDebounce = null;
let toastTimer = null;

const MAX_POINTS = 40;
const hist = {
  cpu: Array(MAX_POINTS).fill(0),
  gpu: Array(MAX_POINTS).fill(0),
  down: Array(MAX_POINTS).fill(0),
  up: Array(MAX_POINTS).fill(0),
};

// ---------------- Toast ----------------
function toast(msg, ms = 1800) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ---------------- Formatting ----------------
function fmtRate(bps) {
  const n = Number(bps) || 0;
  if (n >= 1024 * 1024 * 10) return (n / (1024 * 1024)).toFixed(0) + 'M/s';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + 'M/s';
  if (n >= 1024) return (n / 1024).toFixed(0) + 'K/s';
  return n.toFixed(0) + 'B/s';
}

function fmtUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function fmtReset(resetsAt, fallback) {
  if (fallback) return fallback;
  if (!resetsAt) return '';
  const diffSec = Math.floor((Number(resetsAt) - Date.now()) / 1000);
  if (diffSec <= 0) return 'now';
  const d = Math.floor(diffSec / 86400);
  const h = Math.floor((diffSec % 86400) / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function setTempPill(el, temp) {
  if (!el) return;
  if (temp == null || Number.isNaN(Number(temp))) {
    el.textContent = '--°C';
    el.className = 'temp-pill mono';
    return;
  }
  const t = Number(temp);
  el.textContent = `${t.toFixed(0)}°C`;
  el.className = 'temp-pill mono' + (t >= 85 ? ' hot' : t >= 70 ? ' warm' : '');
}

function pushHist(key, val) {
  const arr = hist[key];
  arr.push(Number.isFinite(val) ? Math.max(0, val) : 0);
  if (arr.length > MAX_POINTS) arr.shift();
}

function svgSpark(series, stroke, fillId, maxVal = 100, secondSeries = null, stroke2 = null) {
  const w = 240;
  const h = 48;
  const padY = 3;
  const top = Math.max(maxVal, ...series, ...(secondSeries || []), 1);
  const toPts = (arr) => arr.map((v, i) => {
    const x = (i / Math.max(1, arr.length - 1)) * w;
    const y = h - padY - (Math.min(top, Math.max(0, v)) / top) * (h - padY * 2);
    return [x, y];
  });
  const pts = toPts(series);
  const pathD = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
  const areaD = `${pathD} L${w},${h} L0,${h} Z`;
  let extra = '';
  if (secondSeries && stroke2) {
    const pts2 = toPts(secondSeries);
    const d2 = pts2.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    extra = `<path d="${d2}" fill="none" stroke="${stroke2}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" opacity="0.88"/>`;
  }
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
    <defs>
      <linearGradient id="${fillId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${stroke}" stop-opacity="0.28"/>
        <stop offset="100%" stop-color="${stroke}" stop-opacity="0.01"/>
      </linearGradient>
    </defs>
    <path d="${areaD}" fill="url(#${fillId})"/>
    <path d="${pathD}" fill="none" stroke="${stroke}" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round"/>
    ${extra}
  </svg>`;
}

// ---------------- Clock ----------------
function tickClock() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const hm = `${hh}:${mm}`;
  $('clockHM').textContent = hm;
  $('clockSec').textContent = `:${ss}`;
  const dateStr = now.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  $('clockDate').textContent = dateStr;
  $('nightClock').textContent = hm;
  $('nightDate').textContent = dateStr;
  tickPomodoro();
}

// ---------------- Pomodoro ----------------
const POMO_KEY = 'pb-bento-pomo';
let pomo = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(POMO_KEY) || 'null');
    if (saved && Number.isFinite(saved.remaining)) return saved;
  } catch (_) {}
  return { mode: 'FOCUS', duration: 25 * 60, remaining: 25 * 60, running: false, endAt: 0 };
})();

function savePomo() {
  try { localStorage.setItem(POMO_KEY, JSON.stringify(pomo)); } catch (_) {}
}

function renderPomo() {
  const sec = Math.max(0, Math.ceil(pomo.remaining));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  const txt = `${m}:${s}`;
  $('pomoTime').textContent = txt;
  $('pomoBig').textContent = txt;
  const isBreak = pomo.mode === 'BREAK';
  $('pomoMode').textContent = pomo.mode;
  $('pomoMode').className = 'pomo-tag' + (isBreak ? ' break' : '');
  $('pomoBigMode').textContent = pomo.mode;
  $('pomoBigMode').className = 'pomo-tag' + (isBreak ? ' break' : '');
  const lbl = pomo.running ? 'Pause' : 'Start';
  $('pomoToggle').textContent = lbl;
  $('pomoBigToggle').textContent = lbl;
}

function tickPomodoro() {
  if (!pomo.running) return;
  const rem = Math.max(0, (pomo.endAt - Date.now()) / 1000);
  pomo.remaining = rem;
  if (rem <= 0) {
    pomo.running = false;
    callBridge('buzz', 250);
    toast(`${pomo.mode} timer complete`, 3000);
    const nextBreak = pomo.mode !== 'BREAK';
    pomo.mode = nextBreak ? 'BREAK' : 'FOCUS';
    pomo.duration = nextBreak ? 5 * 60 : 25 * 60;
    pomo.remaining = pomo.duration;
    savePomo();
  }
  renderPomo();
}

function togglePomo() {
  haptic('click');
  if (pomo.running) {
    pomo.remaining = Math.max(0, (pomo.endAt - Date.now()) / 1000);
    pomo.running = false;
  } else {
    if (pomo.remaining <= 0) pomo.remaining = pomo.duration;
    pomo.endAt = Date.now() + pomo.remaining * 1000;
    pomo.running = true;
  }
  savePomo();
  renderPomo();
}

function resetPomo() {
  haptic('click');
  pomo.running = false;
  pomo.remaining = pomo.duration;
  savePomo();
  renderPomo();
}

function setPomoPreset(min, label) {
  haptic('click');
  pomo.running = false;
  pomo.mode = label;
  pomo.duration = min * 60;
  pomo.remaining = pomo.duration;
  document.querySelectorAll('.preset-btn').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.min) === min);
  });
  savePomo();
  renderPomo();
}

// ---------------- Weather (Open-Meteo) ----------------
const WX_CODES = {
  0: 'Clear', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
  45: 'Fog', 48: 'Rime fog', 51: 'Light drizzle', 53: 'Drizzle', 55: 'Dense drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 71: 'Light snow', 73: 'Snow',
  80: 'Showers', 81: 'Mod showers', 82: 'Heavy showers', 95: 'Thunderstorm',
};

async function fetchWeather() {
  const w = cfg?.weather || { city: 'Hanoi', lat: 21.0285, lon: 105.8542, unit: 'celsius' };
  const lat = Number.isFinite(Number(w.lat)) ? Number(w.lat) : 21.0285;
  const lon = Number.isFinite(Number(w.lon)) ? Number(w.lon) : 105.8542;
  const unitParam = w.unit === 'fahrenheit' ? '&temperature_unit=fahrenheit' : '';
  $('wxCity').textContent = w.city || 'Local';
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code,wind_speed_10m,is_day&daily=temperature_2m_max,temperature_2m_min&timezone=auto${unitParam}`;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return;
    const d = await res.json();
    const cur = d.current || {};
    const daily = d.daily || {};
    const temp = cur.temperature_2m != null ? Math.round(cur.temperature_2m) : null;
    $('wxTemp').textContent = temp != null ? `${temp}°` : '--°';
    $('wxDesc').textContent = WX_CODES[cur.weather_code] || 'Clear';
    const hi = daily.temperature_2m_max?.[0];
    const lo = daily.temperature_2m_min?.[0];
    $('wxRange').textContent = hi != null && lo != null ? `${Math.round(lo)}°/${Math.round(hi)}°` : '--/--°';
  } catch (_) {
    $('wxDesc').textContent = 'Offline';
  }
}

// ---------------- Phone Battery (Android Bridge) ----------------
function refreshPhoneBattery() {
  const raw = callBridge('battery');
  const el = $('phoneBat');
  if (!raw) { el.hidden = true; return; }
  try {
    const b = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (b && Number.isFinite(Number(b.level ?? b.pct))) {
      const pct = Math.round(Number(b.level ?? b.pct));
      el.textContent = `${pct}%`;
      el.classList.toggle('charging', !!b.charging);
      el.hidden = false;
    }
  } catch (_) { el.hidden = true; }
}

// ---------------- Render State ----------------
function setOnline(ok, label) {
  const dot = $('statusDot');
  dot.className = 'status-dot ' + (ok ? 'live' : 'warn');
  dot.title = label || (ok ? 'Connected' : 'Reconnecting');
}

function renderState(s) {
  lastState = s;
  lastStateAt = Date.now();
  setOnline(true, 'Live');

  if (s.cfgVersion && s.cfgVersion !== cfgVersion) {
    cfgVersion = s.cfgVersion;
    fetchConfig();
  }

  $('hostName').textContent = s.host || 'PC';
  const pc = s.pc || {};
  $('hostUptime').textContent = pc.uptimeSec != null ? `up ${fmtUptime(pc.uptimeSec)}` : '--';

  const pingMs = s.ping?.ms;
  $('topPing').textContent = pingMs != null ? `${Math.round(pingMs)} ms` : '-- ms';
  $('ovPing').textContent = pingMs != null ? `${Math.round(pingMs)}ms` : '--';

  // CPU
  const cpuPct = Number(pc.cpu);
  if (Number.isFinite(cpuPct)) {
    pushHist('cpu', cpuPct);
    $('cpuPct').textContent = cpuPct.toFixed(cpuPct < 10 ? 1 : 0);
    $('telCpuPct').textContent = `${cpuPct.toFixed(1)}%`;
  }
  setTempPill($('cpuTemp'), pc.cpuTemp);
  setTempPill($('telCpuTemp'), pc.cpuTemp);
  const cleanCpu = pc.cpuName ? pc.cpuName.replace(/^AMD\s+|^Intel\(R\)\s+Core\(TM\)\s+/i, '').replace(/\s+with\s+Radeon\s+Graphics$/i, '') : 'CPU';
  $('cpuSub').textContent = pc.cpuPower != null ? `${Math.round(pc.cpuPower)} W` : cleanCpu.slice(0, 18);
  $('cpuSpark').innerHTML = svgSpark(hist.cpu, '#2dd4bf', 'gCpu', 100);
  $('telCpuSpark').innerHTML = svgSpark(hist.cpu, '#2dd4bf', 'gTelCpu', 100);
  $('telCpuName').textContent = cleanCpu;

  // GPU
  const g = pc.gpu || (Array.isArray(pc.gpus) && pc.gpus[0]) || null;
  if (g) {
    const gu = Number(g.util);
    if (Number.isFinite(gu)) {
      pushHist('gpu', gu);
      $('gpuPct').textContent = gu.toFixed(0);
      $('telGpuPct').textContent = `${gu.toFixed(0)}%`;
    } else {
      $('gpuPct').textContent = '--';
      $('telGpuPct').textContent = '--%';
    }
    setTempPill($('gpuTemp'), g.temp);
    setTempPill($('telGpuTemp'), g.temp);
    const vramUsed = g.vramUsed != null ? Number(g.vramUsed).toFixed(1) : null;
    const vramTot = g.vramTotal != null ? Number(g.vramTotal).toFixed(0) : null;
    $('gpuSub').textContent = vramUsed && vramTot ? `${vramUsed}/${vramTot}G` : (g.clock ? `${g.clock} MHz` : 'Active');
    const cleanGpu = (g.name || 'GPU').replace(/^AMD\s+/i, '').split('/')[0].trim();
    $('telGpuName').textContent = cleanGpu;
    $('telGpuMeta').textContent = `${g.power != null ? Math.round(g.power) + 'W' : '--W'} · ${g.clock != null ? g.clock + ' MHz' : '--'} · Mem ${g.memClock != null ? g.memClock + ' MHz' : '--'}`;
    if (vramUsed && Number(g.vramTotal) > 0) {
      const vp = Math.min(100, (Number(g.vramUsed) / Number(g.vramTotal)) * 100);
      $('telGpuVramText').textContent = `${vramUsed} / ${Number(g.vramTotal).toFixed(1)} GB`;
      $('telGpuVramBar').style.width = `${vp.toFixed(1)}%`;
    }
  } else {
    $('gpuPct').textContent = '--';
    $('gpuSub').textContent = 'Warming…';
    setTempPill($('gpuTemp'), null);
  }
  $('gpuSpark').innerHTML = svgSpark(hist.gpu, '#818cf8', 'gGpu', 100);
  $('telGpuSpark').innerHTML = svgSpark(hist.gpu, '#818cf8', 'gTelGpu', 100);

  // Memory
  const ramUsed = Number(pc.ramUsedGb) || 0;
  const ramTot = Number(pc.ramTotalGb) || 0;
  const ramPct = ramTot > 0 ? Math.min(100, (ramUsed / ramTot) * 100) : 0;
  $('ramVal').textContent = `${ramUsed.toFixed(1)} / ${ramTot.toFixed(1)} GB`;
  $('ramPct').textContent = `${Math.round(ramPct)}%`;
  const rb = $('ramBar');
  rb.style.width = `${ramPct.toFixed(1)}%`;
  rb.className = 'progress-fill ' + (ramPct >= 90 ? 'red' : ramPct >= 75 ? 'amber' : 'emerald');
  const swU = Number(pc.swapUsedGb) || 0;
  const swT = Number(pc.swapTotalGb) || 0;
  $('swapVal').textContent = swT > 0 ? `Swap ${swU.toFixed(1)}G` : 'No swap';
  $('telCpuMeta').textContent = `RAM ${ramUsed.toFixed(1)}/${ramTot.toFixed(1)}G · Swap ${swU.toFixed(1)}G · up ${fmtUptime(pc.uptimeSec)}`;

  // Disk & Network
  const disks = Array.isArray(pc.disks) ? pc.disks : [];
  const sysDisk = disks.find((d) => d.isSystem) || disks[0];
  if (sysDisk) {
    const dp = sysDisk.totalGb > 0 ? Math.round((sysDisk.usedGb / sysDisk.totalGb) * 100) : 0;
    $('ovDisk').textContent = `${dp}%`;
  }
  renderDisks(disks);

  const down = Number(pc.netDownBps) || 0;
  const up = Number(pc.netUpBps) || 0;
  pushHist('down', down);
  pushHist('up', up);
  $('ovDown').textContent = fmtRate(down);
  $('ovUp').textContent = fmtRate(up);
  $('telDown').textContent = fmtRate(down);
  $('telUp').textContent = fmtRate(up);
  $('telPing').textContent = pingMs != null ? `${Math.round(pingMs)} ms` : '-- ms';
  $('telLoss').textContent = `Loss ${s.ping?.lossPct ?? 0}% · Avg ${s.ping?.avgMs != null ? Math.round(s.ping.avgMs) : '--'} ms`;
  const netMax = Math.max(1024 * 64, ...hist.down, ...hist.up);
  $('telNetSpark').innerHTML = svgSpark(hist.down, '#38bdf8', 'gNet', netMax, hist.up, '#f59e0b');

  // Audio & Media
  const a = s.audio;
  if (a && Date.now() > volDragUntil) {
    const vol = Math.max(0, Math.min(100, Math.round(Number(a.volume) || 0)));
    $('volSlider').value = String(vol);
    $('volVal').textContent = a.muted ? 'MUTE' : `${vol}%`;
    $('volMute').classList.toggle('muted', !!a.muted);
  }
  renderMedia(s.media);
}

function renderDisks(disks) {
  const el = $('telDisks');
  $('telDiskCount').textContent = `${disks.length} vol`;
  if (!disks.length) {
    el.innerHTML = '<div class="empty-note">No disk info</div>';
    return;
  }
  el.replaceChildren(...disks.map((d) => {
    const pct = d.totalGb > 0 ? Math.min(100, (d.usedGb / d.totalGb) * 100) : 0;
    const item = document.createElement('div');
    item.className = 'disk-item';
    const row = document.createElement('div');
    row.className = 'disk-row';
    const nm = document.createElement('span');
    nm.className = 'disk-name mono';
    nm.textContent = d.name || d.id || '/';
    const val = document.createElement('span');
    val.className = 'mono muted';
    val.textContent = `${Math.round(d.usedGb)} / ${Math.round(d.totalGb)}G (${Math.round(pct)}%)`;
    row.append(nm, val);
    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill ' + (pct >= 90 ? 'red' : pct >= 78 ? 'amber' : 'emerald');
    fill.style.width = `${pct.toFixed(1)}%`;
    track.appendChild(fill);
    item.append(row, track);
    return item;
  }));
}

function renderMedia(m) {
  const titleEl = $('mediaTitle');
  const artistEl = $('mediaArtist');
  const ico = $('mediaPlayIco');
  if (m && (m.title || m.track)) {
    titleEl.textContent = m.title || m.track;
    artistEl.textContent = [m.artist, m.app].filter(Boolean).join(' · ') || 'Playing';
    ico.innerHTML = m.playing
      ? '<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>'
      : '<path d="M8 5v14l11-7z"/>';
  } else {
    titleEl.textContent = 'No media playing';
    artistEl.textContent = 'Audio ready';
    ico.innerHTML = '<path d="M8 5v14l11-7z"/>';
  }
}

// ---------------- Quotas & Sessions ----------------
function shortQuotaError(err) {
  const s = String(err || '');
  if (/sign in/i.test(s)) return 'Sign in';
  if (/no quota/i.test(s)) return 'No data';
  return s.slice(0, 22);
}

function makeQuotaNode(p, expanded = false) {
  const limits = Array.isArray(p.limits) ? (expanded ? p.limits : p.limits.slice(0, 2)) : [];
  const box = document.createElement('div');
  const idLower = String(p.id || p.name || '').toLowerCase();
  const dotCls = 'q-dot ' + (idLower.includes('claude') ? 'claude' : idLower.includes('codex') ? 'codex' : idLower.includes('anti') ? 'antigravity' : idLower.includes('open') ? 'opencode' : '');

  if (!limits.length) {
    box.className = 'q-item compact-idle';
    const name = document.createElement('div');
    name.className = 'q-name';
    const dot = document.createElement('span');
    dot.className = dotCls;
    const title = document.createElement('span');
    title.textContent = p.name || p.id || 'AI';
    name.append(dot, title);
    const badge = document.createElement('span');
    badge.className = 'q-badge mono';
    badge.textContent = p.error ? shortQuotaError(p.error) : (p.extra || 'Idle');
    box.append(name, badge);
    return box;
  }

  box.className = 'q-item';
  const head = document.createElement('div');
  head.className = 'q-head';
  const name = document.createElement('div');
  name.className = 'q-name';
  const dot = document.createElement('span');
  dot.className = dotCls;
  const title = document.createElement('span');
  title.textContent = p.name || p.id || 'AI';
  name.append(dot, title);
  const badge = document.createElement('span');
  badge.className = 'q-badge mono live';
  badge.textContent = (p.plan && p.plan.toLowerCase() !== idLower) ? p.plan : 'Live';
  head.append(name, badge);
  box.appendChild(head);

  const grid = document.createElement('div');
  if (expanded && limits.length > 2) grid.className = 'q-grid-compact';
  for (const lim of limits) {
    const pct = Math.max(0, Math.min(100, Number(lim.percent) || 0));
    const row = document.createElement('div');
    row.className = 'q-bar-row';
    const meta = document.createElement('div');
    meta.className = 'q-bar-meta mono';
    const lbl = document.createElement('span');
    lbl.textContent = (lim.label || 'Usage').replace('Claude/GPT', 'C/G').replace('Gemini', 'Gem');
    const rhs = document.createElement('span');
    const rst = fmtReset(lim.resetsAt, lim.resetDescription);
    rhs.textContent = `${Math.round(pct)}%${rst ? ' · ' + rst : ''}`;
    meta.append(lbl, rhs);
    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill ' + (pct >= 90 ? 'red' : pct >= 70 ? 'amber' : '');
    fill.style.width = `${pct.toFixed(1)}%`;
    track.appendChild(fill);
    row.append(meta, track);
    grid.appendChild(row);
  }
  box.appendChild(grid);
  return box;
}

function sortedQuotas() {
  return [...lastQuotas].sort((a, b) => {
    const al = Array.isArray(a.limits) && a.limits.length > 0 ? 0 : 1;
    const bl = Array.isArray(b.limits) && b.limits.length > 0 ? 0 : 1;
    return al - bl;
  });
}

function renderAI() {
  const sessions = Array.isArray(lastWork?.sessions) ? lastWork.sessions : [];
  const activeCount = sessions.length;
  const countEl = $('aiCount');
  countEl.textContent = `${activeCount} active`;
  countEl.classList.toggle('active', activeCount > 0);
  $('sessCount').textContent = String(activeCount);

  const ordered = sortedQuotas();

  // Overview compact AI list
  const aiList = $('aiList');
  const nodes = [];
  for (const p of ordered.slice(0, 4)) nodes.push(makeQuotaNode(p, false));
  if (sessions.length) {
    const wrap = document.createElement('div');
    wrap.className = 'sess-chip-row';
    for (const s of sessions.slice(0, 2)) {
      const row = document.createElement('div');
      row.className = 'sess-item';
      const dot = document.createElement('span');
      dot.className = 's-dot';
      const main = document.createElement('span');
      main.className = 's-main';
      main.textContent = s.title || s.project || s.name || s.tool || 'Session';
      const meta = document.createElement('span');
      meta.className = 's-meta mono';
      meta.textContent = s.agent || s.source || s.state || '';
      row.append(dot, main, meta);
      wrap.appendChild(row);
    }
    nodes.push(wrap);
  }
  if (!nodes.length) {
    aiList.innerHTML = '<div class="empty-note">No quotas or active sessions yet.</div>';
  } else {
    aiList.replaceChildren(...nodes);
  }

  // Expanded AI view
  const exp = $('aiExpanded');
  if (!ordered.length) {
    exp.innerHTML = '<div class="empty-note">No AI quota providers reported.</div>';
  } else {
    exp.replaceChildren(...ordered.map((p) => makeQuotaNode(p, true)));
  }

  const sessEl = $('aiSessions');
  if (!sessions.length) {
    sessEl.innerHTML = '<div class="empty-note">No active coding sessions.</div>';
  } else {
    sessEl.replaceChildren(...sessions.map((s) => {
      const row = document.createElement('div');
      row.className = 'sess-item';
      const dot = document.createElement('span');
      dot.className = 's-dot';
      const main = document.createElement('span');
      main.className = 's-main';
      main.textContent = s.title || s.project || s.cwd || s.name || 'Session';
      const meta = document.createElement('span');
      meta.className = 's-meta mono';
      meta.textContent = [s.agent || s.source, s.state].filter(Boolean).join(' · ');
      row.append(dot, main, meta);
      return row;
    }));
  }
}

// ---------------- Shortcuts / Control Deck ----------------
const DECK_SVGS = {
  mute: '<path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="m22 9-6 6m0-6 6 6"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  monitoroff: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  files: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  vscode: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  browser: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  dim: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2"/>',
  default: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
};

function deckIconSvg(id) {
  const key = String(id || '').toLowerCase();
  const path = DECK_SVGS[key] || DECK_SVGS.default;
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
}

function renderShortcuts() {
  const list = Array.isArray(cfg?.shortcuts) ? cfg.shortcuts : [];
  const quick = $('quickDeck');
  const full = $('fullDeck');
  if (!list.length) {
    quick.innerHTML = '<div class="empty-note">No shortcuts</div>';
    full.innerHTML = '<div class="empty-note">Add shortcuts in Settings</div>';
    return;
  }

  const preferred = ['mute', 'terminal', 'monitoroff', 'lock'];
  const picked = [];
  for (const id of preferred) {
    const found = list.find((s) => s.id === id);
    if (found) picked.push(found);
  }
  for (const s of list) {
    if (picked.length >= 4) break;
    if (!picked.includes(s)) picked.push(s);
  }

  const makeBtn = (s, isFull) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'deck-btn' + (isFull ? ' full' : '');
    const ico = document.createElement('span');
    ico.className = 'd-ico';
    ico.innerHTML = deckIconSvg(s.id);
    const lbl = document.createElement('span');
    lbl.className = 'd-lbl';
    lbl.textContent = s.label || s.id;
    btn.append(ico, lbl);
    btn.onclick = () => (s.__local === 'dim' ? toggleNight(true) : runShortcut(s));
    return btn;
  };

  quick.replaceChildren(...picked.slice(0, 4).map((s) => makeBtn(s, false)));
  const fullItems = [...list];
  if (fullItems.length === 7) fullItems.push({ id: 'dim', label: 'Night Dim', __local: 'dim' });
  full.replaceChildren(...fullItems.slice(0, 8).map((s) => makeBtn(s, true)));
}

async function runShortcut(s) {
  haptic('click');
  try {
    await apiFetch(`/run/${encodeURIComponent(s.id)}`, { method: 'POST' });
    toast(`Ran ${s.label || s.id}`);
  } catch (_) {
    toast(`Failed: ${s.label || s.id}`);
  }
}

// ---------------- Processes ----------------
async function fetchProcs() {
  if (curView !== 1) return;
  try {
    const d = await apiFetch('/procs?top=6');
    const items = Array.isArray(d) ? d : (d.procs || d.groups || d.items || d.processes || []);
    const el = $('telProcs');
    if (!items.length) {
      el.innerHTML = '<div class="empty-note">No process data</div>';
      return;
    }
    el.replaceChildren(...items.slice(0, 6).map((p) => {
      const row = document.createElement('div');
      row.className = 'proc-row';
      const nm = document.createElement('span');
      nm.className = 'proc-name';
      nm.textContent = String(p.name || p.label || p.process || 'proc').replace(/-MainThread$/i, '');
      const cpu = document.createElement('span');
      const cv = p.cpu ?? p.cpuPct;
      const cpuNum = cv != null ? Number(cv) : null;
      cpu.className = 'proc-cpu mono' + (cpuNum != null && cpuNum < 0.1 ? ' dim' : '');
      cpu.textContent = cpuNum != null ? `${cpuNum.toFixed(1)}%` : '--';
      const mem = document.createElement('span');
      mem.className = 'proc-mem mono';
      const mb = p.memMb ?? p.rssMb ?? (p.memBytes != null ? p.memBytes / 1048576 : p.ramMb);
      const gb = p.memGb ?? p.ramGb;
      mem.textContent = gb != null ? `${Number(gb).toFixed(1)}G` : (mb != null ? `${Math.round(Number(mb))}M` : '--');
      row.append(nm, cpu, mem);
      return row;
    }));
  } catch (_) {}
}

// ---------------- Calendar ----------------
async function fetchCalendar() {
  try {
    const d = await apiFetch('/calendar');
    const events = Array.isArray(d?.events) ? d.events : [];
    const el = $('calList');
    if (!events.length) {
      el.innerHTML = '<div class="empty-note">No upcoming events.</div>';
      return;
    }
    el.replaceChildren(...events.slice(0, 5).map((ev) => {
      const item = document.createElement('div');
      item.className = 'cal-item';
      const t = document.createElement('div');
      t.className = 'cal-time mono';
      t.textContent = ev.start ? new Date(ev.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : (ev.allDay ? 'All day' : '');
      const title = document.createElement('div');
      title.className = 'cal-title';
      title.textContent = ev.title || ev.summary || 'Event';
      item.append(t, title);
      return item;
    }));
  } catch (_) {}
}

// ---------------- Approvals ----------------
function renderApprovals() {
  const modal = $('approvalModal');
  if (!lastApprovals.length) {
    modal.hidden = true;
    return;
  }
  const ap = lastApprovals[0];
  $('apSource').textContent = (ap.source || 'AI AGENT').toUpperCase();
  $('apCount').textContent = `${lastApprovals.length} waiting`;
  $('apProject').textContent = ap.project || ap.cwd || 'Approval required';
  $('apTool').textContent = ap.tool || ap.kind || 'action';
  $('apDetail').textContent = ap.detail || '';
  $('apAlways').hidden = !ap.always;
  modal.hidden = false;
  callBridge('buzz', 90);
}

async function fetchApprovals() {
  try {
    const d = await apiFetch('/approvals');
    lastApprovals = Array.isArray(d?.items) ? d.items : [];
    renderApprovals();
  } catch (_) {}
}

async function decideApproval(decision) {
  const ap = lastApprovals[0];
  if (!ap) return;
  haptic('click');
  try {
    await apiFetch(`/approvals/${encodeURIComponent(ap.id)}?decision=${encodeURIComponent(decision)}`, { method: 'POST' });
    lastApprovals.shift();
    renderApprovals();
    toast(`Sent: ${decision}`);
  } catch (_) {
    toast('Decision allowed from phone port only');
  }
}

// ---------------- Fetchers ----------------
async function fetchConfig() {
  try {
    const d = await apiFetch('/config');
    cfg = d.config || d;
    cfgVersion = d.version || cfgVersion;
    renderShortcuts();
    fetchWeather();
  } catch (_) {}
}

async function fetchQuotas() {
  try {
    const d = await apiFetch('/quotas?panel=1');
    lastQuotas = Array.isArray(d?.providers) ? d.providers : [];
    renderAI();
  } catch (_) {}
}

// ---------------- View Navigation ----------------
function goView(idx) {
  const target = (idx + 3) % 3;
  if (target === curView) return;
  curView = target;
  haptic('tick');
  document.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.view) === curView);
  });
  document.querySelectorAll('.view').forEach((v) => {
    const vi = Number(v.dataset.view);
    v.classList.toggle('active', vi === curView);
    v.classList.toggle('left', vi < curView);
  });
  if (curView === 1) fetchProcs();
  if (curView === 2) { fetchQuotas(); fetchCalendar(); }
}

// ---------------- Night Mode ----------------
function toggleNight(on) {
  nightActive = on;
  $('nightOverlay').hidden = !on;
  callBridge('setBrightness', on ? 0.02 : -1);
}

// ---------------- Real-time Transport ----------------
window.onAgentStream = (event, data) => {
  if (event === 'open') { streamOn = true; setOnline(true, 'USB/Wi-Fi Stream'); return; }
  if (event === 'close') { streamOn = false; setOnline(false, 'Disconnected'); return; }
  let d;
  try { d = JSON.parse(data); } catch (_) { return; }
  if (event === 'state') renderState(d);
  else if (event === 'work') { lastWork = d || { sessions: [] }; renderAI(); }
  else if (event === 'event' && String(d?.kind || d?.type || '').includes('approval')) fetchApprovals();
};

function startBrowserStream() {
  if (IN_ANDROID || typeof EventSource === 'undefined') return;
  let es;
  const connect = () => {
    try {
      es = new EventSource(API + '/stream');
      es.onopen = () => { streamOn = true; setOnline(true, 'Live SSE'); };
      es.onerror = () => { streamOn = false; setOnline(false, 'Reconnecting…'); };
      es.addEventListener('state', (e) => {
        streamOn = true;
        try { renderState(JSON.parse(e.data)); } catch (_) {}
      });
      es.addEventListener('work', (e) => {
        try { lastWork = JSON.parse(e.data); renderAI(); } catch (_) {}
      });
      es.addEventListener('event', (e) => {
        try {
          const ev = JSON.parse(e.data);
          if (String(ev?.kind || ev?.type || '').includes('approval')) fetchApprovals();
        } catch (_) {}
      });
    } catch (_) {}
  };
  connect();
}

async function pollFallback() {
  const stale = Date.now() - lastStateAt > 3500;
  if (!streamOn || stale) {
    try {
      const s = await apiFetch('/state');
      renderState(s);
    } catch (_) {
      setOnline(false, 'Agent unreachable');
    }
  }
}

// ---------------- Event Wiring ----------------
function bindEvents() {
  document.querySelectorAll('.seg-btn').forEach((b) => {
    b.onclick = () => goView(Number(b.dataset.view));
  });

  $('nightBtn').onclick = () => { haptic('click'); toggleNight(true); };
  $('nightOverlay').onclick = () => { haptic('click'); toggleNight(false); };
  $('connBtn').onclick = () => {
    haptic('click');
    if (IN_ANDROID) callBridge('connectionSettings');
    else window.open('/', '_blank');
  };

  $('pomoMode').onclick = () => setPomoPreset(pomo.mode === 'BREAK' ? 25 : 5, pomo.mode === 'BREAK' ? 'FOCUS' : 'BREAK');
  $('pomoToggle').onclick = togglePomo;
  $('pomoReset').onclick = resetPomo;
  $('pomoBigToggle').onclick = togglePomo;
  $('pomoBigReset').onclick = resetPomo;
  document.querySelectorAll('.preset-btn').forEach((b) => {
    b.onclick = () => setPomoPreset(Number(b.dataset.min), b.dataset.label);
  });

  const mediaAction = async (act) => {
    haptic('click');
    try { await apiFetch(`/media/${act}`, { method: 'POST' }); } catch (_) { toast('No active player'); }
  };
  $('mediaPrev').onclick = () => mediaAction('prev');
  $('mediaPlay').onclick = () => mediaAction('playpause');
  $('mediaNext').onclick = () => mediaAction('next');

  $('volMute').onclick = async () => {
    haptic('click');
    try {
      const r = await apiFetch('/volume?op=mute', { method: 'POST' });
      if (r && r.volume != null) {
        $('volSlider').value = String(r.volume);
        $('volVal').textContent = r.muted ? 'MUTE' : `${r.volume}%`;
        $('volMute').classList.toggle('muted', !!r.muted);
      }
    } catch (_) {}
  };

  const slider = $('volSlider');
  slider.addEventListener('pointerdown', () => { volDragUntil = Date.now() + 2000; });
  slider.addEventListener('input', () => {
    volDragUntil = Date.now() + 1200;
    const v = Number(slider.value);
    $('volVal').textContent = `${v}%`;
    $('volMute').classList.remove('muted');
    clearTimeout(volDebounce);
    volDebounce = setTimeout(() => {
      apiFetch(`/volume?level=${v}`, { method: 'POST' }).catch(() => {});
    }, 90);
  });

  $('aiRefreshBtn').onclick = () => { haptic('click'); fetchQuotas(); toast('Quotas refreshed'); };
  $('deckRefresh').onclick = () => { haptic('click'); fetchConfig(); toast('Shortcuts synced'); };

  $('apDeny').onclick = () => decideApproval('deny');
  $('apAlways').onclick = () => decideApproval('always');
  $('apAllow').onclick = () => decideApproval('allow');

  // Swipe left/right to flip views (ignore range slider drags)
  let touchX = null;
  let touchY = null;
  const pager = $('pager');
  pager.addEventListener('touchstart', (e) => {
    if (e.target.closest('input[type="range"]')) { touchX = null; return; }
    touchX = e.touches[0].clientX;
    touchY = e.touches[0].clientY;
  }, { passive: true });
  pager.addEventListener('touchend', (e) => {
    if (touchX == null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    const dy = e.changedTouches[0].clientY - touchY;
    touchX = null;
    if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      goView(curView + (dx < 0 ? 1 : -1));
    }
  }, { passive: true });

  // Keyboard & Android hardware keys
  window.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') goView(curView + 1);
    else if (e.key === 'ArrowLeft') goView(curView - 1);
    else if (e.key === 'Escape' && nightActive) toggleNight(false);
  });
  window.onAndroidKey = (k) => {
    if (k === 'next' || k === 'down') goView(curView + 1);
    else if (k === 'prev' || k === 'up') goView(curView - 1);
  };
  window.onAndroidBack = () => {
    if (nightActive) { toggleNight(false); return; }
    if (curView !== 0) goView(0);
  };
  window.onAppPause = (paused) => {
    if (!paused) { pollFallback(); refreshPhoneBattery(); }
  };
}

// ---------------- Boot ----------------
bindEvents();
renderPomo();
tickClock();
refreshPhoneBattery();
fetchConfig();
fetchQuotas();
fetchApprovals();
fetchCalendar();
startBrowserStream();
pollFallback();

setInterval(tickClock, 1000);
setInterval(pollFallback, 1500);
setInterval(fetchQuotas, 20000);
setInterval(fetchApprovals, 3000);
setInterval(fetchProcs, 3000);
setInterval(fetchCalendar, 60000);
setInterval(fetchWeather, 15 * 60 * 1000);
setInterval(refreshPhoneBattery, 30000);
