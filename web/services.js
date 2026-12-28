/* deckhand services page: systemd status, logs, start/stop/restart.
   Loads before app.js; uses its helpers (api, esc, flash, cleanup, setNav…) at call time. */

const sv = { host: null, open: null, picking: false, busy: null, list: [], setup: null };
const svKey = (s) => `${s.scope}/${s.unit}`;
const svBase = () => `/api/hosts/${sv.host.id}/services`;
const svUnit = (s) => `${svBase()}/${s.scope}/${encodeURIComponent(s.unit)}`;
const svDot = (h) => (h === 'off' ? '' : h);

async function goServices() {
  cleanup();
  state.view = 'services';
  setNav('services');
  setCrumbs([{ label: 'services' }]);
  $note.textContent = '';
  sv.open = null; sv.picking = false; sv.busy = null;
  $app.innerHTML = '<p class="muted">Reading services…</p>';
  let hosts;
  try { hosts = await api('/api/hosts'); } catch (e) { return svFail(e); }
  if (state.view !== 'services') return;
  if (!hosts.length) {
    $app.innerHTML = '<h1>Services</h1><p class="muted">Add a host first, on the hosts page.</p>';
    return;
  }
  sv.host = (sv.host && hosts.find((h) => h.id === sv.host.id)) || hosts.find((h) => h.kind === 'local') || hosts[0];

  $app.innerHTML = `
    <div class="home-head"><div>
      <h1>Services</h1>
      <div class="muted">Programs that run outside Docker on ${hosts.length > 1
        ? `<select id="sv-host" class="mono" aria-label="Host">${hosts.map((h) => `<option value="${esc(h.id)}" ${h.id === sv.host.id ? 'selected' : ''}>${esc(h.name)}</option>`).join('')}</select>`
        : esc(sv.host.name)}. You get an alert if one of these stops or fails.</div>
    </div></div>
    <div id="sv-flash"></div>
    <div id="sv-setup"></div>
    <div id="sv-body"><p class="muted">Reading services…</p></div>
    <div id="sv-user"></div>
    <div id="sv-others"></div>
    <div class="toolbar"><button class="btn" id="sv-choose">Choose services</button><button class="btn" id="sv-perms" hidden>Set up start and stop buttons</button></div>
    <div id="sv-picker"></div>`;
  const hs = document.getElementById('sv-host');
  if (hs) hs.addEventListener('change', () => { sv.host = hosts.find((h) => h.id === hs.value); goServices(); });
  document.getElementById('sv-choose').addEventListener('click', svPicker);
  document.getElementById('sv-perms').addEventListener('click', () => svSetup(true));

  const timer = setInterval(() => { if (!sv.busy && !document.hidden) svLoad(true); }, 10_000);
  cleanups.push(() => { clearInterval(timer); svCloseLogs(); });
  await svLoad();
}

function svFail(e) {
  if (state.view === 'services') $app.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
}

async function svLoad(quiet) {
  const hostId = sv.host.id;
  let d;
  try { d = await api(svBase()); } catch (e) {
    const b = document.getElementById('sv-body');
    if (b && !quiet) b.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }
  if (state.view !== 'services' || sv.host.id !== hostId || !document.getElementById('sv-body')) return;
  sv.list = d.watched;
  sv.setup = d.sudoSetup;
  document.getElementById('sv-perms').hidden = !d.sudoSetup;
  const bad = d.watched.filter((s) => s.health === 'bad').length;
  $note.textContent = bad ? `${bad} failing` : '';
  svRender();
  document.getElementById('sv-user').innerHTML = d.userError ? `<p class="muted small">User services can't be read right now (${esc(d.userError)}). To keep them running without a login: <span class="mono">sudo loginctl enable-linger ${esc(sv.host.username)}</span></p>` : '';
  document.getElementById('sv-others').innerHTML = d.otherFailed.length ? `
    <h2>Failed, but not watched</h2>
    <div class="panel sv-list">${d.otherFailed.map((s) => `
      <div class="sv-item sv-row">
        <div class="sv-main" style="cursor:default"><span class="dot bad"></span><span><span class="sv-name">${esc(s.unit.replace(/\.service$/, ''))}</span><span class="sv-desc">${esc(s.description)}</span></span></div>
        <div class="sv-state">${svState(s)}</div><div class="sv-mem"></div>
        <div class="sv-acts"><button class="btn small" data-watch="${esc(svKey(s))}">Watch</button></div>
      </div>`).join('')}</div>` : '';
  document.querySelectorAll('#sv-others [data-watch]').forEach((b) => b.addEventListener('click', () => {
    const s = d.otherFailed.find((x) => svKey(x) === b.dataset.watch);
    svSave([...sv.list, s]);
  }));
}

function svState(s) {
  const when = s.since ? relTime(s.since).replace(' ago', '') : '';
  if (s.health === 'ok') return `${esc(s.status)}${when ? ` <span class="muted">for ${when}</span>` : ''}`;
  return `<span class="${s.health === 'bad' ? 'bad-text' : ''}">${esc(s.status)}</span>${when ? ` <span class="muted">${when} ago</span>` : ''}${s.why ? `<div class="muted small">${esc(s.why)}</div>` : ''}`;
}

