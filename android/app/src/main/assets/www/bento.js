// PhoneBox Bento Dashboard v3 — Minimalist Dark / Bento UI
// Chart-free hardware stack, BIG AI Coding monitor, BIG Pomodoro (AUTO 08:25 default).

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
let lastWork = { sessions: [] };
let lastQuotas = [];
let lastApprovals = [];
let lastStateAt = 0;
let streamOn = false;
let nightActive = false;
let pomoFullscreen = false;
let toastTimer = null;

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

function fmtSizeGB(gb) {
  const n = Number(gb) || 0;
  if (n >= 1000) return `${(n / 1024).toFixed(1)}T`;
  return `${Math.round(n)}G`;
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

function fmtHHMM(minOfDay) {
  const m = ((Math.round(minOfDay) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function fmtCountdown(sec) {
  const total = Math.max(0, Math.ceil(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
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
  $('poClock').textContent = `${hm}:${ss}`;
  tickPomodoro(now);
}

// ---------------- Pomodoro (AUTO 08:25 schedule by default) ----------------
const POMO_KEY = 'pb-bento-pomo-v2';
const DEFAULT_START_MIN = 8 * 60 + 25; // 08:25

let pomo = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(POMO_KEY) || 'null');
    if (saved && typeof saved.auto === 'boolean' && Number.isFinite(saved.focusMin)) return saved;
  } catch (_) {}
  return {
    auto: true,
    startMinOfDay: DEFAULT_START_MIN,
    focusMin: 25,
    breakMin: 5,
    phase: 'FOCUS',
    session: 1,
    duration: 25 * 60,
    remaining: 25 * 60,
    pct: 0,
    running: true,
    endAt: 0,
  };
})();

let lastAutoKey = null;

function savePomo() {
  try { localStorage.setItem(POMO_KEY, JSON.stringify(pomo)); } catch (_) {}
}

function computeAuto(now) {
  const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const startSec = (((Math.round(pomo.startMinOfDay) % 1440) + 1440) % 1440) * 60;
  const focusSec = Math.max(60, pomo.focusMin * 60);
  const breakSec = Math.max(60, pomo.breakMin * 60);
  const cycleSec = focusSec + breakSec;

  if (nowSec < startSec) {
    return { phase: 'WAIT', session: 0, remaining: startSec - nowSec, duration: startSec - nowSec, pct: 0 };
  }
  const elapsed = nowSec - startSec;
  const session = Math.floor(elapsed / cycleSec) + 1;
  const inCycle = elapsed % cycleSec;
  if (inCycle < focusSec) {
    return { phase: 'FOCUS', session, remaining: focusSec - inCycle, duration: focusSec, pct: (inCycle / focusSec) * 100 };
  }
  const bElapsed = inCycle - focusSec;
  return { phase: 'BREAK', session, remaining: breakSec - bElapsed, duration: breakSec, pct: (bElapsed / breakSec) * 100 };
}

function tickPomodoro(now = new Date()) {
  if (pomo.auto) {
    const st = computeAuto(now);
    const key = `${st.phase}:${st.session}`;
    if (lastAutoKey && lastAutoKey !== key) {
      callBridge('buzz', 220);
      toast(st.phase === 'FOCUS' ? `Focus #${st.session} started` : `Break #${st.session} started`, 3200);
    }
    lastAutoKey = key;
    pomo.phase = st.phase;
    pomo.session = st.session;
    pomo.remaining = st.remaining;
    pomo.duration = st.duration;
    pomo.pct = st.pct;
    pomo.running = true;
  } else if (pomo.running) {
    const rem = Math.max(0, (pomo.endAt - Date.now()) / 1000);
    pomo.remaining = rem;
    pomo.pct = pomo.duration > 0 ? Math.min(100, ((pomo.duration - rem) / pomo.duration) * 100) : 0;
    if (rem <= 0) {
      callBridge('buzz', 240);
      const nextBreak = pomo.phase !== 'BREAK';
      pomo.phase = nextBreak ? 'BREAK' : 'FOCUS';
      if (!nextBreak) pomo.session = (pomo.session || 1) + 1;
      pomo.duration = (nextBreak ? pomo.breakMin : pomo.focusMin) * 60;
      pomo.remaining = pomo.duration;
      pomo.pct = 0;
      pomo.endAt = Date.now() + pomo.duration * 1000;
      toast(nextBreak ? `Break #${pomo.session}` : `Focus #${pomo.session}`, 3000);
      savePomo();
    }
  }
  renderPomo();
}

function renderPomo() {
  const txt = fmtCountdown(pomo.remaining);
  const startLabel = fmtHHMM(pomo.startMinOfDay);
  const isBreak = pomo.phase === 'BREAK';
  const isWait = pomo.phase === 'WAIT';
  const badgeText = isWait ? `WAIT ${startLabel}` : `${pomo.phase} #${Math.max(1, pomo.session || 1)}`;
  const tagCls = 'pomo-tag' + (isBreak ? ' break' : isWait ? ' wait' : '');
  const barCls = 'progress-fill ' + (isBreak ? 'emerald' : isWait ? 'amber' : 'teal');
  const pct = Math.max(0, Math.min(100, Number(pomo.pct) || 0)).toFixed(1) + '%';

  $('pomoTime').textContent = txt;
  $('pomoBig').textContent = txt;
  $('poTime').textContent = txt;

  $('pomoPhase').textContent = badgeText;
  $('pomoPhase').className = tagCls;
  $('pomoBigPhase').textContent = badgeText;
  $('pomoBigPhase').className = tagCls;
  $('poPhase').textContent = badgeText;
  $('poPhase').className = tagCls + ' po-badge';

  $('pomoCard').classList.toggle('is-break', isBreak);
  $('pomoCard').classList.toggle('is-wait', isWait);

  $('pomoBar').style.width = pct;
  $('pomoBar').className = barCls;
  $('poBar').style.width = pct;
  $('poBar').className = barCls;

  $('pomoAutoBtn').textContent = `AUTO ${startLabel}`;
  $('pomoAutoBtn').classList.toggle('active', pomo.auto);
  $('pomoBigAuto').classList.toggle('active', pomo.auto);
  $('pomoStartVal').textContent = startLabel;
  $('poAuto').textContent = pomo.auto ? `Auto ${startLabel}` : 'Resume Auto';
  $('poSched').textContent = `${pomo.auto ? 'AUTO ' + startLabel : 'MANUAL'} · ${pomo.focusMin}/${pomo.breakMin}`;

  const actionLbl = pomo.auto ? 'Pause' : (pomo.running ? 'Pause' : 'Resume');
  $('pomoToggle').textContent = actionLbl;
  $('pomoToggle').classList.toggle('primary', !pomo.running || pomo.auto);
  $('poToggle').textContent = actionLbl;

  $('pomoCycleBtn').textContent = `${pomo.focusMin}/${pomo.breakMin}`;
  document.querySelectorAll('.preset-btn[data-focus]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.focus) === pomo.focusMin);
  });
}

function togglePomoPause() {
  haptic('click');
  if (pomo.auto) {
    // Drop out of auto into manual pause at current remaining seconds
    pomo.auto = false;
    pomo.running = false;
    lastAutoKey = null;
  } else if (pomo.running) {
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

function enableAutoPomo(forceOn = false) {
  haptic('click');
  pomo.auto = forceOn ? true : !pomo.auto;
  if (pomo.auto) {
    lastAutoKey = null;
    tickPomodoro(new Date());
    toast(`Auto schedule from ${fmtHHMM(pomo.startMinOfDay)}`);
  } else {
    pomo.running = true;
    pomo.endAt = Date.now() + pomo.remaining * 1000;
    toast('Manual Pomodoro mode');
  }
  savePomo();
  renderPomo();
}

function resetPomo() {
  haptic('click');
  if (pomo.auto) {
    // In auto mode, switching to manual restart of current phase gives predictable reset
    pomo.auto = false;
    lastAutoKey = null;
  }
  pomo.phase = 'FOCUS';
  pomo.duration = pomo.focusMin * 60;
  pomo.remaining = pomo.duration;
  pomo.pct = 0;
  pomo.endAt = Date.now() + pomo.duration * 1000;
  pomo.running = true;
  savePomo();
  renderPomo();
}

function setPomoCycle(focusMin, breakMin) {
  haptic('click');
  pomo.focusMin = focusMin;
  pomo.breakMin = breakMin;
  lastAutoKey = null;
  if (pomo.auto) {
    tickPomodoro(new Date());
  } else {
    pomo.duration = (pomo.phase === 'BREAK' ? breakMin : focusMin) * 60;
    pomo.remaining = pomo.duration;
    pomo.pct = 0;
    pomo.endAt = Date.now() + pomo.duration * 1000;
  }
  savePomo();
  renderPomo();
  toast(`Cycle ${focusMin}/${breakMin}`);
}

function shiftAutoStart(deltaMin) {
  haptic('click');
  if (deltaMin === 0) pomo.startMinOfDay = DEFAULT_START_MIN;
  else pomo.startMinOfDay = (((pomo.startMinOfDay + deltaMin) % 1440) + 1440) % 1440;
  pomo.auto = true;
  lastAutoKey = null;
  tickPomodoro(new Date());
  savePomo();
  toast(`Auto start: ${fmtHHMM(pomo.startMinOfDay)}`);
}

function setPomoFullscreen(on) {
  pomoFullscreen = on;
  $('pomoOverlay').hidden = !on;
  haptic('click');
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

// ---------------- Render State (Chart-free Hardware) ----------------
function setOnline(ok, label) {
  const dot = $('statusDot');
  dot.className = 'status-dot ' + (ok ? 'live' : 'warn');
  dot.title = label || (ok ? 'Connected' : 'Reconnecting');
}

function renderState(s) {
  lastStateAt = Date.now();
  setOnline(true, 'Live');

  if (s.cfgVersion && s.cfgVersion !== cfgVersion) {
    cfgVersion = s.cfgVersion;
    fetchConfig();
  }

  $('hostName').textContent = s.host || 'PC';
  const pc = s.pc || {};
  const upTxt = pc.uptimeSec != null ? `up ${fmtUptime(pc.uptimeSec)}` : '--';
  $('hostUptime').textContent = upTxt;
  $('telCpuUp').textContent = upTxt;

  const pingMs = s.ping?.ms;
  $('topPing').textContent = pingMs != null ? `${Math.round(pingMs)} ms` : '-- ms';
  $('telPing').textContent = pingMs != null ? `${Math.round(pingMs)} ms` : '-- ms';
  $('telLoss').textContent = `Loss ${s.ping?.lossPct ?? 0}% · Avg ${s.ping?.avgMs != null ? Math.round(s.ping.avgMs) : '--'} ms`;

  // CPU
  const cpuPct = Number(pc.cpu);
  const cleanCpu = pc.cpuName
    ? pc.cpuName.replace(/^AMD\s+|^Intel\(R\)\s+Core\(TM\)\s+/i, '').replace(/\s+with\s+Radeon\s+Graphics$/i, '')
    : 'CPU';
  if (Number.isFinite(cpuPct)) {
    const pctClamped = Math.max(0, Math.min(100, cpuPct));
    const cpuCls = 'progress-fill ' + (pctClamped >= 90 ? 'red' : pctClamped >= 70 ? 'amber' : 'teal');
    $('cpuPct').textContent = `${pctClamped.toFixed(pctClamped < 10 ? 1 : 0)}%`;
    $('telCpuPct').textContent = `${pctClamped.toFixed(1)}%`;
    $('cpuBar').style.width = `${pctClamped.toFixed(1)}%`;
    $('cpuBar').className = cpuCls;
    $('telCpuBar').style.width = `${pctClamped.toFixed(1)}%`;
    $('telCpuBar').className = cpuCls;
  }
  setTempPill($('cpuTemp'), pc.cpuTemp);
  setTempPill($('telCpuTemp'), pc.cpuTemp);
  $('cpuSub').textContent = pc.cpuPower != null ? `${Math.round(pc.cpuPower)} W` : cleanCpu.replace(/\s*PRO\s*/i, ' ').slice(0, 12);
  $('telCpuName').textContent = cleanCpu;

  // GPU
  const g = pc.gpu || (Array.isArray(pc.gpus) && pc.gpus[0]) || null;
  if (g) {
    const gu = Number(g.util);
    if (Number.isFinite(gu)) {
      const clamped = Math.max(0, Math.min(100, gu));
      const gCls = 'progress-fill ' + (clamped >= 90 ? 'red' : clamped >= 75 ? 'amber' : 'indigo');
      $('gpuPct').textContent = `${clamped.toFixed(0)}%`;
      $('telGpuPct').textContent = `${clamped.toFixed(0)}%`;
      $('gpuBar').style.width = `${clamped.toFixed(1)}%`;
      $('gpuBar').className = gCls;
      $('telGpuBar').style.width = `${clamped.toFixed(1)}%`;
      $('telGpuBar').className = gCls;
    } else {
      $('gpuPct').textContent = '--%';
      $('telGpuPct').textContent = '--%';
    }
    setTempPill($('gpuTemp'), g.temp);
    setTempPill($('telGpuTemp'), g.temp);
    const vramUsed = g.vramUsed != null ? Number(g.vramUsed) : null;
    const vramTot = g.vramTotal != null ? Number(g.vramTotal) : null;
    $('gpuSub').textContent = (vramUsed != null && vramTot != null) ? `${vramUsed.toFixed(1)}/${vramTot.toFixed(0)}G` : (g.clock ? `${g.clock}MHz` : 'Active');
    const cleanGpu = (g.name || 'GPU').replace(/^AMD\s+/i, '').split('/')[0].trim();
    $('telGpuName').textContent = cleanGpu;
    $('telGpuPower').textContent = g.power != null ? `${Math.round(g.power)} W` : '-- W';
    $('telGpuClock').textContent = g.clock != null ? `Core ${g.clock} MHz` : 'Core --';
    $('telGpuMemClock').textContent = g.memClock != null ? `Mem ${g.memClock} MHz` : 'Mem --';
    if (vramUsed != null && vramTot > 0) {
      const vp = Math.min(100, (vramUsed / vramTot) * 100);
      $('telGpuVramText').textContent = `${vramUsed.toFixed(1)} / ${vramTot.toFixed(1)} GB`;
      $('telGpuVramBar').style.width = `${vp.toFixed(1)}%`;
    }
  } else {
    $('gpuPct').textContent = '--%';
    $('gpuSub').textContent = 'Warming…';
    setTempPill($('gpuTemp'), null);
  }

  // Memory & Swap
  const ramUsed = Number(pc.ramUsedGb) || 0;
  const ramTot = Number(pc.ramTotalGb) || 0;
  const ramPct = ramTot > 0 ? Math.min(100, (ramUsed / ramTot) * 100) : 0;
  const ramCls = 'progress-fill ' + (ramPct >= 90 ? 'red' : ramPct >= 75 ? 'amber' : 'emerald');
  $('ramVal').textContent = `${ramUsed.toFixed(1)}/${ramTot.toFixed(0)}G`;
  $('ramPct').textContent = `${Math.round(ramPct)}%`;
  $('ramBar').style.width = `${ramPct.toFixed(1)}%`;
  $('ramBar').className = ramCls;
  $('telRamText').textContent = `${ramUsed.toFixed(1)} / ${ramTot.toFixed(1)} GB (${Math.round(ramPct)}%)`;
  $('telRamBar').style.width = `${ramPct.toFixed(1)}%`;
  $('telRamBar').className = ramCls;

  const swU = Number(pc.swapUsedGb) || 0;
  const swT = Number(pc.swapTotalGb) || 0;
  const swPct = swT > 0 ? Math.min(100, (swU / swT) * 100) : 0;
  $('swapVal').textContent = swT > 0 ? `Sw ${swU.toFixed(0)}G` : 'No sw';
  $('telSwapText').textContent = swT > 0 ? `${swU.toFixed(1)} / ${swT.toFixed(1)} GB` : 'None';
  $('telSwapBar').style.width = `${swPct.toFixed(1)}%`;

  // Disks & Network
  const disks = Array.isArray(pc.disks) ? pc.disks : [];
  const sysDisk = disks.find((d) => d.isSystem) || disks[0];
  if (sysDisk) {
    const dp = sysDisk.totalGb > 0 ? Math.min(100, (sysDisk.usedGb / sysDisk.totalGb) * 100) : 0;
    $('ovDiskPct').textContent = `${Math.round(dp)}%`;
    $('ovDiskVal').textContent = `${fmtSizeGB(sysDisk.usedGb)} / ${fmtSizeGB(sysDisk.totalGb)}`;
    $('ovDiskBar').style.width = `${dp.toFixed(1)}%`;
    $('ovDiskBar').className = 'progress-fill ' + (dp >= 90 ? 'red' : dp >= 78 ? 'amber' : 'sky');
  }
  renderDisks(disks);

  const down = Number(pc.netDownBps) || 0;
  const up = Number(pc.netUpBps) || 0;
  $('ovDown').textContent = `↓ ${fmtRate(down)}`;
  $('ovUp').textContent = `↑ ${fmtRate(up)}`;
  $('telDown').textContent = fmtRate(down);
  $('telUp').textContent = fmtRate(up);
}

function renderDisks(disks) {
  const el = $('telDisks');
  if (!disks.length) {
    el.innerHTML = '<div class="empty-note">No disk info</div>';
    return;
  }
  el.replaceChildren(...disks.slice(0, 3).map((d) => {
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
    val.textContent = `${fmtSizeGB(d.usedGb)} / ${fmtSizeGB(d.totalGb)} (${Math.round(pct)}%)`;
    row.append(nm, val);
    const track = document.createElement('div');
    track.className = 'progress-track slim';
    const fill = document.createElement('div');
    fill.className = 'progress-fill ' + (pct >= 90 ? 'red' : pct >= 78 ? 'amber' : 'emerald');
    fill.style.width = `${pct.toFixed(1)}%`;
    track.appendChild(fill);
    item.append(row, track);
    return item;
  }));
}

// ---------------- Quotas & Sessions ----------------
function shortQuotaError(err) {
  const s = String(err || '');
  if (/sign in/i.test(s)) return 'Sign in';
  if (/no quota/i.test(s)) return 'No data';
  return s.slice(0, 22);
}

function quotaDotClass(p) {
  const idLower = String(p.id || p.name || '').toLowerCase();
  if (idLower.includes('claude')) return 'q-dot claude';
  if (idLower.includes('codex')) return 'q-dot codex';
  if (idLower.includes('anti')) return 'q-dot antigravity';
  if (idLower.includes('open')) return 'q-dot opencode';
  return 'q-dot';
}

function makeLiveQuotaCard(p) {
  const box = document.createElement('div');
  box.className = 'q-item';
  const head = document.createElement('div');
  head.className = 'q-head';
  const name = document.createElement('div');
  name.className = 'q-name';
  const dot = document.createElement('span');
  dot.className = quotaDotClass(p);
  const title = document.createElement('span');
  title.textContent = p.name || p.id || 'AI';
  name.append(dot, title);
  const badge = document.createElement('span');
  badge.className = 'q-badge mono live';
  const idLower = String(p.id || p.name || '').toLowerCase();
  badge.textContent = (p.plan && p.plan.toLowerCase() !== idLower) ? p.plan : 'Live';
  head.append(name, badge);
  box.appendChild(head);

  const limits = Array.isArray(p.limits) ? p.limits : [];
  const grid = document.createElement('div');
  grid.className = limits.length > 1 ? 'q-grid-2' : '';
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
    fill.className = 'progress-fill ' + (pct >= 90 ? 'red' : pct >= 70 ? 'amber' : 'teal');
    fill.style.width = `${pct.toFixed(1)}%`;
    track.appendChild(fill);
    row.append(meta, track);
    grid.appendChild(row);
  }
  box.appendChild(grid);
  return box;
}

function makeIdleQuotaChip(p) {
  const chip = document.createElement('div');
  chip.className = 'q-item compact-idle';
  const name = document.createElement('div');
  name.className = 'q-name';
  const dot = document.createElement('span');
  dot.className = quotaDotClass(p);
  const title = document.createElement('span');
  title.textContent = p.name || p.id || 'AI';
  name.append(dot, title);
  const badge = document.createElement('span');
  badge.className = 'q-badge mono';
  badge.textContent = p.error ? shortQuotaError(p.error) : (p.extra || 'Idle');
  chip.append(name, badge);
  return chip;
}

function buildAiContent(maxSessions) {
  const live = lastQuotas.filter((p) => Array.isArray(p.limits) && p.limits.length > 0);
  const idle = lastQuotas.filter((p) => !Array.isArray(p.limits) || p.limits.length === 0);
  const sessions = Array.isArray(lastWork?.sessions) ? lastWork.sessions : [];
  const nodes = [];

  for (const p of live) nodes.push(makeLiveQuotaCard(p));
  if (idle.length) {
    const idleRow = document.createElement('div');
    idleRow.className = 'q-idle-row';
    for (const p of idle) idleRow.appendChild(makeIdleQuotaChip(p));
    nodes.push(idleRow);
  }
  if (maxSessions > 0 && sessions.length) {
    const lbl = document.createElement('div');
    lbl.className = 'ai-sess-label';
    lbl.innerHTML = '<span class="eyebrow">SESSIONS</span>';
    nodes.push(lbl);
    const wrap = document.createElement('div');
    wrap.className = 'sess-chip-row';
    for (const s of sessions.slice(0, maxSessions)) {
      const row = document.createElement('div');
      row.className = 'sess-item';
      const dot = document.createElement('span');
      dot.className = 's-dot';
      const main = document.createElement('span');
      main.className = 's-main';
      main.textContent = s.title || s.project || s.cwd || s.name || s.tool || 'Session';
      const meta = document.createElement('span');
      meta.className = 's-meta mono';
      meta.textContent = [s.agent || s.source, s.state].filter(Boolean).join(' · ');
      row.append(dot, main, meta);
      wrap.appendChild(row);
    }
    nodes.push(wrap);
  }
  return nodes;
}

function renderAI() {
  const sessions = Array.isArray(lastWork?.sessions) ? lastWork.sessions : [];
  const activeCount = sessions.length;
  const countEl = $('aiCount');
  countEl.textContent = `${activeCount} active`;
  countEl.classList.toggle('active', activeCount > 0);
  $('sessCount').textContent = String(activeCount);

  const aiList = $('aiList');
  const ovNodes = buildAiContent(3);
  if (!ovNodes.length) aiList.innerHTML = '<div class="empty-note">No quotas or active sessions yet.</div>';
  else aiList.replaceChildren(...ovNodes);

  const exp = $('aiExpanded');
  const live = lastQuotas.filter((p) => Array.isArray(p.limits) && p.limits.length > 0);
  const idle = lastQuotas.filter((p) => !Array.isArray(p.limits) || p.limits.length === 0);
  const expNodes = live.map(makeLiveQuotaCard);
  if (idle.length) {
    const idleRow = document.createElement('div');
    idleRow.className = 'q-idle-row';
    idle.forEach((p) => idleRow.appendChild(makeIdleQuotaChip(p)));
    expNodes.push(idleRow);
  }
  if (!expNodes.length) exp.innerHTML = '<div class="empty-note">No AI quota providers reported.</div>';
  else exp.replaceChildren(...expNodes);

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
  const path = DECK_SVGS[String(id || '').toLowerCase()] || DECK_SVGS.default;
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

// ---------------- Processes (Top 8 in 2-col grid) ----------------
async function fetchProcs() {
  if (curView !== 1) return;
  try {
    const d = await apiFetch('/procs?top=8');
    const items = Array.isArray(d) ? d : (d.procs || d.groups || d.items || d.processes || []);
    const el = $('telProcs');
    if (!items.length) {
      el.innerHTML = '<div class="empty-note">Warming process monitor…</div>';
      return;
    }
    el.replaceChildren(...items.slice(0, 8).map((p) => {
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
  try {
    const es = new EventSource(API + '/stream');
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

  // Pomodoro controls
  $('pomoAutoBtn').onclick = () => enableAutoPomo();
  $('pomoBigAuto').onclick = () => enableAutoPomo();
  $('pomoToggle').onclick = togglePomoPause;
  $('pomoReset').onclick = resetPomo;
  $('pomoCycleBtn').onclick = () => setPomoCycle(pomo.focusMin === 25 ? 50 : 25, pomo.focusMin === 25 ? 10 : 5);
  $('pomoHeroBtn').onclick = () => setPomoFullscreen(true);
  $('pomoExpandBtn').onclick = () => setPomoFullscreen(true);
  $('pomoBigFullscreen').onclick = () => setPomoFullscreen(true);
  $('poExit').onclick = () => setPomoFullscreen(false);
  $('poToggle').onclick = togglePomoPause;
  $('poAuto').onclick = () => enableAutoPomo(true);
  $('pomoStartMinus').onclick = () => shiftAutoStart(-5);
  $('pomoStartPlus').onclick = () => shiftAutoStart(5);
  $('pomoStartVal').onclick = () => shiftAutoStart(0);
  document.querySelectorAll('.preset-btn[data-focus]').forEach((b) => {
    b.onclick = () => setPomoCycle(Number(b.dataset.focus), Number(b.dataset.break));
  });

  // AI & Deck refresh
  $('aiRefreshBtn').onclick = () => { haptic('click'); fetchQuotas(); toast('Quotas refreshed'); };
  $('aiRefreshMini').onclick = () => { haptic('click'); fetchQuotas(); toast('Quotas refreshed'); };
  $('deckRefresh').onclick = () => { haptic('click'); fetchConfig(); toast('Shortcuts synced'); };

  // Approvals
  $('apDeny').onclick = () => decideApproval('deny');
  $('apAlways').onclick = () => decideApproval('always');
  $('apAllow').onclick = () => decideApproval('allow');

  // Swipe left/right to flip views
  let touchX = null;
  let touchY = null;
  const pager = $('pager');
  pager.addEventListener('touchstart', (e) => {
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
    else if (e.key === 'Escape') {
      if (pomoFullscreen) setPomoFullscreen(false);
      else if (nightActive) toggleNight(false);
    }
  });
  window.onAndroidKey = (k) => {
    if (k === 'next' || k === 'down') goView(curView + 1);
    else if (k === 'prev' || k === 'up') goView(curView - 1);
  };
  window.onAndroidBack = () => {
    if (pomoFullscreen) { setPomoFullscreen(false); return; }
    if (nightActive) { toggleNight(false); return; }
    if (curView !== 0) goView(0);
  };
  window.onAppPause = (paused) => {
    if (!paused) { pollFallback(); refreshPhoneBattery(); tickClock(); }
  };
}

// ---------------- Boot ----------------
bindEvents();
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
