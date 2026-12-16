// ---------------------------------------------------------------- power page
// Loaded before app.js; uses its helpers (api, esc, $app, $note, setCrumbs,
// setNav, cleanup, cleanups, flash, state).

const PW_RANGES = [['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days']];
const pw = { host: null, range: '24h', data: null };

function pwW(n, digits = 1) { return n === null || n === undefined ? '–' : `${Number(n).toFixed(n >= 100 ? 0 : digits)} W`; }
function pwKwh(n) { return n === null || n === undefined ? '–' : `${n < 10 ? n.toFixed(2) : n.toFixed(1)} kWh`; }
function pwMoney(n, cur) { return n === null || n === undefined ? '–' : `${cur}${n < 10 ? n.toFixed(2) : n.toFixed(0)}`; }

function goPower() {
  cleanup();
  state.view = 'power';
  setNav('power');
  setCrumbs([{ label: 'power' }]);
  $note.textContent = '';
  if (location.hash !== '#power') history.replaceState(null, '', '#power');
  $app.innerHTML = '<p class="muted">Reading the power sensors…</p>';
  pwLoad(true);
}

async function pwLoad(full) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const q = new URLSearchParams({ range: pw.range, tz });
  if (pw.host) q.set('host', pw.host);
  let d;
  try { d = await api(`/api/power?${q}`); } catch (e) {
    if (state.view === 'power') $app.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }
  if (state.view !== 'power') return;
  pw.host = d.hostId;
  pw.data = d;
  if (full || !$app.querySelector('.pw')) pwRender(d); else pwRefreshLive(d);
  const timer = setTimeout(() => { if (state.view === 'power') pwLoad(false); }, 10_000);
  cleanups.push(() => clearTimeout(timer));
}

function pwNow(d) {
  const l = d.live;
  const gpu = l && l.gpu ? l.gpu.watts : null;
  const cpu = l ? l.cpuW : null;
  const other = d.settings.otherWatts || 0;
  const parts = [gpu, cpu].filter((x) => x !== null);
  const total = parts.length ? parts.reduce((a, b) => a + b, 0) + other : null;
  return { gpu, cpu, other, total };
}

function pwTiles(d) {
  const cur = d.settings.currency;
  const n = pwNow(d);
  const l = d.live;
  const models = l && l.models;
  const model = !l ? '–' : l.ollama !== 'ok' ? (l.ollama === 'missing' ? 'not found' : 'not answering') : models.length ? 'loaded' : 'unloaded';
  const modelSub = models && models.length ? esc(models.map((m) => m.name).join(', ')) : l && l.ollama === 'ok' ? 'nothing in GPU memory' : 'Ollama on this host';
  const breakdown = [
    n.gpu !== null ? `GPU ${pwW(n.gpu)}` : null,
    n.cpu !== null ? `CPU ${pwW(n.cpu)}` : null,
    n.other ? `other ~${pwW(n.other, 0)}` : null,
  ].filter(Boolean).join(' · ');
  const gpuSub = l && l.gpu ? `${esc(l.gpu.pstate)} · ${l.gpu.util}% busy · ${l.gpu.tempC ?? '–'}°C${l.gpu.fanPct !== null ? ` · fan ${l.gpu.fanPct}%` : ''}` : '';
  return `
    <div class="pw-tile panel">
      <div class="meter-label">drawing now</div>
      <div class="pw-hero">${pwW(n.total)}</div>
      <div class="muted small">${breakdown || 'no sensors readable yet'}</div>
      ${gpuSub ? `<div class="muted small">${gpuSub}</div>` : ''}
    </div>
    <div class="pw-tile panel">
      <div class="meter-label">today</div>
      <div class="pw-hero">${pwMoney(d.today.cost, cur)}</div>
      <div class="muted small">${pwKwh(d.today.kwh)}${d.today.coverage < 0.9 ? ` · measured ${Math.round(d.today.coverage * 100)}% of the day` : ''}</div>
    </div>
    <div class="pw-tile panel">
      <div class="meter-label">this month</div>
      <div class="pw-hero">${pwMoney(d.month.cost, cur)}</div>
      <div class="muted small">${pwKwh(d.month.kwh)}${d.month.coverage < 0.9 ? ` · measured ${Math.round(d.month.coverage * 100)}% so far` : ''}</div>
    </div>
    <div class="pw-tile panel">
      <div class="meter-label">AI model</div>
      <div class="pw-hero pw-model"><span class="dot ${models && models.length ? 'ok' : ''}"></span>${model}</div>
      <div class="muted small">${modelSub}</div>
    </div>`;
}