/** Update rows in place, so an open log keeps streaming and focus isn't lost. */
function svRender() {
  const body = document.getElementById('sv-body');
  if (!sv.list.length) {
    svCloseLogs();
    body.innerHTML = '<p class="muted">Nothing watched yet. Use "Choose services" to pick some.</p>';
    return;
  }
  const keys = sv.list.map(svKey).join('|');
  let list = body.querySelector('.sv-list');
  if (!list || list.dataset.keys !== keys) {
    svCloseLogs(); sv.open = null;
    body.innerHTML = `<div class="panel sv-list">${sv.list.map((s, i) => `
      <div class="sv-item" data-i="${i}">
        <div class="sv-row">
          <button class="sv-main" aria-expanded="false" title="Show the log">
            <span class="dot"></span>
            <span><span class="sv-name">${esc(s.unit.replace(/\.service$/, ''))}${s.scope === 'user' ? ' <span class="chip">user</span>' : ''}</span><span class="sv-desc"></span></span>
          </button>
          <div class="sv-state"></div><div class="sv-mem"></div><div class="sv-acts"></div>
        </div>
        <div class="sv-open" hidden></div>
      </div>`).join('')}</div>`;
    list = body.querySelector('.sv-list');
    list.dataset.keys = keys;
    list.querySelectorAll('.sv-item').forEach((el) => {
      const at = () => sv.list[Number(el.dataset.i)];
      el.querySelector('.sv-main').addEventListener('click', () => svToggle(el, at()));
      el.querySelector('.sv-acts').addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]');
        if (b) svAct(at(), b.dataset.act);
      });
    });
  }
  list.querySelectorAll('.sv-item').forEach((el, i) => {
    const s = sv.list[i];
    el.querySelector('.dot').className = `dot ${svDot(s.health)}`;
    el.querySelector('.sv-desc').textContent = s.description === s.unit ? '' : s.description;
    el.querySelector('.sv-state').innerHTML = svState(s);
    el.querySelector('.sv-mem').textContent = s.memBytes ? fmtBytes(s.memBytes) : '';
    const up = s.health === 'ok' || s.health === 'warn' || s.status.startsWith('restarting');
    const btn = (a, label) => `<button class="btn small" data-act="${a}" ${sv.busy ? 'disabled' : ''}>${sv.busy === `${svKey(s)}:${a}` ? 'Working…' : label}</button>`;
    const html = !s.found ? '' : s.self ? btn('restart', 'Restart') : up ? btn('restart', 'Restart') + btn('stop', 'Stop') : btn('start', 'Start');
    const acts = el.querySelector('.sv-acts');
    if (acts.dataset.html !== html) { acts.innerHTML = html; acts.dataset.html = html; }
    const facts = el.querySelector('.sv-facts');
    if (facts) facts.innerHTML = svFacts(s);
  });
}

function svFacts(s) {
  return [
    `<span class="mono">${esc(s.unit)}</span>`,
    s.pid ? `process ${s.pid}` : '',
    s.restarts ? `restarted itself ${s.restarts} time${s.restarts === 1 ? '' : 's'}` : '',
    s.startsOnBoot === null ? '' : s.startsOnBoot ? 'starts on boot' : '<b>does not start on boot</b>',
  ].filter(Boolean).map((x) => `<span>${x}</span>`).join('');
}

// ---------------------------------------------------------------- log

let svWs = null;
function svCloseLogs() { if (svWs) { svWs.onclose = null; svWs.close(); svWs = null; } }

