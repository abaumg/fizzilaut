// Fizzilaut – Lärmampel
// Pegel = RMS des (optional A-bewerteten) Mikrofonsignals in dBFS + Kalibrier-Offset ≈ dB(A) bzw. dB SPL.
// Der Offset wird pro Mikrofon und Bewertung gespeichert.
// Anzeige: exponentielle Mittelung der Leistung (wie "Slow"-Zeitbewertung), Hysterese gegen Flackern.
// Verlauf: pro Sekunde ein Mittelungspegel (Leq 1 s), gespeichert für max. 8 h.

const DEFAULTS = { yellowAt: 55, redAt: 65, offset: 100, tau: 1.5, weighting: 'A' };
const NUMERIC = ['yellowAt', 'redAt', 'offset', 'tau'];
const HYSTERESIS = 2;          // dB unter Schwelle, bevor zurückgeschaltet wird
const GREEN_SPAN = 25;         // dB-Spanne des grünen Bereichs (für den Füllstand)
const RED_SPAN = 15;           // dB-Spanne des roten Bereichs (für den Füllstand)
const HISTORY_MAX = 8 * 3600;  // Sekunden
const SETTINGS_KEY = 'fizzilaut.settings';
const HISTORY_KEY = 'fizzilaut.history';
const UI_KEY = 'fizzilaut.ui';

const $ = (id) => document.getElementById(id);
const body = document.body;
const lamps = Object.fromEntries([...document.querySelectorAll('.lamp')].map((el) => [el.dataset.lamp, el]));

let settings = load(SETTINGS_KEY, DEFAULTS);
let ui = load(UI_KEY, { range: 1800, showHistory: true });
let history = loadHistory(); // [{t: Sekunden, db}]

let audioCtx, analyser, stream, buffer;
let power = 0;      // geglättete Leistung (Anzeige)
let secSum = 0;     // Leistungssumme der laufenden Sekunde (Verlauf)
let secN = 0;
let level = null;   // 'green' | 'yellow' | 'red'
let lastTs = 0;
let wakeLock = null;

// ---------- Speicher ----------
function load(key, defaults) {
  try { return { ...defaults, ...JSON.parse(localStorage.getItem(key) || '{}') }; }
  catch { return { ...defaults }; }
}
function store(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* voll oder gesperrt */ }
}
function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || 'null');
    if (!raw) return [];
    const cutoff = Date.now() / 1000 - HISTORY_MAX;
    return raw.t.map((t, i) => ({ t, db: raw.d[i] / 10 })).filter((p) => p.t >= cutoff);
  } catch { return []; }
}
function saveHistory() {
  store(HISTORY_KEY, { t: history.map((p) => p.t), d: history.map((p) => Math.round(p.db * 10)) });
}

// ---------- Einstellungen ----------
function fillForm() {
  for (const k of NUMERIC) $(k).value = settings[k];
  $('weighting').value = settings.weighting;
}
function readForm() {
  for (const k of NUMERIC) {
    const v = parseFloat($(k).value);
    if (Number.isFinite(v)) settings[k] = v;
  }
  if (settings.redAt <= settings.yellowAt) settings.redAt = settings.yellowAt + 1;
  setOffset(settings.offset);
  drawChart();
}

// ---------- Kalibrierung pro Mikrofon + Bewertung ----------
const calKey = () => `${settings.micId || 'default'}|${settings.weighting}`;
function setOffset(v) {
  settings.offset = Math.round(v * 10) / 10;
  settings.offsets = { ...settings.offsets, [calKey()]: settings.offset };
  store(SETTINGS_KEY, settings);
}
// lädt den gespeicherten Offset für das aktuelle Mikrofon/die aktuelle Bewertung
function applyCalibration() {
  settings.offset = settings.offsets?.[calKey()] ?? DEFAULTS.offset;
  store(SETTINGS_KEY, settings);
  $('offset').value = settings.offset;
  $('unit').textContent = settings.weighting === 'A' ? 'dB(A)' : 'dB';
}