function pwRefreshLive(d) {
  const t = $app.querySelector('.pw-tiles');
  if (t) t.innerHTML = pwTiles(d);
}

function pwRender(d) {
  const cur = d.settings.currency;
  const l = d.live;
  const idle = d.idle;
  const year = (w) => (w * 24 * 365) / 1000;

  const cpuHelp = l && l.cpuAccess === 'denied' ? `
    <div class="flash pw-note">
      <b>Processor power is hidden.</b> Linux only lets root read the CPU's power sensor (RAPL). To let deckhand read it, run this once on ${esc(d.host)}:
      <pre class="pw-cmd">echo 'z /sys/class/powercap/intel-rapl:0/energy_uj 0444 - - -' | sudo tee /etc/tmpfiles.d/deckhand-rapl.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/deckhand-rapl.conf</pre>
      It survives reboots. The catch: any program on the server can then read the CPU's energy use, which in theory can leak a little information about what other programs are doing. That's fine on a single-user home server; skip it on a shared machine.
    </div>` : l && l.cpuAccess === 'missing' ? '<p class="muted small">This processor doesn\'t expose a power sensor (RAPL), so only the GPU is measured.</p>' : '';
  const gpuHelp = l && l.gpuError ? `<div class="flash error">GPU: ${esc(l.gpuError)}</div>` : '';

  let insight = '';
  if (idle.loadedIdleW !== null || idle.emptyIdleW !== null) {
    const extra = idle.extraW;
    insight = `
      <div class="pw-insight panel">
        <div>
          <div class="meter-label">keeping the model loaded</div>
          <div class="pw-insight-big">${extra === null ? 'not enough data yet' : `${extra >= 0 ? '+' : ''}${extra.toFixed(1)} W`}</div>
          <div class="muted small">${extra === null
            ? 'Needs idle time both with and without a model loaded (last 7 days).'
            : `${pwW(idle.loadedIdleW)} idle with a model loaded vs ${pwW(idle.emptyIdleW)} without · ≈ ${pwMoney(Math.max(0, year(extra)) * d.settings.rate, cur)}/year`}</div>
        </div>
        <div>
          <div class="meter-label">AI actually working</div>
          <div class="pw-insight-big">${idle.busyHoursPerDay < 1 ? `${Math.round(idle.busyHoursPerDay * 60)} min` : `${idle.busyHoursPerDay.toFixed(1)} h`}<span class="muted small"> / day</span></div>
          <div class="muted small">${idle.busyAvgW !== null ? `averaging ${pwW(idle.busyAvgW)} on the GPU while busy` : 'no busy time recorded yet'}</div>
        </div>
        <div>
          <div class="meter-label">model loaded, idle</div>
          <div class="pw-insight-big">${idle.loadedIdleHoursPerDay.toFixed(1)} h<span class="muted small"> / day</span></div>
          <div class="muted small">last 7 days</div>
        </div>
      </div>`;
  }

  const dayRows = d.days.map((x) => `
    <tr>
      <td>${esc(new Date(`${x.day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }))}${x.minutes < 1380 ? ' <span class="muted small">(partial)</span>' : ''}</td>
      <td class="num mono">${pwKwh(x.kwh)}</td>
      <td class="num mono">${pwMoney(x.cost, cur)}</td>
      <td class="num mono">${pwKwh(x.gpuKwh)}</td>
      <td class="num mono">${x.cpuKwh ? pwKwh(x.cpuKwh) : '–'}</td>
      <td class="num mono">${x.busyMinutes} min</td>
    </tr>`).join('');

  $app.innerHTML = `
    <div class="pw">
      <div class="home-head">
        <div><h1>Power</h1><div class="muted">${d.hosts.length > 1
          ? `<select id="pw-host" class="mono">${d.hosts.map((h) => `<option value="${esc(h.id)}" ${h.id === d.hostId ? 'selected' : ''}>${esc(h.name)}</option>`).join('')}</select>`
          : esc(d.host)} · sampled every ${d.sampleSeconds}s</div></div>
        <div class="subtabs pw-ranges" style="margin-left:auto">${PW_RANGES.map(([k, label]) => `<button data-range="${k}" class="${pw.range === k ? 'active' : ''}">${label}</button>`).join('')}</div>
      </div>
      ${gpuHelp}
      <section class="pw-tiles">${pwTiles(d)}</section>
      ${cpuHelp}

      <h2 class="row-head"><span>Power over time</span><span class="head-meta">watts · ${d.bucketMinutes < 60 ? `${d.bucketMinutes}-minute` : `${d.bucketMinutes / 60}-hour`} averages · measured parts only</span></h2>
      <div class="panel pw-chart-wrap" id="pw-chart"></div>

      ${insight}

      <h2>By day</h2>
      ${dayRows ? `<div class="panel scroll-x"><table class="grid compact pw-days">
        <thead><tr><th>Day</th><th class="num">Energy</th><th class="num">Cost</th><th class="num">GPU</th><th class="num">CPU</th><th class="num">AI busy</th></tr></thead>
        <tbody>${dayRows}</tbody></table></div>` : '<p class="muted">The first day fills in as readings come in.</p>'}

      <h2>Settings</h2>
      <form class="panel pad-box pw-settings" id="pw-settings">
        <label class="inline">Electricity rate <span class="pw-money-in">${esc(cur)}<input name="rate" type="number" step="0.001" min="0" max="5" value="${d.settings.rate}" class="mono num-in" /></span> per kWh</label>
        <label class="inline">Everything else <input name="otherWatts" type="number" step="1" min="0" max="2000" value="${d.settings.otherWatts}" class="mono num-in" /> W</label>
        <label class="inline">Currency <input name="currency" maxlength="3" value="${esc(cur)}" class="mono num-in" style="width:48px" /></label>
        <button class="btn small primary" type="submit">Save</button>
        <p class="muted small" style="flex-basis:100%;margin:0">The rate is on your bill (supply plus delivery, divided by kWh). "Everything else" is an estimate for parts no sensor here can see: motherboard, RAM, drives, fans and power-supply losses, typically 20–40 W on a server like this. Leave it at 0 to count only what's measured; a smart plug would replace the guess with a real number.</p>
      </form>
    </div>`;

  pwChart(document.getElementById('pw-chart'), d);

  $app.querySelectorAll('[data-range]').forEach((b) => b.addEventListener('click', () => {
    pw.range = b.dataset.range;
    cleanup();
    pwLoad(true);
  }));
  const hs = document.getElementById('pw-host');
  if (hs) hs.addEventListener('change', () => { pw.host = hs.value; cleanup(); pwLoad(true); });
  document.getElementById('pw-settings').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api('/api/power/settings', { method: 'PUT', body: JSON.stringify({ rate: Number(f.rate.value), otherWatts: Number(f.otherWatts.value), currency: f.currency.value }) });
      cleanup();
      pwLoad(true);
    } catch (err) { flash(f, err.message, true); }
  });
}

// ---------------------------------------------------------------- chart

/** Stacked area: GPU (bottom) + CPU, model-loaded strip underneath, crosshair tooltip. */
function pwChart(el, d) {
  const pts = d.series;
  if (!pts.length) { el.innerHTML = '<p class="muted pad">No readings yet. The chart starts filling in within a minute.</p>'; return; }
  const W = Math.max(320, el.clientWidth || 900);
  const H = 240;
  const pad = { l: 46, r: 64, t: 14, b: 50 };
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const span = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 }[d.range];
  const t1 = Date.now();
  const t0 = t1 - span;
  const step = d.bucketMinutes * 60_000;
  const hasCpu = pts.some((p) => p.cpu !== null);
  const top = (p) => (p.gpu ?? 0) + (hasCpu ? (p.cpu ?? 0) : 0);
  const maxY = Math.max(20, ...pts.map(top)) * 1.12;
  const nice = (v) => { const e = 10 ** Math.floor(Math.log10(v)); return [1, 2, 2.5, 5, 10].map((m) => m * e).find((x) => x >= v / 4); };
  const tick = nice(maxY);
  const yMax = Math.ceil(maxY / tick) * tick;
  const x = (t) => pad.l + ((t - t0) / span) * iw;
  const y = (v) => pad.t + ih - (v / yMax) * ih;

  // Split into runs so gaps in the data stay gaps instead of straight lines.
  const runs = [];
  let run = [];
  for (const p of pts) {
    if (run.length && p.t - run[run.length - 1].t > step * 1.5) { runs.push(run); run = []; }
    run.push(p);
  }
  if (run.length) runs.push(run);

  const area = (r, lo, hi) => {
    const up = r.map((p) => `${x(p.t + step / 2).toFixed(1)},${y(hi(p)).toFixed(1)}`);
    const down = r.slice().reverse().map((p) => `${x(p.t + step / 2).toFixed(1)},${y(lo(p)).toFixed(1)}`);
    return `M${up.join('L')}L${down.join('L')}Z`;
  };
  const line = (r, hi) => `M${r.map((p) => `${x(p.t + step / 2).toFixed(1)},${y(hi(p)).toFixed(1)}`).join('L')}`;
  const gpuTop = (p) => p.gpu ?? 0;
  const cpuTop = (p) => (p.gpu ?? 0) + (p.cpu ?? 0);

  const grid = [];
  for (let v = 0; v <= yMax + 1e-9; v += tick) {
    grid.push(`<line x1="${pad.l}" x2="${pad.l + iw}" y1="${y(v)}" y2="${y(v)}" class="pw-grid ${v === 0 ? 'base' : ''}"/>
      <text x="${pad.l - 8}" y="${y(v) + 4}" class="pw-axis" text-anchor="end">${v}</text>`);
  }
  // Time ticks: hours for 24h, days otherwise.
  const xt = [];
  const narrow = iw < 560;
  const tickEvery = d.range === '24h' ? (narrow ? 6 : 3) * 3_600_000 : d.range === '7d' ? (narrow ? 2 : 1) * 86_400_000 : (narrow ? 10 : 5) * 86_400_000;
  const first = new Date(t0);
  first.setMinutes(0, 0, 0);
  if (d.range !== '24h') first.setHours(0);
  for (let t = first.getTime(); t <= t1; t += tickEvery) {
    if (t < t0) continue;
    const label = d.range === '24h'
      ? new Date(t).toLocaleTimeString(undefined, { hour: 'numeric' })
      : new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    xt.push(`<text x="${x(t)}" y="${pad.t + ih + 34}" class="pw-axis" text-anchor="middle">${esc(label)}</text>`);
  }

  // Model-loaded strip: a thin band under the plot wherever a model was loaded most of the bucket.
  const stripY = pad.t + ih + 8;
  const strip = pts.filter((p) => (p.loaded ?? 0) >= 0.5)
    .map((p) => `<rect x="${x(p.t).toFixed(1)}" y="${stripY}" width="${Math.max(1, x(p.t + step) - x(p.t)).toFixed(1)}" height="6" class="pw-loaded"/>`).join('');
  const anyLoadedData = pts.some((p) => p.loaded !== null);

  const last = pts[pts.length - 1];
  const labels = [];
  const gy = y(gpuTop(last) / 2);
  labels.push(`<text x="${pad.l + iw + 8}" y="${Math.min(pad.t + ih - 2, gy + 4)}" class="pw-dlabel">GPU</text>`);
  if (hasCpu && last.cpu !== null) {
    let cy = y(gpuTop(last) + (last.cpu ?? 0) / 2) + 4;
    if (Math.abs(cy - (gy + 4)) < 14) cy = gy + 4 - 14;
    labels.push(`<text x="${pad.l + iw + 8}" y="${cy}" class="pw-dlabel">CPU</text>`);
  }

  el.innerHTML = `
    <div class="pw-legend">
      <span><i class="pw-swatch gpu"></i>GPU</span>
      ${hasCpu ? '<span><i class="pw-swatch cpu"></i>CPU</span>' : '<span class="muted">CPU not measured</span>'}
      ${anyLoadedData ? '<span><i class="pw-swatch loaded"></i>AI model loaded</span>' : ''}
    </div>
    <svg class="pw-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Power over time, watts">
      ${grid.join('')}
      ${runs.map((r) => `<path d="${area(r, () => 0, gpuTop)}" class="pw-area gpu"/>`).join('')}
      ${hasCpu ? runs.map((r) => `<path d="${area(r, gpuTop, cpuTop)}" class="pw-area cpu"/>`).join('') : ''}
      ${runs.map((r) => `<path d="${line(r, gpuTop)}" class="pw-line gpu"/>`).join('')}
      ${hasCpu ? runs.map((r) => `<path d="${line(r, cpuTop)}" class="pw-line cpu"/>`).join('') : ''}
      ${strip}
      ${xt.join('')}
      ${labels.join('')}
      <line class="pw-cross" y1="${pad.t}" y2="${pad.t + ih}" x1="0" x2="0" visibility="hidden"/>
      <rect class="pw-hit" x="${pad.l}" y="${pad.t}" width="${iw}" height="${ih + 16}"/>
    </svg>
    <div class="pw-tip" hidden></div>`;

  const svg = el.querySelector('svg');
  const tip = el.querySelector('.pw-tip');
  const cross = el.querySelector('.pw-cross');
  const fmtT = (t) => new Date(t).toLocaleString(undefined, d.range === '24h'
    ? { hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const sx = ((ev.clientX - r.left) / r.width) * W;
    const t = t0 + ((sx - pad.l) / iw) * span;
    let best = null;
    for (const p of pts) if (!best || Math.abs(p.t + step / 2 - t) < Math.abs(best.t + step / 2 - t)) best = p;
    if (!best || Math.abs(best.t + step / 2 - t) > step * 2) { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); return; }
    const cx = x(best.t + step / 2);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    const total = (best.gpu ?? 0) + (best.cpu ?? 0);
    tip.innerHTML = `
      <div class="pw-tip-t">${esc(fmtT(best.t))} – ${esc(fmtT(best.t + step))}</div>
      <div><i class="pw-swatch gpu"></i>GPU <b>${pwW(best.gpu)}</b>${best.util !== null ? ` <span class="muted">${Math.round(best.util)}% busy</span>` : ''}</div>
      ${hasCpu ? `<div><i class="pw-swatch cpu"></i>CPU <b>${pwW(best.cpu)}</b></div>` : ''}
      ${hasCpu ? `<div class="muted">together ${pwW(total)}</div>` : ''}
      ${best.loaded !== null ? `<div class="muted">model ${best.loaded >= 0.5 ? 'loaded' : 'not loaded'}</div>` : ''}`;
    tip.hidden = false;
    const px = (cx / W) * r.width;
    tip.style.left = `${Math.min(r.width - tip.offsetWidth - 4, Math.max(4, px + 12))}px`;
  };
  svg.addEventListener('pointermove', move);
  svg.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); });
}