function svToggle(el, s) {
  const was = sv.open === svKey(s);
  svCloseLogs();
  document.querySelectorAll('.sv-open').forEach((x) => { x.hidden = true; x.innerHTML = ''; });
  document.querySelectorAll('.sv-item .sv-main').forEach((x) => x.setAttribute('aria-expanded', 'false'));
  sv.open = was ? null : svKey(s);
  if (was) return;
  el.querySelector('.sv-main').setAttribute('aria-expanded', 'true');
  const box = el.querySelector('.sv-open');
  box.hidden = false;
  box.innerHTML = `<div class="sv-facts">${svFacts(s)}</div><pre class="logbox" tabindex="0" aria-label="Log"></pre>`;
  const log = box.querySelector('.logbox');
  svWs = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${svUnit(s)}/logs`);
  svWs.onmessage = (ev) => {
    const pinned = log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
    log.append(ev.data);
    if (log.textContent.length > 400_000) log.textContent = log.textContent.slice(-300_000);
    if (pinned) log.scrollTop = log.scrollHeight;
  };
  svWs.onclose = () => { log.append('\n[log closed]\n'); };
}

// ---------------------------------------------------------------- actions

async function svAct(s, action) {
  const name = s.unit.replace(/\.service$/, '');
  if (action !== 'start' && !confirm(`${action === 'stop' ? 'Stop' : 'Restart'} ${name}?${action === 'stop' ? '\n\nIt stays off until you start it again or the server reboots.' : s.self ? '\n\nThis page reconnects in a few seconds.' : ''}`)) return;
  const say = (m, bad) => { const f = document.getElementById('sv-flash'); if (f) { f.replaceChildren(); flash(f, m, bad); } };
  sv.busy = `${svKey(s)}:${action}`;
  svRender();
  try {
    await api(`${svUnit(s)}/action`, { method: 'POST', body: JSON.stringify({ action }) })
      .catch((e) => { if (!s.self || e.data) throw e; }); // deckhand restarting drops this very request
    if (s.self) { say('Restarting deckhand…'); await svWaitBack(); say('deckhand is back.'); }
    else say(`${name} ${{ start: 'started', stop: 'stopped', restart: 'restarted' }[action]}.`);
  } catch (e) {
    say(`${name}: ${e.message}`, true);
    if (e.data && e.data.needsSudo) svSetup(true);
  }
  sv.busy = null;
  if (state.view !== 'services') return;
  svRender();
  svLoad(true);
}

async function svWaitBack() {
  let down = false;
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const ok = await fetch('/api/health').then((r) => r.ok).catch(() => false);
    if (!ok) down = true;
    else if (down || i >= 8) return;
  }
  throw new Error('no answer after 45 seconds. Check it on the server with: systemctl status deckhand');
}

function svSetup(show) {
  const el = document.getElementById('sv-setup');
  if (!el) return;
  if (!show || !sv.setup) { el.innerHTML = ''; return; }
  el.innerHTML = `
    <div class="flash">
      <b>One-time setup for the start and stop buttons.</b> System services belong to root. Run this on ${esc(sv.host.name)} to let deckhand control the ones listed here, and nothing else. Run it again after adding a system service.
      <pre class="sv-cmd">${esc(sv.setup)}</pre>
      <button class="btn small" id="sv-copy">Copy</button> <button class="btn small" id="sv-hide">Close</button>
    </div>`;
  document.getElementById('sv-copy').addEventListener('click', async (e) => {
    try { await navigator.clipboard.writeText(sv.setup); e.target.textContent = 'Copied'; } catch (_) { e.target.textContent = 'Select the text to copy it'; }
  });
  document.getElementById('sv-hide').addEventListener('click', () => svSetup(false));
  el.scrollIntoView({ block: 'nearest' });
}

// ---------------------------------------------------------------- picker

async function svSave(units) {
  try {
    await api(`${svBase()}/watched`, { method: 'PUT', body: JSON.stringify({ units: units.map(({ scope, unit }) => ({ scope, unit })) }) });
  } catch (e) { flash(document.getElementById('sv-flash'), e.message, true); return; }
  document.getElementById('sv-picker').innerHTML = '';
  svSetup(false);
  svLoad();
}

async function svPicker() {
  const el = document.getElementById('sv-picker');
  if (el.innerHTML) { el.innerHTML = ''; return; }
  el.innerHTML = '<p class="muted">Listing services…</p>';
  let all;
  try { all = await api(`${svBase()}/all`); } catch (e) { el.innerHTML = `<div class="flash error">${esc(e.message)}</div>`; return; }
  if (!el.isConnected) return;
  const chosen = new Map(sv.list.map((s) => [svKey(s), s]));
  for (const s of sv.list) if (!all.some((a) => svKey(a) === svKey(s))) all.unshift({ ...s, state: s.status });
  el.innerHTML = `
    <div class="toolbar"><input id="sv-q" placeholder="Search services" aria-label="Search services" style="flex:1;min-width:180px" />
      <button class="btn primary" id="sv-save">Save</button><button class="btn" id="sv-cancel">Cancel</button></div>
    <div class="panel sv-pick" id="sv-opts"></div>`;
  const opts = document.getElementById('sv-opts');
  const draw = () => {
    const q = document.getElementById('sv-q').value.trim().toLowerCase();
    const rows = all.filter((a) => !q || a.unit.toLowerCase().includes(q) || a.description.toLowerCase().includes(q))
      .sort((a, b) => chosen.has(svKey(b)) - chosen.has(svKey(a)));
    opts.innerHTML = rows.map((a) => `
      <label><input type="checkbox" value="${esc(svKey(a))}" ${chosen.has(svKey(a)) ? 'checked' : ''} />
        <span class="mono">${esc(a.unit.replace(/\.service$/, ''))}</span>${a.scope === 'user' ? '<span class="chip">user</span>' : ''}
        <span class="muted small">${esc(a.state)}</span></label>`).join('') || '<p class="muted pad">No service matches.</p>';
  };
  opts.addEventListener('change', (e) => {
    const a = all.find((x) => svKey(x) === e.target.value);
    if (e.target.checked) chosen.set(svKey(a), a); else chosen.delete(svKey(a));
  });
  document.getElementById('sv-q').addEventListener('input', draw);
  document.getElementById('sv-save').addEventListener('click', () => svSave([...chosen.values()]));
  document.getElementById('sv-cancel').addEventListener('click', () => { el.innerHTML = ''; });
  draw();
  document.getElementById('sv-q').focus();
}