// ---------- A-Bewertung (IEC 61672) als Kaskade dreier IIR-Filter 2. Ordnung ----------
// Analog: H(s) = K·s⁴ / ((s+ω1)²(s+ω2)(s+ω3)(s+ω4)²), digitalisiert per bilinearer Transformation,
// normiert auf 0 dB bei 1 kHz. Kaskade statt eines Filters 6. Ordnung → numerisch stabil.
function createAWeighting(ac) {
  const k = 2 * ac.sampleRate;
  const [w1, w2, w3, w4] = [20.598997, 107.65265, 737.86223, 12194.217].map((f) => 2 * Math.PI * f);
  // Polynommultiplikation (Koeffizienten in z⁻¹)
  const mul = (p, q) => {
    const r = new Array(p.length + q.length - 1).fill(0);
    p.forEach((x, i) => q.forEach((y, j) => { r[i + j] += x * y; }));
    return r;
  };
  const S = [k, -k];       // s   → k(1−z⁻¹)/(1+z⁻¹), Zähleranteil
  const ONE = [1, 1];      // (1+z⁻¹) aus dem Nenner der Substitution
  const P = (w) => [k + w, w - k]; // (s+ω)
  const sections = [
    [mul(S, S), mul(P(w1), P(w1))],
    [mul(S, S), mul(P(w2), P(w3))],
    [mul(ONE, ONE), mul(P(w4), P(w4))],
  ].map(([b, a]) => [b.map((x) => x / a[0]), a.map((x) => x / a[0])]);

  // Gesamtverstärkung bei 1 kHz bestimmen und in der letzten Stufe herausrechnen
  const om = (2 * Math.PI * 1000) / ac.sampleRate;
  const resp = (c) => c.reduce(([re, im], x, i) => [re + x * Math.cos(om * i), im - x * Math.sin(om * i)], [0, 0]);
  const gain = sections.reduce((g, [b, a]) => {
    const [br, bi] = resp(b), [ar, ai] = resp(a);
    return g * Math.hypot(br, bi) / Math.hypot(ar, ai);
  }, 1);
  sections[2][0] = sections[2][0].map((x) => x / gain);

  const nodes = sections.map(([b, a]) => ac.createIIRFilter(b, a));
  nodes.reduce((prev, n) => (prev.connect(n), n));
  return { input: nodes[0], output: nodes[nodes.length - 1] };
}

// ---------- Audio ----------
let source, aWeight;

function connectSource() {
  if (!source) return;
  source.disconnect();
  source.connect(settings.weighting === 'A' ? aWeight.input : analyser);
  power = 0; lastTs = 0; secSum = 0; secN = 0;
}

// Öffnet ein Mikrofon (deviceId leer = Standard) und hängt es an den Analyser
async function openMic(deviceId) {
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  if (deviceId) audio.deviceId = { exact: deviceId };
  let next;
  try {
    next = await navigator.mediaDevices.getUserMedia({ audio });
  } catch (err) {
    // gespeichertes Gerät nicht mehr da → Standardmikrofon
    if (deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) return openMic('');
    throw err;
  }
  source?.disconnect();
  stream?.getTracks().forEach((t) => t.stop());
  stream = next;
  source = audioCtx.createMediaStreamSource(stream);
  connectSource();
  stream.getAudioTracks().forEach((t) => (t.enabled = body.dataset.state !== 'inactive'));
  settings.micId = stream.getAudioTracks()[0]?.getSettings().deviceId || '';
  applyCalibration();
  await listMics();
}

async function listMics() {
  const sel = $('micSelect');
  const mics = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  sel.innerHTML = '';
  mics.forEach((m, i) => sel.add(new Option(m.label || `Mikrofon ${i + 1}`, m.deviceId)));
  sel.value = settings.micId;
  $('micRow').hidden = mics.length < 2;
}

// Startet direkt beim Laden. Schlägt der Mikrofonzugriff fehl, zeigt die Ampel
// den Grund; ein Klick/Tipp auf die Ampel oder die Leertaste versucht es erneut.
let ticking = false;
async function start() {
  audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
  analyser ??= Object.assign(audioCtx.createAnalyser(), { fftSize: 2048 });
  buffer ??= new Float32Array(analyser.fftSize);
  if (!aWeight) {
    aWeight = createAWeighting(audioCtx);
    aWeight.output.connect(analyser);
  }
  try {
    await openMic(settings.micId);
  } catch (err) {
    body.dataset.state = 'error';
    $('offLabel').textContent = 'Kein Mikrofon – tippen zum Wiederholen';
    return;
  }
  $('offLabel').textContent = 'Deaktiviert';
  setActive(true);
  if (!ticking) { ticking = true; requestAnimationFrame(tick); }
}

// Browser lassen Audio teils erst nach einer Nutzerinteraktion laufen
const unlockAudio = () => { if (audioCtx?.state === 'suspended' && body.dataset.state === 'active') audioCtx.resume(); };
document.addEventListener('pointerdown', unlockAudio);
document.addEventListener('keydown', unlockAudio);

// Mikrofon- bzw. Bewertungswechsel lädt sofort den dazu gespeicherten Offset
$('micSelect').addEventListener('change', (e) => openMic(e.target.value).catch(() => {}));
$('weighting').addEventListener('change', (e) => {
  settings.weighting = e.target.value;
  connectSource();
  applyCalibration();
});
navigator.mediaDevices?.addEventListener('devicechange', () => { if (stream) listMics(); });

function tick(ts) {
  if (body.dataset.state === 'active') {
    analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i];
    const p = sum / buffer.length;
    secSum += p;
    secN++;
    if (calib.measuring) { calib.sum += p; calib.n++; }

    const dt = lastTs ? (ts - lastTs) / 1000 : 0;
    power += (dt ? 1 - Math.exp(-dt / settings.tau) : 1) * (p - power);
    render(toDb(power));
  }
  lastTs = ts;
  requestAnimationFrame(tick);
}

const toDb = (pw) => 10 * Math.log10(Math.max(pw, 1e-12)) + settings.offset;

function classify(db) {
  const { yellowAt, redAt } = settings;
  if (level === 'red' && db >= redAt - HYSTERESIS) return 'red';
  if (level === 'yellow' && db >= yellowAt - HYSTERESIS && db < redAt) return 'yellow';
  if (db >= redAt) return 'red';
  if (db >= yellowAt) return 'yellow';
  return 'green';
}

// Position (0–100 %) innerhalb des Bereichs der aktiven Ampelfarbe
function fillPercent(db, lvl) {
  const { yellowAt, redAt } = settings;
  const [lo, hi] = lvl === 'green' ? [yellowAt - GREEN_SPAN, yellowAt]
    : lvl === 'yellow' ? [yellowAt, redAt] : [redAt, redAt + RED_SPAN];
  return Math.min(100, Math.max(4, ((db - lo) / (hi - lo)) * 100));
}

function render(db) {
  const next = classify(db);
  if (next !== level) {
    level = next;
    body.dataset.level = level;
  }
  lamps[level].style.setProperty('--fill', fillPercent(db, level) + '%');
  $('dbValue').textContent = Math.round(db);
  if ($('calib').open) $('calLive').textContent = db.toFixed(1);
}

// ---------- Kalibrierungs-Wizard ----------
// 1. Referenz bereitlegen  2. gleichmäßiges Geräusch, CAL_SECONDS messen, Referenzwert eintragen
// 3. neuen Offset live prüfen und übernehmen (Abbrechen stellt den alten wieder her)
const calib = { step: 1, measuring: false, sum: 0, n: 0, measured: null, oldOffset: null, noise: null };

// Die App mittelt beim Messen die Energie über CAL_SECONDS – bei A-Bewertung ist das ein LAeq.
const CAL_SECONDS = 10;
const CAL_HOWTO = {
  A: `Am Messgerät den <b>LAeq zurücksetzen</b> und gleichzeitig hier „Messen“ drücken. Nach ${CAL_SECONDS} s den <b>LAeq</b> ablesen und eintragen.`,
  Z: `Am Messgerät den Momentanpegel auf <b>Z</b> stellen. Sobald er ruhig ist, ${CAL_SECONDS} s messen und dabei den mittleren Wert ablesen.`,
};

function openCalib() {
  if (!stream) return;
  if (body.dataset.state !== 'active') setActive(true);
  Object.assign(calib, { step: 1, measuring: false, measured: null, oldOffset: settings.offset });
  const mic = $('micSelect').selectedOptions[0]?.text || 'Standardmikrofon';
  $('calMic').textContent = mic;
  $('calWeight').textContent = settings.weighting === 'A' ? 'dB(A)' : 'ungewichtet (dB Z)';
  $('calRefUnit').textContent = settings.weighting === 'A' ? 'dB(A) – ideal mit LAeq-Anzeige' : 'dB (Z/Lin)';
  $('calHowTo').innerHTML = CAL_HOWTO[settings.weighting] ?? CAL_HOWTO.Z;
  $('measureBtn').textContent = `${CAL_SECONDS} s messen`;
  $('calRef').value = '';
  $('calMeasured').textContent = '–';
  $('calProgress').textContent = '';
  showCalStep();
  $('calib').showModal();
}

function showCalStep() {
  document.querySelectorAll('#calib [data-step]').forEach((s) => (s.hidden = +s.dataset.step !== calib.step));
  $('calStepNo').textContent = calib.step;
  $('calLiveRow').hidden = calib.step === 1;
  $('calBack').hidden = calib.step === 1;
  $('calNext').textContent = calib.step === 3 ? 'Übernehmen' : 'Weiter';
  updateCalNext();
}

function updateCalNext() {
  const ref = parseFloat($('calRef').value);
  $('calNext').disabled = calib.step === 2 && !(calib.measured !== null && Number.isFinite(ref));
}

function measureCalib() {
  if (calib.measuring) return;
  Object.assign(calib, { measuring: true, sum: 0, n: 0, measured: null });
  $('measureBtn').disabled = true;
  const t0 = performance.now();
  const timer = setInterval(() => {
    const left = CAL_SECONDS - Math.floor((performance.now() - t0) / 1000);
    $('calProgress').textContent = left > 0 ? `misst … ${left} s` : '';
    if (left > 0) return;
    clearInterval(timer);
    calib.measuring = false;
    $('measureBtn').disabled = false;
    if (!calib.n) return;
    calib.measured = toDb(calib.sum / calib.n);
    $('calMeasured').textContent = calib.measured.toFixed(1);
    $('calProgress').textContent = '✓ fertig';
    $('calRef').focus();
    updateCalNext();
  }, 200);
}

function calNext() {
  if (calib.step === 2) {
    // neuer Offset = alter Offset + (Referenz − App-Messung); sofort aktiv zur Live-Kontrolle
    const ref = parseFloat($('calRef').value);
    const newOffset = calib.oldOffset + (ref - calib.measured);
    settings.offset = Math.round(newOffset * 10) / 10;
    $('calOld').textContent = calib.oldOffset.toFixed(1);
    $('calNew').textContent = settings.offset.toFixed(1);
    $('calDiff').textContent = (settings.offset - calib.oldOffset >= 0 ? '+' : '') + (settings.offset - calib.oldOffset).toFixed(1);
  }
  if (calib.step === 3) {
    setOffset(settings.offset);
    calib.oldOffset = null; // nicht mehr zurücksetzen
    $('calib').close();
    return;
  }
  calib.step++;
  showCalStep();
}

function calBack() {
  if (calib.step === 3) settings.offset = calib.oldOffset;
  calib.step--;
  showCalStep();
}

// Rosa Rauschen als gleichmäßige Testquelle (Paul-Kellet-Filter), 4 s Schleife
function toggleNoise() {
  if (calib.noise) { stopNoise(); return; }
  const len = audioCtx.sampleRate * 4;
  const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
  const d = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;    b5 = -0.7616 * b5 - w * 0.016898;
    d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  const src = audioCtx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  const gain = audioCtx.createGain();
  gain.gain.value = 0.5;
  src.connect(gain).connect(audioCtx.destination);
  src.start();
  calib.noise = src;
  $('noiseBtn').textContent = '■ Testrauschen stoppen';
}
function stopNoise() {
  calib.noise?.stop();
  calib.noise = null;
  $('noiseBtn').textContent = '▶ Testrauschen abspielen';
}

$('calib').addEventListener('close', () => {
  stopNoise();
  calib.measuring = false;
  if (calib.oldOffset !== null) settings.offset = calib.oldOffset; // abgebrochen → alter Wert
  $('offset').value = settings.offset;
});
$('calNext').addEventListener('click', calNext);
$('calBack').addEventListener('click', calBack);
$('calCancel').addEventListener('click', () => $('calib').close());
$('measureBtn').addEventListener('click', measureCalib);
$('noiseBtn').addEventListener('click', toggleNoise);
$('calRef').addEventListener('input', updateCalNext);

// ---------- Aktivieren / Deaktivieren ----------
function setActive(on) {
  if (!stream) return;
  stream.getAudioTracks().forEach((t) => (t.enabled = on));
  if (on) {
    audioCtx.resume();
    power = 0; lastTs = 0; secSum = 0; secN = 0;
    body.dataset.state = 'active';
    $('toggleBtn').textContent = '⏻ Deaktivieren';
    requestWakeLock();
  } else {
    audioCtx.suspend();
    body.dataset.state = 'inactive';
    $('dbValue').textContent = '--';
    $('toggleBtn').textContent = '⏻ Aktivieren';
  }
}
const toggleActive = () => {
  if (body.dataset.state === 'error') start();
  else if (body.dataset.state !== 'idle') setActive(body.dataset.state !== 'active');
};

// ---------- Verlauf: Sekundenwerte sammeln ----------
setInterval(() => {
  if (body.dataset.state === 'active' && secN > 0) {
    history.push({ t: Math.floor(Date.now() / 1000), db: toDb(secSum / secN) });
    const cutoff = Date.now() / 1000 - HISTORY_MAX;
    while (history.length && history[0].t < cutoff) history.shift();
  }
  secSum = 0; secN = 0;
  drawChart();
}, 1000);
setInterval(saveHistory, 15000);
window.addEventListener('pagehide', saveHistory);

// ---------- Verlauf: Zeichnen ----------
const canvas = $('chart');
const ctx = canvas.getContext('2d');
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
// Farben erst beim Zeichnen lesen: Safari führt das Modul teils aus, bevor style.css greift
// (dann liefert getComputedStyle leere Strings und Canvas malt alles schwarz).
const COLOR_FALLBACK = { green: '#34c759', yellow: '#ffcc00', red: '#ff3b30', muted: '#8a929c' };
const COLORS = {};
function readColors() {
  for (const k in COLOR_FALLBACK) COLORS[k] = css('--' + k) || COLOR_FALLBACK[k];
}
const PAD = { l: 34, r: 10, t: 8, b: 20 };
const fmt = (t, sec) => new Date(t * 1000).toLocaleTimeString('de-DE',
  sec ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : { hour: '2-digit', minute: '2-digit' });

function yRange() {
  return [Math.floor((settings.yellowAt - GREEN_SPAN) / 5) * 5, Math.ceil((settings.redAt + RED_SPAN + 5) / 5) * 5];
}
function levelOf(db) {
  return db >= settings.redAt ? 'red' : db >= settings.yellowAt ? 'yellow' : 'green';
}

let geom = null; // für Tooltip

function drawChart() {
  if (!ui.showHistory) return;
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  readColors();

  const now = Date.now() / 1000;
  const range = ui.range;
  const t0 = now - range;
  const [yMin, yMax] = yRange();
  const pw = W - PAD.l - PAD.r, ph = H - PAD.t - PAD.b;
  const x = (t) => PAD.l + ((t - t0) / range) * pw;
  const y = (db) => PAD.t + (1 - (Math.min(yMax, Math.max(yMin, db)) - yMin) / (yMax - yMin)) * ph;
  geom = { x, y, t0, range, pw };

  // Zonen-Hintergrund
  const bands = [['green', yMin, settings.yellowAt], ['yellow', settings.yellowAt, settings.redAt], ['red', settings.redAt, yMax]];
  for (const [c, lo, hi] of bands) {
    ctx.fillStyle = COLORS[c] + '1f';
    ctx.fillRect(PAD.l, y(hi), pw, y(lo) - y(hi));
  }

  // Schwellenlinien + Y-Beschriftung
  ctx.font = '11px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.setLineDash([4, 4]);
  ctx.lineWidth = 1;
  for (const [c, v] of [['yellow', settings.yellowAt], ['red', settings.redAt]]) {
    ctx.strokeStyle = COLORS[c] + 'aa';
    ctx.beginPath(); ctx.moveTo(PAD.l, y(v)); ctx.lineTo(W - PAD.r, y(v)); ctx.stroke();
    ctx.fillStyle = COLORS[c];
    ctx.fillText(v, PAD.l - 6, y(v));
  }
  ctx.setLineDash([]);
  ctx.fillStyle = COLORS.muted;
  ctx.fillText(yMin, PAD.l - 6, y(yMin) - 4);
  ctx.fillText(yMax, PAD.l - 6, y(yMax) + 4);

  // X-Achse: Uhrzeiten an "runden" Zeitpunkten
  const step = { 300: 60, 1800: 300, 7200: 900, 28800: 3600 }[range] || range / 6;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.strokeStyle = 'rgba(255,255,255,0.07)';
  const tzOff = new Date().getTimezoneOffset() * 60;
  for (let t = Math.ceil((t0 - tzOff) / step) * step + tzOff; t <= now; t += step) {
    const xx = x(t);
    ctx.beginPath(); ctx.moveTo(xx, PAD.t); ctx.lineTo(xx, PAD.t + ph); ctx.stroke();
    if (xx > PAD.l + 18 && xx < W - PAD.r - 18) ctx.fillText(fmt(t), xx, PAD.t + ph + 5);
  }

  // Daten: bei vielen Punkten pro Pixel auf Maximum je Pixel reduzieren
  const pts = history.filter((p) => p.t >= t0);
  let series;
  if (pts.length > pw) {
    const buckets = new Array(Math.ceil(pw)).fill(null);
    for (const p of pts) {
      const i = Math.min(buckets.length - 1, Math.floor(((p.t - t0) / range) * pw));
      if (!buckets[i] || p.db > buckets[i].db) buckets[i] = p;
    }
    series = buckets;
  } else {
    series = [];
    pts.forEach((p, i) => {
      if (i && p.t - pts[i - 1].t > 2.5) series.push(null); // Lücke (deaktiviert)
      series.push(p);
    });
  }

  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  for (let i = 1; i < series.length; i++) {
    const a = series[i - 1], b = series[i];
    if (!a || !b) continue;
    ctx.strokeStyle = COLORS[levelOf(Math.max(a.db, b.db))];
    ctx.beginPath(); ctx.moveTo(x(a.t), y(a.db)); ctx.lineTo(x(b.t), y(b.db)); ctx.stroke();
  }

  // Statistik für den gewählten Zeitraum
  if (pts.length) {
    const secs = { green: 0, yellow: 0, red: 0 };
    pts.forEach((p) => secs[levelOf(p.db)]++);
    const share = (c) => Math.round((secs[c] / pts.length) * 100);
    $('histInfo').textContent = `· Grün ${share('green')} % · Gelb ${share('yellow')} % · Rot ${share('red')} %`;
  } else {
    $('histInfo').textContent = '';
  }
}

// Tooltip
canvas.addEventListener('pointermove', (e) => {
  if (!geom) return;
  const rect = canvas.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const t = geom.t0 + ((px - PAD.l) / geom.pw) * geom.range;
  let best = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const p = history[i];
    if (!best || Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    if (p.t < t - 5) break;
  }
  const tip = $('tooltip');
  if (!best || Math.abs(best.t - t) > Math.max(5, geom.range / geom.pw * 3)) { tip.hidden = true; return; }
  tip.hidden = false;
  tip.textContent = `${fmt(best.t, true)} · ${Math.round(best.db)} dB`;
  tip.style.left = Math.min(rect.width - 70, Math.max(70, px)) + 'px';
});
canvas.addEventListener('pointerleave', () => ($('tooltip').hidden = true));

function applyUi() {
  body.classList.toggle('no-history', !ui.showHistory);
  document.querySelectorAll('.ranges button[data-range]').forEach((b) => b.classList.toggle('on', +b.dataset.range === ui.range));
  store(UI_KEY, ui);
  requestAnimationFrame(drawChart);
}
new ResizeObserver(drawChart).observe(canvas);

// ---------- Bildschirm wach halten ----------
async function requestWakeLock() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); }
  catch { /* nicht unterstützt / verweigert */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && body.dataset.state === 'active') requestWakeLock();
});

// ---------- Vollbild ----------
function toggleFullscreen() {
  if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
  else document.exitFullscreen?.();
}

// ---------- Events ----------
$('stage').addEventListener('click', () => { if (body.dataset.state === 'error') start(); });
$('toggleBtn').addEventListener('click', toggleActive);
$('fsBtn').addEventListener('click', toggleFullscreen);
$('histBtn').addEventListener('click', () => { ui.showHistory = !ui.showHistory; applyUi(); });
$('settingsBtn').addEventListener('click', () => { fillForm(); $('settings').showModal(); });
$('settings').addEventListener('close', readForm);
$('resetBtn').addEventListener('click', () => {
  // Schwellen/Trägheit zurücksetzen; Mikrofon, Bewertung und Kalibrierungen bleiben erhalten
  const { micId, offsets, weighting, offset } = settings;
  settings = { ...DEFAULTS, micId, offsets, weighting, offset };
  fillForm();
});
$('calibBtn').addEventListener('click', () => { $('settings').close(); openCalib(); });
const clearHistory = () => { history = []; saveHistory(); drawChart(); };
$('clearHistBtn').addEventListener('click', clearHistory);
document.querySelectorAll('.ranges button[data-range]').forEach((b) =>
  b.addEventListener('click', () => { ui.range = +b.dataset.range; applyUi(); }));
$('stage').addEventListener('dblclick', toggleFullscreen);

document.addEventListener('keydown', (e) => {
  if ($('settings').open || $('calib').open) return;
  if (e.code === 'Space') { e.preventDefault(); toggleActive(); }
  if (e.key === 'f' || e.key === 'F') toggleFullscreen();
  if (e.key === 'h' || e.key === 'H') { ui.showHistory = !ui.showHistory; applyUi(); }
  if (e.key === 'Delete') clearHistory();
});

applyUi();
start();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
