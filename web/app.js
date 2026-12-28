/* deckhand panel. Vanilla on purpose: no build step, works from any browser on the network. */

const $app = document.getElementById('app');
const $crumbs = document.getElementById('crumbs');
const $note = document.getElementById('masthead-note');

let signedIn = false;
const state = { view: 'home', host: null, container: null, linkedAppId: null, tab: 'overview' };
let cleanups = [];

function cleanup() {
  for (const fn of cleanups) { try { fn(); } catch (_) {} }
  cleanups = [];
}

// ---------------------------------------------------------------- helpers

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function relTime(iso) {
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!t) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 90) return `${Math.round(s)}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function fmtBytes(n) {
  if (!n) return '0';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log2(n) / 10));
  return `${(n / 2 ** (10 * i)).toFixed(i ? 1 : 0)} ${u[i]}`;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  });
  if (res.status === 401) {
    renderGate();
    throw new Error('Unauthorized');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || `Request failed (${res.status})`), { data: body });
  return body;
}

function flash(el, message, isError) {
  const div = document.createElement('div');
  div.className = 'flash' + (isError ? ' error' : '');
  div.textContent = message;
  el.prepend(div);
  setTimeout(() => div.remove(), 6000);
}

function setCrumbs(parts) {
  $crumbs.innerHTML = parts
    .map((p, i) => (p.href !== undefined ? `<a href="#" data-nav="${i}">${esc(p.label)}</a>` : `<span>${esc(p.label)}</span>`))
    .join('<span class="sep">/</span>');
  $crumbs.querySelectorAll('a[data-nav]').forEach((a, idx) => {
    a.addEventListener('click', (e) => { e.preventDefault(); parts[idx].go(); });
  });
}

// ---------------------------------------------------------------- token gate

function renderGate() {
  if (document.getElementById('gate-form')) return; // already asking; keep what's typed
  signedIn = false;
  state.view = 'gate';
  cleanup();
  setCrumbs([]);
  $note.textContent = '';
  $app.innerHTML = `
    <div class="gate">
      <h1>Sign in</h1>
      <p>Enter the panel token (DECKHAND_TOKEN in the server's .env file). This browser stays signed in until you've been away for 7 days, or 30 days at most.</p>
      <div id="gate-flash"></div>
      <form class="stack panel" id="gate-form">
        <label>Token <input type="password" id="gate-token" class="mono" autocomplete="current-password" required /></label>
        <button class="btn primary" type="submit">Open panel</button>
      </form>
    </div>`;
  document.getElementById('gate-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    const err = await signIn(document.getElementById('gate-token').value.trim());
    if (!err) return goTo(location.hash.replace('#', ''));
    btn.disabled = false;
    document.getElementById('gate-flash').replaceChildren();
    flash(document.getElementById('gate-flash'), err, true);
  });
  document.getElementById('gate-token').focus();
}

/** Swap the panel token for a session cookie. Returns an error message, or '' when signed in. */
async function signIn(tok) {
  try {
    const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: tok }) });
    if (!res.ok) return (await res.json().catch(() => ({}))).error || `Sign-in failed (${res.status})`;
    signedIn = true;
    return '';
  } catch (_) { return "Can't reach deckhand."; }
}

// ---------------------------------------------------------------- hosts view

function setNav(which) {
  document.querySelectorAll('#mainnav a').forEach((a) => a.classList.toggle('active', a.dataset.go === which));
}

function goHosts() {
  state.view = 'hosts';
  setNav('hosts');
  if (location.hash !== '#hosts') history.replaceState(null, '', '#hosts');
  state.host = null;
  renderHosts();
}

async function renderHosts() {
  cleanup();
  setCrumbs([{ label: 'hosts' }]);
  $app.innerHTML = '<p class="muted">Loading hosts…</p>';
  let hosts;
  try {
    hosts = await api('/api/hosts');
  } catch (e) { return; }

  $note.textContent = `${hosts.length} host${hosts.length === 1 ? '' : 's'}`;

  $app.innerHTML = `
    <h1>Hosts</h1>
    <p class="muted">Machines deckhand can reach over SSH.</p>
    <div id="host-flash"></div>
    ${hosts.length ? `<div class="cards" id="host-cards"></div>` : `<p class="muted">No hosts yet. Add the first one below.</p>`}
    <details class="quiet" ${hosts.length ? '' : 'open'}>
      <summary>Add host</summary>
      <form class="stack panel" id="add-host">
        <label>Where does it run?
          <select name="kind" id="host-kind">
            <option value="ssh">Remote, over SSH</option>
            <option value="local">This machine, the one running deckhand</option>
          </select>
        </label>
        <label>Name <input name="name" required placeholder="prod-1" /></label>
        <div class="substack" id="ssh-fields">
          <label>Hostname or IP <input name="hostname" data-req="1" required class="mono" placeholder="203.0.113.10" /></label>
          <label>SSH port <input name="port" type="number" value="22" class="mono" /></label>
          <label>SSH user <input name="username" data-req="1" required class="mono" placeholder="deploy" /></label>
          <label>Private key (PEM) <textarea name="privateKey" rows="6" data-req="1" required placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea></label>
        </div>
        <button class="btn primary" type="submit">Add host</button>
      </form>
    </details>`;

  const cards = document.getElementById('host-cards');
  if (cards) {
    for (const h of hosts) {
      const card = document.createElement('div');
      card.className = 'panel card';
      card.innerHTML = `
        <div class="title">${esc(h.name)}</div>
        <div class="sub mono">${hostLine(h)}</div>
        <div class="card-stats" data-host-stats="${esc(h.id)}"><span class="muted">reading…</span></div>`;
      card.addEventListener('click', () => goHost(h));
      cards.appendChild(card);
      fillHostCard(h, card.querySelector('.card-stats'));
    }
  }

  const kindSel = document.getElementById('host-kind');
  const sshFields = document.getElementById('ssh-fields');
  kindSel.addEventListener('change', () => {
    const local = kindSel.value === 'local';
    sshFields.hidden = local;
    sshFields.querySelectorAll('[data-req]').forEach((i) => { i.required = !local; });
  });

  document.getElementById('add-host').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    btn.textContent = 'Connecting…';
    const f = new FormData(e.target);
    const local = f.get('kind') === 'local';
    try {
      const made = await api('/api/hosts', {
        method: 'POST',
        body: JSON.stringify(local ? { kind: 'local', name: f.get('name') } : {
          kind: 'ssh',
          name: f.get('name'), hostname: f.get('hostname'), port: Number(f.get('port')),
          username: f.get('username'), privateKey: f.get('privateKey'),
        }),
      });
      flash(document.getElementById('host-flash'),
        made.docker ? `Added ${made.name}. Docker ${made.docker} detected.` : `Added ${made.name}. No docker socket reachable; check that the ${local ? 'user running deckhand' : 'SSH user'} is in the docker group.`);
      renderHosts();
    } catch (err) {
      flash(document.getElementById('host-flash'), err.message, true);
      btn.disabled = false;
      btn.textContent = 'Add host';
    }
  });
}

async function fillHostCard(h, el) {
  try {
    const st = await api(`/api/hosts/${h.id}/stats`);
    if (!st.reachable && !st.total) { el.innerHTML = '<span class="bad-text">unreachable</span>'; return; }
    const sys = st.system && !st.system.error ? st.system : null;
    const memPct = sys && sys.mem ? ((sys.mem.totalBytes - sys.mem.availableBytes) / sys.mem.totalBytes) * 100 : null;
    const root = sys ? sys.disks.find((d) => !d.error) : null;
    const diskPct = root ? ((root.totalBytes - root.freeBytes) / root.totalBytes) * 100 : null;
    const mini = (label, p) => `
      <span class="mini"><span class="mini-label">${label}</span>
        <span class="bar"><i class="${level(p)}" style="width:${Math.min(100, p ?? 0)}%"></i></span>
        <span class="mini-val">${pct(p)}</span></span>`;
    el.innerHTML = `
      <div class="card-line">
        <span class="dot ${st.unhealthy ? 'bad' : st.running === st.total ? 'ok' : 'warn'}"></span>
        <span>${st.running}/${st.total} running${st.unhealthy ? ` · <span class="bad-text">${st.unhealthy} unhealthy</span>` : ''}</span>
      </div>
      ${sys ? `<div class="minis">${mini('cpu', sys.cpuPercent)}${mini('mem', memPct)}${root ? mini('disk', diskPct) : ''}</div>` : ''}`;
  } catch (e) {
    el.innerHTML = `<span class="bad-text">${esc(e.message)}</span>`;
  }
}

// ---------------------------------------------------------------- host view

function goHost(host) {
  state.view = 'host';
  setNav('hosts');
  state.host = host;
  renderHost();
}

function stateDot(s) {
  if (s === 'running') return 'ok';
  if (s === 'restarting' || s === 'paused' || s === 'created') return 'warn';
  return 'bad';
}

function hostLine(h) {
  return h.kind === 'local'
    ? `this machine · ${esc(h.hostname)}`
    : `${esc(h.username)}@${esc(h.hostname)}:${h.port}`;
}

async function renderHost() {
  cleanup();
  const h = state.host;
  setCrumbs([{ label: 'hosts', href: 1, go: goHosts }, { label: h.name }]);
  $app.innerHTML = '<p class="muted">Reading the manifest…</p>';

  let list;
  try {
    list = await api(`/api/hosts/${h.id}/apps`);
  } catch (e) {
    $app.innerHTML = `<h1>${esc(h.name)}</h1><div class="flash error">${esc(e.message)}</div>
      <div class="toolbar"><button class="btn" id="retry">Retry</button><button class="btn danger" id="remove-host">Remove host</button></div>`;
    document.getElementById('retry').addEventListener('click', renderHost);
    document.getElementById('remove-host').addEventListener('click', removeHost);
    return;
  }

  const running = list.filter((a) => a.state === 'running').length;
  $note.textContent = `${running}/${list.length} running`;

  const groups = new Map();
  for (const a of list) {
    const key = a.group || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }

  let rows = '';
  for (const [group, items] of groups) {
    if (group) rows += `<li><div class="group-label"><span>compose · ${esc(group)}</span><span class="group-totals" data-group-total="${esc(group)}"></span></div></li>`;
    for (const a of items) {
      rows += `
        <li><button class="row" data-ref="${esc(a.ref)}" data-linked="${a.linkedAppId ?? ''}">
          <span class="dot ${stateDot(a.state)}"></span>
          <span class="name">${esc(a.name)}</span>
          <span class="image">${esc(a.image)}</span>
          ${a.build && a.build.revision ? `<span class="chip rev">${esc(a.build.revision.slice(0, 7))}</span>` : ''}
          ${a.ports.length ? `<span class="chip">${esc(a.ports[0])}${a.ports.length > 1 ? ` +${a.ports.length - 1}` : ''}</span>` : ''}
          <span class="res cpu" data-cpu="${esc(a.ref)}">${a.state === 'running' ? '<span class="muted">·</span>' : ''}</span>
          <span class="res mem" data-mem="${esc(a.ref)}"></span>
          <span class="status">${esc(a.status)}</span>
        </button></li>`;
    }
  }

  $app.innerHTML = `
    <h1>${esc(h.name)}</h1>
    <p class="muted mono">${hostLine(h)}</p>
    <div id="host-meters"></div>
    <h2 class="row-head"><span>Manifest</span><span class="head-meta" id="manifest-meta">cpu · memory refresh every 10s</span></h2>
    ${list.length ? `<ul class="manifest panel">${rows}</ul>` : `<p class="muted">No containers found on this host.</p>`}
    <div class="toolbar">
      <button class="btn" id="refresh">Refresh</button>
      <span class="spacer"></span>
      <button class="btn danger" id="remove-host">Remove host</button>
    </div>`;

  document.getElementById('refresh').addEventListener('click', renderHost);
  document.getElementById('remove-host').addEventListener('click', removeHost);

  // Live numbers: filled in place so the list never jumps or loses scroll.
  const groupOf = new Map(list.map((a) => [a.ref, a.group || '']));
  const refreshStats = async () => {
    let st;
    try { st = await api(`/api/hosts/${h.id}/stats?containers=1`); } catch (_) { return; }
    if (state.view !== 'host' || state.host !== h) return;
    const meters = document.getElementById('host-meters');
    if (meters) meters.innerHTML = renderMeters(st.system);
    const totals = new Map();
    for (const [ref, c] of Object.entries(st.containers || {})) {
      const cpu = $app.querySelector(`[data-cpu="${CSS.escape(ref)}"]`);
      const mem = $app.querySelector(`[data-mem="${CSS.escape(ref)}"]`);
      const cores = (st.system && st.system.cores) || 1;
      const share = c.cpuPercent / cores; // percent of the whole machine
      if (cpu) cpu.innerHTML = `<span class="bar"><i class="${level(share)}" style="width:${Math.min(100, share)}%"></i></span><span>${c.cpuPercent.toFixed(1)}%</span>`;
      if (mem) mem.textContent = fmtBytes(c.memUsedBytes);
      const g = groupOf.get(ref) || '';
      const t = totals.get(g) || { cpu: 0, mem: 0 };
      t.cpu += c.cpuPercent; t.mem += c.memUsedBytes;
      totals.set(g, t);
    }
    for (const [g, t] of totals) {
      const el = g && $app.querySelector(`[data-group-total="${CSS.escape(g)}"]`);
      if (el) el.textContent = `${t.cpu.toFixed(1)}% cpu · ${fmtBytes(t.mem)}`;
    }
    const meta = document.getElementById('manifest-meta');
    if (meta) meta.textContent = `updated ${new Date().toLocaleTimeString()}`;
  };
  refreshStats();
  const statTimer = setInterval(refreshStats, 10_000);
  cleanups.push(() => clearInterval(statTimer));

  $app.querySelectorAll('.row').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.container = btn.dataset.ref;
      state.linkedAppId = btn.dataset.linked || null;
      state.tab = 'overview';
      renderApp();
    });
  });
}

async function removeHost() {
  if (!confirm(`Remove ${state.host.name} from deckhand? Nothing on the host itself is touched.`)) return;
  await api(`/api/hosts/${state.host.id}`, { method: 'DELETE' });
  goHosts();
}

// ---------------------------------------------------------------- app view

function tabButton(id, label) {
  return `<button data-tab="${id}" class="${state.tab === id ? 'active' : ''}">${label}</button>`;
}

async function renderApp() {
  cleanup();
  const h = state.host;
  const name = state.container;
  setCrumbs([
    { label: 'hosts', href: 1, go: goHosts },
    { label: h.name, href: 1, go: () => renderHost() },
    { label: name },
  ]);

  // Engine detection decides whether the Database tab appears; remember it per container.
  if (state.engineFor !== `${h.id}/${name}`) {
    state.engineFor = `${h.id}/${name}`;
    state.engine = null;
    state.pg = null;
    try { state.engine = (await api(`/api/hosts/${h.id}/containers/${encodeURIComponent(name)}`)).engine || null; } catch (_) {}
  }
  if (state.tab === 'database' && state.engine !== 'postgres') state.tab = 'overview';
  if (state.tab === 'routes' && state.engine !== 'caddy') state.tab = 'overview';

  $app.innerHTML = `
    <h1 class="mono" style="font-size:18px">${esc(name)}</h1>
    <div class="tabs" id="tabs">
      ${tabButton('overview', 'Overview')}
      ${tabButton('logs', 'Logs')}
      ${tabButton('deploy', 'Deploy')}
      ${state.engine === 'postgres' ? tabButton('database', 'Database') : ''}
      ${state.engine === 'caddy' ? tabButton('routes', 'Routes') : ''}
    </div>
    <div id="tab-body"><p class="muted">Loading…</p></div>`;

  document.getElementById('tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b) return;
    state.tab = b.dataset.tab;
    renderApp();
  });

  const body = document.getElementById('tab-body');
  if (state.tab === 'overview') renderOverview(body);
  else if (state.tab === 'logs') renderLogs(body);
  else if (state.tab === 'database') renderDatabase(body);
  else if (state.tab === 'routes') renderRoutes(body);
  else renderDeploy(body);
}

async function renderOverview(body) {
  let d;
  try {
    d = await api(`/api/hosts/${state.host.id}/containers/${encodeURIComponent(state.container)}`);
  } catch (e) {
    body.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }
  $note.textContent = d.state + (d.health ? ` · ${d.health}` : '');

  let uptimeHtml = '';
  if (state.linkedAppId) {
    try {
      const u = await api(`/api/apps/${state.linkedAppId}/uptime`);
      if (u.samples > 0) {
        const ticks = u.recent.map((s) => `<i class="${s.ok ? '' : 'down'}" title="${new Date(s.ts).toLocaleTimeString()}"></i>`).join('');
        uptimeHtml = `
          <h2>Probe uptime · last 24h</h2>
          <div class="panel" style="padding:14px">
            <div class="uptime-ticks">${ticks}</div>
            <p class="muted" style="margin:8px 0 0">${u.uptimePercent ?? '?'}% of ${u.samples} checks passed</p>
          </div>`;
      }
    } catch (_) {}
  }

  const srcLink = d.build && d.build.source && d.build.source.startsWith('http')
    ? `<a href="${esc(d.build.source)}" target="_blank" rel="noreferrer">${esc(d.build.source)}</a>`
    : esc((d.build && d.build.source) || '');

  body.innerHTML = `
    <dl class="kv panel">
      <dt>State</dt><dd>${esc(d.state)}${d.health ? ` (${esc(d.health)})` : ''}</dd>
      <dt>Image</dt><dd>${esc(d.image)}</dd>
      ${d.startedAt ? `<dt>Started</dt><dd>${relTime(d.startedAt)}</dd>` : ''}
      <dt>Restarts</dt><dd>${d.restartCount}</dd>
      ${d.ports.length ? `<dt>Ports</dt><dd>${esc(d.ports.join('  '))}</dd>` : ''}
      ${d.build && d.build.revision ? `<dt>Build revision</dt><dd>${esc(d.build.revision)}</dd>` : ''}
      ${d.build && d.build.source ? `<dt>Build source</dt><dd>${srcLink}</dd>` : ''}
      ${d.stats ? `<dt>CPU</dt><dd>${d.stats.cpuPercent}%</dd>
      <dt>Memory</dt><dd>${fmtBytes(d.stats.memUsedBytes)}${d.stats.memLimitBytes ? ' / ' + fmtBytes(d.stats.memLimitBytes) : ''}</dd>` : ''}
    </dl>
    ${uptimeHtml}
    <div class="toolbar">
      <button class="btn" data-act="start">Start</button>
      <button class="btn" data-act="restart">Restart</button>
      <button class="btn danger" data-act="stop">Stop</button>
    </div>
    <div id="ov-flash"></div>`;

  body.querySelectorAll('button[data-act]').forEach((b) => {
    b.addEventListener('click', async () => {
      const act = b.dataset.act;
      if ((act === 'stop' || act === 'restart') && !confirm(`${act} ${state.container}?`)) return;
      b.disabled = true;
      try {
        await api(`/api/hosts/${state.host.id}/containers/${encodeURIComponent(state.container)}/action`, {
          method: 'POST', body: JSON.stringify({ action: act }),
        });
        renderOverview(body);
      } catch (e) {
        flash(document.getElementById('ov-flash'), e.message, true);
        b.disabled = false;
      }
    });
  });
}

function renderLogs(body) {
  body.innerHTML = `
    <div class="toolbar">
      <span class="dot ok live-dot"></span><span class="muted">Live tail</span>
      <span class="spacer"></span>
      <button class="btn small" id="clear-logs">Clear</button>
    </div>
    <pre class="logbox" id="logbox"></pre>`;

  const box = document.getElementById('logbox');
  document.getElementById('clear-logs').addEventListener('click', () => { box.textContent = ''; });

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(
    `${proto}://${location.host}/api/hosts/${state.host.id}/containers/${encodeURIComponent(state.container)}/logs`,
  );
  ws.onmessage = (ev) => {
    const pinned = box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
    box.append(ev.data);
    const over = box.textContent.length - 400_000;
    if (over > 0) box.textContent = box.textContent.slice(over);
    if (pinned) box.scrollTop = box.scrollHeight;
  };
  ws.onclose = () => { box.append('\n[stream closed]\n'); };
  cleanups.push(() => ws.close());
}

// ---------------------------------------------------------------- deploy tab

async function renderDeploy(body) {
  if (!state.linkedAppId) return renderLinkForm(body);

  body.innerHTML = '<p class="muted">Loading refs and history…</p>';
  let refs = { branches: [], tags: [] };
  let history = [];
  try {
    [refs, history] = await Promise.all([
      api(`/api/apps/${state.linkedAppId}/refs`).catch(() => ({ branches: [], tags: [] })),
      api(`/api/apps/${state.linkedAppId}/deployments`),
    ]);
  } catch (e) {
    body.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }

  const options = [
    refs.branches.length ? `<optgroup label="Branches">${refs.branches.map((b) => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join('')}</optgroup>` : '',
    refs.tags.length ? `<optgroup label="Tags">${refs.tags.map((t) => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join('')}</optgroup>` : '',
  ].join('');

  const chip = (s) => s === 'success' ? 'ok' : s === 'failed' ? 'bad' : 'warn';
  const rows = history.map((d) => `
    <tr>
      <td class="muted">${relTime(d.created_at)}</td>
      <td class="mono">${esc(d.ref)}</td>
      <td class="mono">${esc(d.sha ? d.sha.slice(0, 7) : '')}</td>
      <td><span class="chip ${chip(d.status)}">${esc(d.status)}</span>${d.error ? `<div class="muted" style="font-size:12px;max-width:320px">${esc(d.error)}</div>` : ''}</td>
      <td>${d.status === 'success' ? `<button class="btn small" data-rollback="${d.id}">Roll back</button>` : ''}</td>
    </tr>`).join('');

  body.innerHTML = `
    <div class="panel" style="padding:14px">
      <div class="toolbar" style="margin:0">
        ${options ? `<select id="ref-select" class="mono">${options}</select><span class="muted">or</span>` : ''}
        <input id="ref-text" class="mono" placeholder="branch, tag or SHA" style="width:200px" />
        <button class="btn primary" id="deploy-btn">Deploy</button>
      </div>
      ${refs.note ? `<p class="muted" style="margin:8px 0 0">${esc(refs.note)}</p>` : ''}
    </div>
    <div id="dep-flash"></div>
    <h2>History</h2>
    ${history.length ? `<div class="panel"><table class="history">
      <thead><tr><th>When</th><th>Ref</th><th>Commit</th><th>Status</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table></div>` : '<p class="muted">No deploys yet. The first one clones the repo on the host, so it takes the longest.</p>'}`;

  const active = history.some((d) => d.status === 'building' || d.status === 'deploying');
  if (active) {
    const timer = setTimeout(() => { if (state.tab === 'deploy') renderDeploy(body); }, 3000);
    cleanups.push(() => clearTimeout(timer));
  }

  document.getElementById('deploy-btn').addEventListener('click', async () => {
    const ref = document.getElementById('ref-text').value.trim() ||
      (document.getElementById('ref-select') ? document.getElementById('ref-select').value : '');
    if (!ref) return flash(document.getElementById('dep-flash'), 'Pick a ref first.', true);
    if (!confirm(`Deploy ${ref} to ${state.container}?`)) return;
    try {
      await api(`/api/apps/${state.linkedAppId}/deploy`, { method: 'POST', body: JSON.stringify({ ref }) });
      renderDeploy(body);
    } catch (e) {
      flash(document.getElementById('dep-flash'), e.message, true);
    }
  });

  body.querySelectorAll('button[data-rollback]').forEach((b) => {
    b.addEventListener('click', async () => {
      if (!confirm('Roll back to this build? The container restarts on the older image.')) return;
      try {
        await api(`/api/apps/${state.linkedAppId}/rollback`, {
          method: 'POST', body: JSON.stringify({ deploymentId: b.dataset.rollback }),
        });
        renderDeploy(body);
      } catch (e) {
        flash(document.getElementById('dep-flash'), e.message, true);
      }
    });
  });
}

function renderLinkForm(body) {
  body.innerHTML = `
    <p class="muted">Link this container to a repository to enable deploys and probes.</p>
    <form class="stack panel" id="link-form">
      <label>App name <input name="name" value="${esc(state.container)}" /></label>
      <label>Repository URL <input name="repoUrl" required class="mono" placeholder="https://github.com/you/app" /></label>
      <label>Dockerfile (relative to context, optional) <input name="dockerfile" class="mono" placeholder="Dockerfile" /></label>
      <label>Context dir inside repo (optional) <input name="contextDir" class="mono" placeholder="." /></label>
      <label>Health probe URL, curled from the host (optional) <input name="probeUrl" class="mono" placeholder="http://127.0.0.1:8080/health" /></label>
      <button class="btn primary" type="submit">Link repository</button>
    </form>
    <div id="link-flash"></div>`;

  document.getElementById('link-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      const made = await api('/api/apps', {
        method: 'POST',
        body: JSON.stringify({
          hostId: state.host.id,
          name: f.get('name'),
          containerName: state.container,
          repoUrl: f.get('repoUrl'),
          dockerfile: f.get('dockerfile') || undefined,
          contextDir: f.get('contextDir') || undefined,
          probeUrl: f.get('probeUrl') || undefined,
        }),
      });
      state.linkedAppId = made.id;
      renderDeploy(body);
    } catch (err) {
      flash(document.getElementById('link-flash'), err.message, true);
    }
  });
}

// ---------------------------------------------------------------- database tab (postgres)

function pgBase() {
  return `/api/hosts/${state.host.id}/containers/${encodeURIComponent(state.container)}/pg`;
}

function fmtDuration(s) {
  if (s == null) return '';
  if (s < 60) return `${s.toFixed ? s.toFixed(s < 10 ? 1 : 0) : s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

function cellHtml(v) {
  if (v === null || v === undefined) return '<span class="null">NULL</span>';
  if (v === '') return '<span class="null">empty</span>';
  return esc(v);
}

async function renderDatabase(body) {
  if (!state.pg) state.pg = { sub: 'activity', db: null, table: null, offset: 0, sort: null, dir: 'asc', readOnly: true };
  const pg = state.pg;
  body.innerHTML = '<p class="muted">Connecting to Postgres…</p>';

  let ov;
  try {
    ov = await api(pgBase());
  } catch (e) {
    body.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }
  if (state.tab !== 'database') return;
  pg.overview = ov;
  if (!pg.db || !ov.databases.some((d) => d.name === pg.db)) pg.db = ov.databases.some((d) => d.name === ov.defaultDb) ? ov.defaultDb : (ov.databases[0] || {}).name;
  $note.textContent = `postgres ${ov.server.version.split(' ')[0]}`;

  const sub = (id, label) => `<button data-sub="${id}" class="${pg.sub === id ? 'active' : ''}">${label}</button>`;
  body.innerHTML = `
    <div class="db-bar">
      <div class="subtabs" id="pg-subtabs">${sub('activity', 'Activity')}${sub('browse', 'Browse')}${sub('sql', 'SQL')}${sub('backups', 'Backups')}</div>
      <label class="db-pick">database
        <select id="pg-db" class="mono">${ov.databases.map((d) => `<option ${d.name === pg.db ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}</select>
      </label>
    </div>
    <div id="pg-flash"></div>
    <div id="pg-body"></div>`;

  document.getElementById('pg-subtabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-sub]');
    if (!b) return;
    cleanup();
    pg.sub = b.dataset.sub;
    renderDatabase(body);
  });
  document.getElementById('pg-db').addEventListener('change', (e) => {
    cleanup();
    pg.db = e.target.value;
    pg.table = null; pg.offset = 0; pg.sort = null;
    renderDatabase(body);
  });

  const el = document.getElementById('pg-body');
  if (pg.sub === 'activity') pgActivity(el, ov, body);
  else if (pg.sub === 'browse') pgBrowse(el);
  else if (pg.sub === 'sql') pgSql(el);
  else pgBackups(el);
}

function pgFlash(msg, isError) {
  const f = document.getElementById('pg-flash');
  if (f) flash(f, msg, isError);
}

// ---- activity

function pgActivity(el, ov, body) {
  const s = ov.server;
  const tile = (label, value, sub) => `<div class="meter panel"><div class="meter-top"><span class="meter-label">${label}</span><span class="meter-big">${esc(value)}</span></div><div class="meter-small muted">${esc(sub || '')}</div></div>`;
  const connPct = s.maxConnections ? (s.connections / s.maxConnections) * 100 : null;
  const rows = ov.activity.map((a) => `
    <tr class="${a.state === 'active' ? '' : 'dim'}">
      <td class="mono">${a.pid}</td>
      <td>${esc(a.user || '')}<div class="muted small">${esc(a.db || '')} · ${esc(a.app || a.client || '')}</div></td>
      <td><span class="chip ${a.state === 'active' ? 'ok' : a.state && a.state.includes('transaction') ? 'warn' : ''}">${esc(a.state || '?')}</span>${a.waiting ? `<div class="muted small">${esc(a.waiting)}</div>` : ''}</td>
      <td class="mono">${fmtDuration(a.running_s)}</td>
      <td class="query-cell mono" title="${esc(a.query || '')}">${esc(a.query || '')}</td>
      <td class="actions">${a.state === 'idle' ? '' : `<button class="btn small" data-cancel="${a.pid}">Cancel</button>`}
        <button class="btn small danger" data-kill="${a.pid}" title="Close this connection">Kill</button></td>
    </tr>`).join('');

  el.innerHTML = `
    <section class="meters">
      ${tile('version', s.version.split(' ')[0], `up ${fmtDuration(s.uptimeSeconds)}`)}
      ${tile('connections', `${s.connections}/${s.maxConnections}`, connPct != null ? `${pct(connPct)} of max` : '')}
      ${tile('cache hit', s.cacheHitPercent != null ? `${s.cacheHitPercent}%` : '–', 'reads served from memory')}
      ${tile('databases', String(ov.databases.length), fmtBytes(ov.databases.reduce((n, d) => n + (d.sizeBytes || 0), 0)) + ' total')}
    </section>
    <h2>Databases</h2>
    <div class="panel"><table class="grid compact">
      <thead><tr><th>Name</th><th class="num">Size</th><th class="num">Connections</th></tr></thead>
      <tbody>${ov.databases.map((d) => `<tr><td class="mono">${esc(d.name)}</td><td class="num mono">${fmtBytes(d.sizeBytes)}</td><td class="num mono">${d.connections}</td></tr>`).join('')}</tbody>
    </table></div>
    <h2 class="row-head"><span>Sessions</span><span class="head-meta">refreshes every 5s</span></h2>
    ${ov.activity.length ? `<div class="panel scroll-x"><table class="grid compact">
      <thead><tr><th>PID</th><th>Who</th><th>State</th><th>For</th><th>Query</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table></div>` : '<p class="muted">No other sessions connected.</p>'}`;

  el.querySelectorAll('button[data-cancel], button[data-kill]').forEach((b) => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const kill = Boolean(b.dataset.kill);
      const pid = Number(b.dataset.kill || b.dataset.cancel);
      if (kill && !confirm(`Close connection ${pid}? Its open transaction is rolled back.`)) return;
      try {
        const r = await api(`${pgBase()}/cancel`, { method: 'POST', body: JSON.stringify({ pid, terminate: kill }) });
        pgFlash(r.ok ? `${kill ? 'Closed' : 'Cancelled'} ${pid}.` : `${pid} had already finished.`);
      } catch (err) { pgFlash(err.message, true); }
      renderDatabase(body);
    });
  });

  const timer = setTimeout(() => { if (state.tab === 'database' && state.pg.sub === 'activity') renderDatabase(body); }, 5000);
  cleanups.push(() => clearTimeout(timer));
}

// ---- browse + grid editing

async function pgBrowse(el) {
  const pg = state.pg;
  el.innerHTML = `
    <div class="browse">
      <aside class="tables panel" id="pg-tables"><p class="muted pad">Loading tables…</p></aside>
      <div class="grid-wrap" id="pg-grid"><p class="muted">Pick a table.</p></div>
    </div>`;
  let tables;
  try { tables = await api(`${pgBase()}/tables?db=${encodeURIComponent(pg.db)}`); } catch (e) {
    document.getElementById('pg-tables').innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }
  pg.tables = tables;
  const list = document.getElementById('pg-tables');
  if (!tables.length) { list.innerHTML = '<p class="muted pad">No tables in this database.</p>'; return; }
  let lastSchema = null;
  list.innerHTML = tables.map((t) => {
    const head = t.schema !== lastSchema ? `<div class="schema-label">${esc(t.schema)}</div>` : '';
    lastSchema = t.schema;
    const key = `${t.schema}.${t.name}`;
    return `${head}<button class="table-item ${pg.table === key ? 'active' : ''}" data-key="${esc(key)}" title="${t.kind === 'table' && !t.hasPrimaryKey ? 'No primary key: read-only here' : esc(t.kind)}">
      <span class="t-name">${esc(t.name)}</span>
      <span class="t-meta">${t.kind !== 'table' ? esc(t.kind) : t.hasPrimaryKey ? '' : 'read-only'} ${t.estRows != null ? `~${t.estRows.toLocaleString()}` : ''}</span>
    </button>`;
  }).join('');
  list.querySelectorAll('.table-item').forEach((b) => b.addEventListener('click', () => {
    pg.table = b.dataset.key; pg.offset = 0; pg.sort = null;
    list.querySelectorAll('.table-item').forEach((x) => x.classList.toggle('active', x === b));
    pgGrid();
  }));
  if (!pg.table || !tables.some((t) => `${t.schema}.${t.name}` === pg.table)) pg.table = `${tables[0].schema}.${tables[0].name}`;
  list.querySelector(`.table-item[data-key="${CSS.escape(pg.table)}"]`)?.classList.add('active');
  pgGrid();
}

function splitKey(key) {
  const t = state.pg.tables.find((x) => `${x.schema}.${x.name}` === key);
  return t ? { schema: t.schema, table: t.name } : null;
}

async function pgGrid() {
  const pg = state.pg;
  const wrap = document.getElementById('pg-grid');
  if (!wrap) return;
  const id = splitKey(pg.table);
  if (!id) return;
  const limit = 100;
  const q = new URLSearchParams({ db: pg.db, schema: id.schema, table: id.table, limit, offset: pg.offset });
  if (pg.sort) { q.set('sort', pg.sort); q.set('dir', pg.dir); }
  wrap.classList.add('loading');
  let d;
  try { d = await api(`${pgBase()}/rows?${q}`); } catch (e) {
    wrap.classList.remove('loading');
    wrap.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }
  wrap.classList.remove('loading');
  pg.grid = d;
  const truncated = new Set(d.truncated.map(([r, c]) => `${r}:${c}`));
  const pkIdx = d.primaryKey.map((k) => d.columns.findIndex((c) => c.name === k));

  const head = d.columns.map((c) => {
    const arrow = pg.sort === c.name ? (pg.dir === 'desc' ? ' ↓' : ' ↑') : '';
    return `<th data-col="${esc(c.name)}" title="${esc(c.type)}${c.nullable ? '' : ' · not null'}${c.default ? ` · default ${esc(c.default)}` : ''}">
      ${d.primaryKey.includes(c.name) ? '<span class="pk">key</span> ' : ''}${esc(c.name)}${arrow}<div class="col-type">${esc(c.type)}</div></th>`;
  }).join('');

  const body = d.rows.map((row, ri) => `
    <tr data-row="${ri}">
      ${row.map((v, ci) => {
        const col = d.columns[ci];
        const locked = !d.editable || col.generated || d.primaryKey.includes(col.name) || truncated.has(`${ri}:${ci}`);
        return `<td data-ci="${ci}" class="${locked ? 'locked' : 'editable'}${truncated.has(`${ri}:${ci}`) ? ' cut' : ''}">${cellHtml(v)}${truncated.has(`${ri}:${ci}`) ? '…' : ''}</td>`;
      }).join('')}
      ${d.editable ? `<td class="row-actions"><button class="icon-btn" data-del="${ri}" title="Delete row">✕</button></td>` : ''}
    </tr>`).join('');

  const from = d.rows.length ? d.offset + 1 : 0;
  const to = d.offset + d.rows.length;
  wrap.innerHTML = `
    <div class="grid-toolbar">
      <span class="mono">${esc(id.schema)}.${esc(id.table)}</span>
      <span class="muted small">${d.editable ? 'double-click a cell to edit' : d.primaryKey.length ? 'read-only (view)' : 'read-only: no primary key'}</span>
      <span class="spacer"></span>
      ${d.editable ? '<button class="btn small" id="add-row">+ Add row</button>' : ''}
      <button class="btn small" id="reload-grid">Reload</button>
    </div>
    <div id="add-row-form"></div>
    <div class="panel scroll-x grid-scroll"><table class="grid data">
      <thead><tr>${head}${d.editable ? '<th></th>' : ''}</tr></thead>
      <tbody>${body || `<tr><td class="muted" colspan="${d.columns.length + 1}">No rows.</td></tr>`}</tbody>
    </table></div>
    <div class="toolbar pager">
      <button class="btn small" id="prev-page" ${d.offset === 0 ? 'disabled' : ''}>← Prev</button>
      <span class="muted mono small">rows ${from}–${to}${d.estRows ? ` of ~${d.estRows.toLocaleString()}` : ''}</span>
      <button class="btn small" id="next-page" ${d.hasMore ? '' : 'disabled'}>Next →</button>
    </div>`;

  wrap.querySelectorAll('th[data-col]').forEach((th) => th.addEventListener('click', () => {
    const c = th.dataset.col;
    if (pg.sort === c) pg.dir = pg.dir === 'asc' ? 'desc' : 'asc'; else { pg.sort = c; pg.dir = 'asc'; }
    pg.offset = 0;
    pgGrid();
  }));
  document.getElementById('prev-page').addEventListener('click', () => { pg.offset = Math.max(0, pg.offset - limit); pgGrid(); });
  document.getElementById('next-page').addEventListener('click', () => { pg.offset += limit; pgGrid(); });
  document.getElementById('reload-grid').addEventListener('click', pgGrid);

  const pkOf = (ri) => Object.fromEntries(d.primaryKey.map((k, i) => [k, d.rows[ri][pkIdx[i]]]));
  const target = { db: pg.db, schema: id.schema, table: id.table };

  wrap.querySelectorAll('td.editable').forEach((td) => td.addEventListener('dblclick', () => {
    const ri = Number(td.parentElement.dataset.row);
    const ci = Number(td.dataset.ci);
    pgEditCell(td, d, ri, ci, async (newValue) => {
      const col = d.columns[ci];
      const r = await api(`${pgBase()}/rows`, { method: 'PATCH', body: JSON.stringify({ ...target, pk: pkOf(ri), set: { [col.name]: newValue } }) });
      d.rows[ri] = r.row;
      td.innerHTML = cellHtml(r.row[ci]);
      td.classList.add('saved');
      setTimeout(() => td.classList.remove('saved'), 1200);
    });
  }));
  wrap.querySelectorAll('td.locked').forEach((td) => td.addEventListener('dblclick', () => {
    const ci = Number(td.dataset.ci);
    const col = d.columns[ci];
    const why = !d.editable ? (d.primaryKey.length ? 'Views are read-only.' : 'This table has no primary key, so rows can only be changed from the SQL screen.')
      : col.generated ? `${col.name} is generated by the database.`
      : d.primaryKey.includes(col.name) ? 'Key columns identify the row, so they are not editable here. Use the SQL screen if you really need to change one.'
      : 'This value is too long to edit in the grid. Use the SQL screen.';
    pgFlash(why, true);
  }));

  wrap.querySelectorAll('button[data-del]').forEach((b) => b.addEventListener('click', async () => {
    const ri = Number(b.dataset.del);
    const pk = pkOf(ri);
    const label = Object.entries(pk).map(([k, v]) => `${k} = ${v}`).join(', ');
    if (!confirm(`Delete the row where ${label}? This can't be undone.`)) return;
    try {
      await api(`${pgBase()}/rows`, { method: 'DELETE', body: JSON.stringify({ ...target, pk }) });
      pgFlash(`Deleted row ${label}.`);
      pgGrid();
    } catch (e) { pgFlash(e.message, true); }
  }));

  const add = document.getElementById('add-row');
  if (add) add.addEventListener('click', () => pgAddRowForm(d, target));
}

function pgEditCell(td, d, ri, ci, save) {
  if (td.querySelector('.cell-editor')) return;
  const col = d.columns[ci];
  const current = d.rows[ri][ci];
  const multiline = current != null && (current.includes('\n') || current.length > 60);
  const original = td.innerHTML;
  td.classList.add('editing');
  td.innerHTML = `
    <div class="cell-editor">
      ${multiline ? `<textarea rows="4" class="mono">${esc(current ?? '')}</textarea>` : `<input class="mono" value="${esc(current ?? '')}" />`}
      <div class="cell-actions">
        <span class="muted small">${esc(col.type)} · Enter saves · Esc cancels</span>
        ${col.nullable ? '<button class="btn small" data-null>Set NULL</button>' : ''}
        <button class="btn small primary" data-save>Save</button>
      </div>
    </div>`;
  const input = td.querySelector('input, textarea');
  input.focus();
  input.select();
  let busy = false;
  const close = () => { td.classList.remove('editing'); td.innerHTML = original; };
  const commit = async (value) => {
    if (busy) return;
    if (value === current) return close();
    busy = true;
    try {
      td.classList.remove('editing');
      await save(value);
    } catch (e) {
      busy = false;
      td.classList.add('editing');
      pgFlash(e.message, true);
      input.focus();
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(input.value); }
  });
  td.querySelector('[data-save]').addEventListener('click', (e) => { e.stopPropagation(); commit(input.value); });
  const nb = td.querySelector('[data-null]');
  if (nb) nb.addEventListener('click', (e) => { e.stopPropagation(); commit(null); });
  td.addEventListener('dblclick', (e) => { if (td.classList.contains('editing')) e.stopPropagation(); }, { capture: true });
}

function pgAddRowForm(d, target) {
  const box = document.getElementById('add-row-form');
  if (box.innerHTML) { box.innerHTML = ''; return; }
  const fields = d.columns.filter((c) => !c.generated).map((c) => `
    <label>${esc(c.name)} <span class="muted small">${esc(c.type)}${c.nullable ? '' : ' · required'}${c.default ? ` · default ${esc(c.default)}` : ''}</span>
      <input name="${esc(c.name)}" class="mono" placeholder="${c.default ? 'leave blank for default' : c.nullable ? 'leave blank for NULL' : ''}" />
    </label>`).join('');
  box.innerHTML = `
    <form class="stack panel add-form" id="add-form">
      <div class="add-grid">${fields}</div>
      <div class="toolbar" style="margin:0">
        <button class="btn primary" type="submit">Insert row</button>
        <button class="btn" type="button" id="cancel-add">Cancel</button>
        <span class="muted small">Blank fields are left out, so the column's default (or NULL) applies.</span>
      </div>
    </form>`;
  box.querySelector('input')?.focus();
  document.getElementById('cancel-add').addEventListener('click', () => { box.innerHTML = ''; });
  document.getElementById('add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const values = {};
    for (const [k, v] of new FormData(e.target)) if (v !== '') values[k] = String(v);
    try {
      await api(`${pgBase()}/rows`, { method: 'POST', body: JSON.stringify({ ...target, values }) });
      pgFlash('Row inserted.');
      box.innerHTML = '';
      pgGrid();
    } catch (err) { pgFlash(err.message, true); }
  });
}

// ---- SQL

function pgSql(el) {
  const pg = state.pg;
  const key = `deckhand.sql.${state.host.id}.${state.container}`;
  let saved = '';
  try { saved = localStorage.getItem(key) || ''; } catch (_) {}
  el.innerHTML = `
    <div class="sql-editor-wrap">
      <textarea id="sql-text" class="yaml-editor sql" spellcheck="false" placeholder="select * from users limit 50">${esc(saved)}</textarea>
      <div class="toolbar">
        <button class="btn primary" id="run-sql">Run</button>
        <label class="toggle ${pg.readOnly ? '' : 'danger'}"><input type="checkbox" id="sql-ro" ${pg.readOnly ? 'checked' : ''}/> read-only</label>
        <span class="spacer"></span>
        <span class="muted mono small">Ctrl+Enter runs · ${esc(pg.db)}</span>
      </div>
    </div>
    <div id="sql-result"></div>`;
  const ta = document.getElementById('sql-text');
  const ro = document.getElementById('sql-ro');
  ro.addEventListener('change', () => {
    if (!ro.checked && !confirm('Turn off read-only? Queries will be able to change and delete data.')) { ro.checked = true; return; }
    pg.readOnly = ro.checked;
    ro.parentElement.classList.toggle('danger', !ro.checked);
  });
  const run = async () => {
    const sql = ta.value;
    try { localStorage.setItem(key, sql); } catch (_) {}
    const out = document.getElementById('sql-result');
    out.innerHTML = '<p class="muted">Running…</p>';
    let r;
    try { r = await api(`${pgBase()}/query`, { method: 'POST', body: JSON.stringify({ db: pg.db, sql, readOnly: pg.readOnly }) }); } catch (e) {
      out.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
      return;
    }
    if (!r.ok) { out.innerHTML = `<pre class="sql-error">${esc(r.error)}</pre>`; return; }
    const meta = (txt) => `<div class="muted mono small result-meta">${txt} · ${r.ms} ms</div>`;
    if (r.kind === 'status') out.innerHTML = meta(esc(r.status));
    else if (r.kind === 'empty') out.innerHTML = meta('done, nothing returned');
    else if (r.kind === 'text') out.innerHTML = meta('several result sets') + `<pre class="logbox" style="height:auto;max-height:460px">${esc(r.text)}</pre>`;
    else {
      out.innerHTML = meta(`${r.rowCount.toLocaleString()} row${r.rowCount === 1 ? '' : 's'}${r.truncated ? ` (showing first ${r.rows.length.toLocaleString()})` : ''}`) +
        `<div class="panel scroll-x grid-scroll"><table class="grid data" id="sql-table">
          <thead><tr>${r.columns.map((c, i) => `<th data-i="${i}">${esc(c)}</th>`).join('')}</tr></thead>
          <tbody>${r.rows.map((row) => `<tr>${row.map((v) => `<td>${cellHtml(v)}</td>`).join('')}</tr>`).join('')}</tbody>
        </table></div>`;
      // Click a header to sort the result in the browser.
      let sortI = -1; let asc = true;
      out.querySelectorAll('th[data-i]').forEach((th) => th.addEventListener('click', () => {
        const i = Number(th.dataset.i);
        asc = sortI === i ? !asc : true; sortI = i;
        const numeric = r.rows.every((row) => row[i] === null || row[i] === '' || !isNaN(Number(row[i])));
        r.rows.sort((a, b) => {
          if (a[i] === null) return 1; if (b[i] === null) return -1;
          const x = numeric ? Number(a[i]) - Number(b[i]) : String(a[i]).localeCompare(String(b[i]));
          return asc ? x : -x;
        });
        document.querySelector('#sql-table tbody').innerHTML = r.rows.map((row) => `<tr>${row.map((v) => `<td>${cellHtml(v)}</td>`).join('')}</tr>`).join('');
      }));
    }
  };
  document.getElementById('run-sql').addEventListener('click', run);
  ta.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); }
    else if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end'); }
  });
  ta.focus();
}

// ---- backups

async function pgBackups(el) {
  const pg = state.pg;
  el.innerHTML = `
    <div class="panel pad-box">
      <div class="toolbar" style="margin:0">
        <button class="btn primary" id="make-backup">Back up ${esc(pg.db)} now</button>
        <span class="muted small">pg_dump in custom format, stored on the deckhand machine under data/backups.</span>
      </div>
    </div>
    <h2 class="row-head"><span>Schedule for ${esc(pg.db)}</span><span class="head-meta" id="sched-meta"></span></h2>
    <form class="panel pad-box sched-form" id="sched-form">
      <label class="toggle"><input type="checkbox" name="enabled" /> back up automatically</label>
      <select name="frequency" class="mono">
        <option value="1h">every hour</option><option value="6h">every 6 hours</option><option value="12h">every 12 hours</option>
        <option value="daily" selected>daily</option><option value="weekly">weekly</option>
      </select>
      <select name="weekday" class="mono" hidden>${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((d, i) => `<option value="${i}">${d}</option>`).join('')}</select>
      <label class="inline">at <input name="atTime" type="time" value="03:00" class="mono" /></label>
      <label class="inline">keep last <input name="keep" type="number" min="1" max="365" value="7" class="mono num-in" /></label>
      <button class="btn small primary" type="submit">Save schedule</button>
    </form>
    <h2>Saved backups</h2>
    <div id="backup-list"><p class="muted">Loading…</p></div>`;

  // Schedule for this database.
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const sf = document.getElementById('sched-form');
  const syncWeekday = () => { sf.weekday.hidden = sf.frequency.value !== 'weekly'; };
  sf.frequency.addEventListener('change', syncWeekday);
  try {
    const all = await api('/api/schedules');
    const mine = all.schedules.find((x) => x.hostId === state.host.id && x.container === state.container && x.db === pg.db);
    if (mine) {
      sf.enabled.checked = mine.enabled; sf.frequency.value = mine.frequency; sf.weekday.value = String(mine.weekday);
      sf.atTime.value = mine.atTime; sf.keep.value = mine.keep;
      document.getElementById('sched-meta').textContent = mine.enabled && mine.nextRunAt
        ? `next ${new Date(mine.nextRunAt).toLocaleString()}${mine.lastStatus ? ` · last ${mine.lastStatus} ${relTime(mine.lastRunAt)}` : ''}` : 'paused';
    } else {
      document.getElementById('sched-meta').textContent = `saved to ${all.effectiveDir}`;
    }
  } catch (_) {}
  syncWeekday();
  sf.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const saved = await api('/api/schedules', { method: 'PUT', body: JSON.stringify({
        hostId: state.host.id, container: state.container, db: pg.db, enabled: sf.enabled.checked,
        frequency: sf.frequency.value, weekday: Number(sf.weekday.value), atTime: sf.atTime.value, keep: Number(sf.keep.value), tz,
      }) });
      pgFlash(saved.enabled ? `Scheduled. Next backup ${new Date(saved.nextRunAt).toLocaleString()}; keeps the newest ${saved.keep}.` : 'Schedule saved but paused.');
      document.getElementById('sched-meta').textContent = saved.enabled ? `next ${new Date(saved.nextRunAt).toLocaleString()}` : 'paused';
    } catch (err) { pgFlash(err.message, true); }
  });

  const list = async () => {
    let items;
    try { items = await api(`${pgBase()}/backups`); } catch (e) { pgFlash(e.message, true); return; }
    const box = document.getElementById('backup-list');
    if (!box) return;
    if (!items.length) { box.innerHTML = '<p class="muted">No backups yet.</p>'; return; }
    box.innerHTML = `<div class="panel"><table class="grid compact">
      <thead><tr><th>Database</th><th>Taken</th><th class="num">Size</th><th></th></tr></thead>
      <tbody>${items.map((b) => `
        <tr>
          <td class="mono">${esc(b.db)}</td>
          <td>${relTime(b.createdAt)} <span class="muted small">${new Date(b.createdAt).toLocaleString()}</span></td>
          <td class="num mono">${fmtBytes(b.sizeBytes)}</td>
          <td class="actions">
            <a class="btn small" href="${pgBase()}/backups/${encodeURIComponent(b.file)}" download>Download</a>
            <button class="btn small" data-restore="${esc(b.file)}" data-db="${esc(b.db)}">Restore…</button>
            <button class="btn small danger" data-delete="${esc(b.file)}">Delete</button>
          </td>
        </tr>`).join('')}</tbody></table></div>`;
    box.querySelectorAll('[data-delete]').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm(`Delete backup ${btn.dataset.delete}?`)) return;
      try { await api(`${pgBase()}/backups/${encodeURIComponent(btn.dataset.delete)}`, { method: 'DELETE' }); list(); } catch (e) { pgFlash(e.message, true); }
    }));
    box.querySelectorAll('[data-restore]').forEach((btn) => btn.addEventListener('click', async () => {
      const into = btn.dataset.db;
      const typed = prompt(`Restore ${btn.dataset.restore} into database "${into}"?\n\nTables in the backup are dropped and recreated, so changes made since the backup are lost. Data in tables the backup doesn't contain is left alone.\n\nType the database name to confirm:`);
      if (typed === null) return;
      if (typed.trim() !== into) { pgFlash('Name did not match, nothing was restored.', true); return; }
      btn.disabled = true; btn.textContent = 'Restoring…';
      try {
        const r = await api(`${pgBase()}/restore`, { method: 'POST', body: JSON.stringify({ file: btn.dataset.restore, db: into }) });
        pgFlash(r.ok ? `Restored ${into}.` : `Restore finished with warnings (exit ${r.exitCode}): ${r.output.slice(0, 600)}`, !r.ok);
      } catch (e) { pgFlash(e.message, true); }
      btn.disabled = false; btn.textContent = 'Restore…';
    }));
  };

  document.getElementById('make-backup').addEventListener('click', async (e) => {
    const b = e.target;
    b.disabled = true; b.textContent = `Backing up ${pg.db}…`;
    try {
      const made = await api(`${pgBase()}/backups`, { method: 'POST', body: JSON.stringify({ db: pg.db }) });
      pgFlash(`Saved ${made.file} (${fmtBytes(made.sizeBytes)}).`);
      list();
    } catch (err) { pgFlash(err.message, true); }
    b.disabled = false; b.textContent = `Back up ${pg.db} now`;
  });
  list();
}

// ---------------------------------------------------------------- caddy routes tab

function caddyBase() {
  return `/api/hosts/${state.host.id}/containers/${encodeURIComponent(state.container)}/caddy`;
}

function sparkline(values, w = 220, h = 28) {
  const max = Math.max(1, ...values);
  const step = w / Math.max(1, values.length - 1);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`).join(' ');
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><polyline points="${pts}" /></svg>`;
}

async function renderRoutes(body) {
  body.innerHTML = '<p class="muted">Reading the Caddyfile and checking each upstream from inside Caddy…</p>';
  let ov, tr;
  try {
    [ov, tr] = await Promise.all([api(caddyBase()), api(`${caddyBase()}/traffic?minutes=60`).catch((e) => ({ error: e.message }))]);
  } catch (e) {
    body.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }
  if (state.tab !== 'routes') return;
  state.caddyText = state.caddyText ?? null;

  const broken = ov.routes.reduce((n, r) => n + r.targets.filter((t) => t.check && !t.check.ok).length, 0);
  $note.textContent = broken ? `${broken} upstream${broken > 1 ? 's' : ''} unreachable` : `${ov.routes.length} routes`;

  const traffic = tr && !tr.error ? tr : null;
  const rows = ov.routes.map((r) => {
    const t = traffic && traffic.routes[r.match];
    return r.kind === 'proxy' && r.targets.length ? r.targets.map((x, i) => {
      const chk = x.check;
      const dest = x.isDeckhand ? '<span class="chip ok">deckhand</span>'
        : x.container ? `<span class="dot ${stateDot(x.container.state)}"></span> <span class="mono">${esc(x.container.ref)}</span>`
        : x.onHost ? '<span class="muted">this server</span>'
        : chk && chk.ok ? '<span class="muted">reached by network alias</span>'
        : '<span class="bad-text">no container with this name</span>';
      const reach = !chk ? '' : chk.ok
        ? `<span class="chip ${chk.code >= 500 ? 'warn' : 'ok'}">${chk.code}</span>`
        : `<span class="chip bad" title="${esc(chk.error)}">down</span><div class="muted small reach-why">${esc(chk.error)}</div>`;
      return `<tr class="${chk && !chk.ok ? 'route-bad' : ''}">
        ${i === 0 ? `<td rowspan="${r.targets.length}" class="mono route-path">${esc(r.match)}${r.stripsPrefix ? '<div class="muted small">prefix stripped</div>' : ''}</td>` : ''}
        <td class="mono">${esc(x.upstream)}</td>
        <td>${dest}</td>
        <td>${reach}</td>
        ${i === 0 ? `<td rowspan="${r.targets.length}" class="num mono">${t ? `${t.requests.toLocaleString()}<div class="muted small">${t.s5 ? `<span class="bad-text">${t.errorRate}% 5xx</span> · ` : ''}p95 ${t.p95ms ?? '–'} ms</div>` : '<span class="muted">–</span>'}</td>` : ''}
      </tr>`;
    }).join('') : `<tr><td class="mono route-path">${esc(r.match)}</td><td colspan="3" class="muted">${esc(r.kind)}${r.upstreams.length ? ` → ${esc(r.upstreams.join(' '))}` : ''}</td><td class="num mono">${t ? t.requests : '–'}</td></tr>`;
  }).join('');

  const trafficHead = traffic && traffic.total
    ? `<div class="traffic-head panel"><div><div class="meter-label">requests · last hour</div><div class="meter-big">${traffic.total.toLocaleString()}</div></div>${sparkline(traffic.perMinute)}</div>`
    : '';
  const logHint = traffic && !traffic.accessLogOn
    ? `<div class="flash">Traffic numbers need Caddy's access log. Add a <span class="mono">log</span> line inside your site block (e.g. under <span class="mono">${esc(ov.sites[0] || ':80')} {</span>). <button class="btn small" id="add-log">Add it in the editor</button></div>`
    : '';

  body.innerHTML = `
    ${trafficHead}
    ${logHint}
    <h2 class="row-head"><span>Routes</span><span class="head-meta">${esc(ov.configPath)} · upstreams checked from inside Caddy</span></h2>
    <div class="panel scroll-x"><table class="grid compact routes">
      <thead><tr><th>Path</th><th>Upstream</th><th>Container</th><th>Reachable</th><th class="num">Last hour</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="muted">No routes found.</td></tr>'}</tbody>
    </table></div>

    <h2 class="row-head"><span>Caddyfile</span><span class="head-meta">validated before saving · rolled back if Caddy rejects the reload</span></h2>
    <div id="caddy-flash"></div>
    <textarea id="caddy-text" class="yaml-editor caddy" spellcheck="false">${esc(state.caddyText ?? ov.caddyfile)}</textarea>
    <div class="toolbar">
      <button class="btn primary" id="caddy-save">Save &amp; reload</button>
      <button class="btn" id="caddy-revert">Discard changes</button>
      <span class="spacer"></span>
      <details class="quiet history-pick"><summary>Previous versions</summary><div id="caddy-history" class="muted small">Loading…</div></details>
    </div>`;

  const ta = document.getElementById('caddy-text');
  ta.addEventListener('input', () => { state.caddyText = ta.value; });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('    ', ta.selectionStart, ta.selectionEnd, 'end'); state.caddyText = ta.value; }
    else if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); }
  });
  const cflash = (m, bad) => flash(document.getElementById('caddy-flash'), m, bad);

  const save = async () => {
    const btn = document.getElementById('caddy-save');
    btn.disabled = true; btn.textContent = 'Validating…';
    try {
      const r = await api(caddyBase(), { method: 'PUT', body: JSON.stringify({ caddyfile: ta.value }) });
      if (r.ok) {
        state.caddyText = null;
        if (r.unchanged) { cflash('No changes to save.'); btn.disabled = false; btn.textContent = 'Save & reload'; return; }
        cflash('Saved and reloaded. Caddy is serving the new config.');
        return renderRoutes(body);
      }
      const box = document.getElementById('caddy-flash');
      box.innerHTML = `<div class="flash error"><b>${r.stage === 'validate' ? 'Not saved: Caddy says the file is invalid.' : 'Caddy rejected the new config when reloading, so the previous Caddyfile was put back.'}</b><pre class="caddy-out">${esc(r.output || '')}</pre></div>`;
    } catch (e) { cflash(e.message, true); }
    btn.disabled = false; btn.textContent = 'Save & reload';
  };
  document.getElementById('caddy-save').addEventListener('click', save);
  document.getElementById('caddy-revert').addEventListener('click', () => { state.caddyText = null; ta.value = ov.caddyfile; });
  const addLog = document.getElementById('add-log');
  if (addLog) addLog.addEventListener('click', () => {
    const site = ov.sites[0] || ':80';
    const i = ta.value.indexOf(`${site} {`);
    if (i < 0) return cflash(`Couldn't find "${site} {" in the file; add "log" inside your site block by hand.`, true);
    const at = i + `${site} {`.length;
    ta.value = `${ta.value.slice(0, at)}\n    log${ta.value.slice(at)}`;
    state.caddyText = ta.value;
    ta.focus(); ta.setSelectionRange(at + 1, at + 8);
    ta.scrollIntoView({ block: 'center' });
    cflash('Added. Review it, then Save & reload.');
  });

  document.querySelector('.history-pick').addEventListener('toggle', async (e) => {
    if (!e.target.open) return;
    const box = document.getElementById('caddy-history');
    try {
      const h = await api(`${caddyBase()}/history`);
      box.innerHTML = h.length ? h.slice(0, 15).map((v) => `<button class="btn small" data-hid="${esc(v.id)}">${esc(new Date(v.savedAt).toLocaleString())}</button>`).join(' ')
        : 'No earlier versions yet. Each save keeps the file it replaced.';
      box.querySelectorAll('[data-hid]').forEach((b) => b.addEventListener('click', async () => {
        const r = await api(`${caddyBase()}/history/${encodeURIComponent(b.dataset.hid)}`);
        ta.value = r.caddyfile; state.caddyText = ta.value;
        cflash(`Loaded the version from ${b.textContent} into the editor. Save & reload to put it back.`);
      }));
    } catch (err) { box.textContent = err.message; }
  });
}

// ---------------------------------------------------------------- storage page

async function goStorage() {
  cleanup();
  state.view = 'storage';
  setNav('storage');
  setCrumbs([{ label: 'storage' }]);
  $note.textContent = '';
  $app.innerHTML = '<p class="muted">Asking Docker where the space went…</p>';
  let hostList;
  try { hostList = await api('/api/hosts'); } catch (_) { return; }
  if (!hostList.length) { $app.innerHTML = '<p class="muted">Add a host first.</p>'; return; }
  if (!state.storageHost || !hostList.some((h) => h.id === state.storageHost)) state.storageHost = hostList[0].id;
  renderStorage(hostList);
}

async function renderStorage(hostList, fresh) {
  const hid = state.storageHost;
  const host = hostList.find((h) => h.id === hid);
  let s, sys;
  try {
    [s, sys] = await Promise.all([api(`/api/hosts/${hid}/storage${fresh ? '?fresh=1' : ''}`), api(`/api/hosts/${hid}/stats`)]);
  } catch (e) {
    $app.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }
  if (state.view !== 'storage') return;
  $note.textContent = '';

  const card = (key, label, r, note, action, danger) => `
    <div class="reclaim panel">
      <div class="meter-top"><span class="meter-label">${label}</span><span class="meter-big">${fmtBytes(r.bytes)}</span></div>
      <div class="meter-small muted">${r.count} item${r.count === 1 ? '' : 's'} · ${esc(note)}</div>
      ${action && r.count ? `<button class="btn small ${danger ? 'danger' : ''}" data-prune="${key}">${action}</button>` : ''}
    </div>`;
  const dd = s.dockerDisk;
  const rootNote = dd ? `Docker keeps its data in <span class="mono">${esc(s.dockerRoot)}</span>, on the <span class="mono">${esc(dd.mount)}</span> disk (${fmtBytes(dd.freeBytes)} free of ${fmtBytes(dd.totalBytes)}).` : '';
  const rootMount = dd ? dd.mount : '/';

  const imgRows = s.images.slice(0, 60).map((i) => `
    <tr class="${i.containers ? '' : 'dim'}">
      <td class="mono">${i.tags.length ? esc(i.tags.join(', ')) : '<span class="muted">&lt;untagged&gt;</span>'}${i.keep ? ' <span class="chip ok" title="Kept for instant rollback">rollback</span>' : ''}</td>
      <td class="num mono">${fmtBytes(i.unique)}${i.shared ? `<div class="muted small">+${fmtBytes(i.shared)} shared</div>` : ''}</td>
      <td class="num">${i.containers ? `${i.containers} in use` : '<span class="muted">unused</span>'}</td>
      <td class="muted small">${relTime(i.created)}</td>
      <td class="actions">${i.containers ? '' : `<button class="btn small" data-rm-image="${esc(i.id)}" data-label="${esc(i.tags[0] || i.id.slice(7, 19))}">Remove</button>`}</td>
    </tr>`).join('');
  const volRows = s.volumes.map((v) => `
    <tr class="${v.refCount === 0 ? 'dim' : ''}">
      <td class="mono">${esc(v.name)}${v.project ? `<div class="muted small">compose · ${esc(v.project)}</div>` : ''}</td>
      <td class="num mono">${v.size >= 0 ? fmtBytes(v.size) : '?'}</td>
      <td class="num">${v.refCount > 0 ? `${v.refCount} container${v.refCount > 1 ? 's' : ''}` : '<span class="warn-text">not attached</span>'}</td>
      <td class="actions">${v.refCount === 0 ? `<button class="btn small danger" data-rm-volume="${esc(v.name)}">Delete…</button>` : ''}</td>
    </tr>`).join('');
  const stopRows = s.stopped.map((c) => `
    <tr><td class="mono">${esc(c.name)}${c.project ? `<div class="muted small">compose · ${esc(c.project)}</div>` : ''}</td><td class="muted small">${esc(c.status)}</td><td class="num mono">${fmtBytes(c.size)}</td>
    <td class="actions"><button class="btn small" data-rm-container="${esc(c.id)}" data-label="${esc(c.name)}">Remove</button></td></tr>`).join('');

  $app.innerHTML = `
    <div class="home-head">
      <div><h1>Storage</h1><div class="muted">${hostList.length > 1 ? `<select id="storage-host" class="mono">${hostList.map((h) => `<option value="${h.id}" ${h.id === hid ? 'selected' : ''}>${esc(h.name)}</option>`).join('')}</select>` : esc(host.name)}</div></div>
      <button class="btn small" id="storage-refresh" style="margin-left:auto">Refresh</button>
    </div>
    <div id="storage-flash"></div>
    ${renderMeters(sys.system)}
    <p class="muted">${rootNote}</p>

    <h2>Docker can free</h2>
    <div class="reclaims">
      ${card('dangling-images', 'untagged images', s.reclaimable.danglingImages, 'leftovers from rebuilds', 'Remove')}
      ${card('unused-images', 'unused images', s.reclaimable.unusedImages, `no container uses them · keeps last ${s.keepBuilds} deckhand builds`, 'Remove')}
      ${card('build-cache', 'build cache', s.reclaimable.buildCache, 'rebuilt on next build', 'Clear')}
      ${card('stopped-containers', 'stopped containers', s.reclaimable.stoppedContainers, 'their writable layers', 'Remove all…', true)}
    </div>
    <p class="muted small">Totals: images ${fmtBytes(s.totals.images.bytes)} · containers ${fmtBytes(s.totals.containers.bytes)} · volumes ${fmtBytes(s.totals.volumes.bytes)} · build cache ${fmtBytes(s.totals.buildCache.bytes)}. Volumes hold your data, so they are only ever deleted one at a time.</p>

    <h2>Images</h2>
    <div class="panel scroll-x"><table class="grid compact"><thead><tr><th>Image</th><th class="num">Size</th><th class="num">Used by</th><th>Created</th><th></th></tr></thead><tbody>${imgRows || '<tr><td colspan="5" class="muted">No images.</td></tr>'}</tbody></table></div>

    <h2>Volumes</h2>
    <div class="panel scroll-x"><table class="grid compact"><thead><tr><th>Volume</th><th class="num">Size</th><th class="num">Attached to</th><th></th></tr></thead><tbody>${volRows || '<tr><td colspan="4" class="muted">No volumes.</td></tr>'}</tbody></table></div>

    ${s.stopped.length ? `<h2>Stopped containers</h2><div class="panel scroll-x"><table class="grid compact"><thead><tr><th>Container</th><th>Status</th><th class="num">Size</th><th></th></tr></thead><tbody>${stopRows}</tbody></table></div>` : ''}

    <h2 class="row-head"><span>Biggest folders</span><span class="head-meta">for space Docker doesn't account for</span></h2>
    <div class="toolbar">
      <input id="folder-path" class="mono" value="${esc(state.folderPath || '/')}" style="width:260px" />
      <button class="btn" id="folder-scan">Scan</button>
      <span class="muted small">Reads as the user deckhand runs as; folders it can't read are skipped. Big disks take a minute.</span>
    </div>
    <div id="folder-result"></div>`;

  const sflash = (m, bad) => flash(document.getElementById('storage-flash'), m, bad);
  const reload = () => renderStorage(hostList, true);
  document.getElementById('storage-refresh').addEventListener('click', reload);
  const sel = document.getElementById('storage-host');
  if (sel) sel.addEventListener('change', () => { state.storageHost = sel.value; renderStorage(hostList); });

  $app.querySelectorAll('[data-prune]').forEach((b) => b.addEventListener('click', async () => {
    const target = b.dataset.prune;
    if (target === 'stopped-containers' && !confirm(`Remove all stopped containers?\n\n${s.stopped.map((c) => c.name).join('\n')}\n\nTheir volumes are kept.`)) return;
    b.disabled = true; b.textContent = 'Working…';
    try {
      const r = await api(`/api/hosts/${hid}/storage/prune`, { method: 'POST', body: JSON.stringify({ target }) });
      sflash(`Freed ${fmtBytes(r.reclaimed)}${r.removed ? ` (${r.removed} removed)` : ''}.${r.failed.length ? ` Skipped: ${r.failed.join('; ')}` : ''}`, r.failed.length > 0);
      reload();
    } catch (e) { sflash(e.message, true); b.disabled = false; }
  }));
  const remove = async (kind, id, label, confirmText) => {
    try {
      await api(`/api/hosts/${hid}/storage/remove`, { method: 'POST', body: JSON.stringify({ kind, id, confirm: confirmText }) });
      sflash(`Removed ${label}.`);
      reload();
    } catch (e) { sflash(e.message, true); }
  };
  $app.querySelectorAll('[data-rm-image]').forEach((b) => b.addEventListener('click', () => {
    if (confirm(`Remove image ${b.dataset.label}?`)) remove('image', b.dataset.rmImage, b.dataset.label);
  }));
  $app.querySelectorAll('[data-rm-container]').forEach((b) => b.addEventListener('click', () => {
    if (confirm(`Remove stopped container ${b.dataset.label}?`)) remove('container', b.dataset.rmContainer, b.dataset.label);
  }));
  $app.querySelectorAll('[data-rm-volume]').forEach((b) => b.addEventListener('click', () => {
    const name = b.dataset.rmVolume;
    const typed = prompt(`Delete volume "${name}" and everything stored in it? This can't be undone.\n\nType the volume name to confirm:`);
    if (typed === null) return;
    remove('volume', name, name, typed.trim());
  }));

  const scan = async (p) => {
    state.folderPath = p;
    document.getElementById('folder-path').value = p;
    const out = document.getElementById('folder-result');
    out.innerHTML = '<p class="muted">Measuring…</p>';
    try {
      const r = await api(`/api/hosts/${hid}/storage/folders?path=${encodeURIComponent(p)}`);
      const max = Math.max(1, ...r.children.map((c) => c.bytes));
      const parent = p !== '/' ? p.replace(/\/[^/]+\/?$/, '') || '/' : null;
      out.innerHTML = `
        <div class="panel folders">
          ${parent ? `<button class="folder-row up" data-path="${esc(parent)}"><span class="mono">..</span></button>` : ''}
          ${r.children.map((c) => `
            <button class="folder-row" data-path="${esc(c.path)}">
              <span class="mono f-name">${esc(c.path)}</span>
              <span class="bar"><i class="${c.bytes / max > 0.6 ? 'warn' : 'ok'}" style="width:${(c.bytes / max) * 100}%"></i></span>
              <span class="mono f-size">${fmtBytes(c.bytes)}</span>
            </button>`).join('') || '<p class="muted pad">Nothing readable here.</p>'}
        </div>
        <p class="muted small">${r.total != null ? `${esc(p)} uses ${fmtBytes(r.total)} on this disk.` : ''}${r.partial ? ' Some folders could not be read and are not counted.' : ''}</p>`;
      out.querySelectorAll('.folder-row').forEach((b) => b.addEventListener('click', () => scan(b.dataset.path)));
    } catch (e) { out.innerHTML = `<div class="flash error">${esc(e.message)}</div>`; }
  };
  document.getElementById('folder-scan').addEventListener('click', () => scan(document.getElementById('folder-path').value.trim() || '/'));
  void rootMount;
}

// ---------------------------------------------------------------- alerts page

const RULES = [
  ['containerCrash', 'A container crashes', 'exits with an error or is killed for memory; deliberate stops are ignored'],
  ['restartLoop', 'A container keeps restarting', '3 crashes within 10 minutes'],
  ['unhealthy', 'A health check fails', 'containers with a HEALTHCHECK'],
  ['serviceDown', 'A watched service stops or fails', 'choose which ones on the services page'],
  ['hostUnreachable', 'A host can’t be reached', ''],
  ['deployFailed', 'A deploy or rollback fails', ''],
  ['backupFailed', 'A scheduled backup fails', ''],
  ['backupSucceeded', 'A scheduled backup succeeds', 'can be noisy'],
  ['recoveries', 'Things recover', 'a follow-up when a problem clears'],
];

async function goAlerts(msg, msgBad) {
  cleanup();
  state.view = 'alerts';
  setNav('alerts');
  setCrumbs([{ label: 'alerts' }]);
  $note.textContent = '';
  $app.innerHTML = '<p class="muted">Loading…</p>';
  let a, sc;
  try { [a, sc] = await Promise.all([api('/api/alerts'), api('/api/schedules')]); } catch (_) { return; }
  if (state.view !== 'alerts') return;
  $note.textContent = a.firing.length ? `${a.firing.length} active` : '';
  const r = a.rules;

  const chRows = a.channels.map((c) => `
    <tr>
      <td><b>${esc(c.name)}</b><div class="muted small">${esc(c.kind)} · ${esc(c.summary)}</div></td>
      <td><label class="toggle"><input type="checkbox" data-ch-enable="${c.id}" ${c.enabled ? 'checked' : ''}/> on</label></td>
      <td class="actions"><button class="btn small" data-ch-test="${c.id}">Send test</button><button class="btn small danger" data-ch-del="${c.id}" data-name="${esc(c.name)}">Remove</button></td>
    </tr>`).join('');

  const freqLabel = (s) => ({ '1h': 'every hour', '6h': 'every 6 hours', '12h': 'every 12 hours', daily: 'daily', weekly: `weekly on ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][s.weekday]}` }[s.frequency] || s.frequency);
  const schRows = sc.schedules.map((s) => `
    <tr class="${s.enabled ? '' : 'dim'}">
      <td class="mono">${esc(s.db)}<div class="muted small">${esc(s.container)} · ${esc(s.hostName)}</div></td>
      <td>${freqLabel(s)} at ${esc(s.atTime)}<div class="muted small">${esc(s.tz)} · keeps ${s.keep}</div></td>
      <td>${s.nextRunAt && s.enabled ? new Date(s.nextRunAt).toLocaleString() : '<span class="muted">paused</span>'}</td>
      <td>${s.lastRunAt ? `<span class="chip ${s.lastStatus === 'success' ? 'ok' : 'bad'}">${esc(s.lastStatus)}</span> <span class="muted small">${relTime(s.lastRunAt)}</span>${s.lastError ? `<div class="muted small reach-why">${esc(s.lastError)}</div>` : ''}` : '<span class="muted">never</span>'}</td>
      <td class="actions"><button class="btn small" data-sch-run="${s.id}">Run now</button><button class="btn small" data-sch-open="${s.hostId}|${esc(s.container)}">Edit</button></td>
    </tr>`).join('');

  const evRows = a.events.slice(0, 40).map((e) => `
    <tr><td><span class="dot ${e.severity === 'info' ? '' : e.severity}"></span></td>
    <td>${esc(e.subject)}<div class="muted small">${esc(e.message)}</div></td>
    <td class="muted small nowrap">${relTime(e.ts)}</td>
    <td class="muted small">${Object.keys(e.delivery).length ? Object.entries(e.delivery).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join('<br>') : 'no channels'}</td></tr>`).join('');

  $app.innerHTML = `
    <h1>Alerts &amp; automation</h1>
    <p class="muted">deckhand checks every minute and listens to Docker live. You get one message when something breaks and one when it recovers, not a stream.</p>
    <div id="alerts-flash"></div>
    ${a.firing.length ? `<div class="flash error">${a.firing.length} problem${a.firing.length > 1 ? 's are' : ' is'} active right now (see recent alerts below).</div>` : ''}

    <h2>Where alerts go</h2>
    ${a.channels.length ? `<div class="panel"><table class="grid compact"><tbody>${chRows}</tbody></table></div>` : '<p class="muted">No channels yet, so alerts are only recorded here. Add one to get them on your phone.</p>'}
    <details class="quiet" ${a.channels.length ? '' : 'open'}>
      <summary>Add a channel</summary>
      <form class="stack panel" id="add-channel">
        <label>Type
          <select name="kind" id="ch-kind">
            <option value="ntfy">ntfy (phone push, free, no account)</option>
            <option value="discord">Discord webhook</option>
            <option value="telegram">Telegram bot</option>
          </select>
        </label>
        <label>Name <input name="name" placeholder="my phone" /></label>
        <div class="substack" data-kind="ntfy">
          <label>Server <input name="server" class="mono" value="https://ntfy.sh" /></label>
          <label>Topic <input name="topic" class="mono" placeholder="rqz-server1-${Math.random().toString(36).slice(2, 8)}" /></label>
          <label>Access token (only for protected topics) <input name="token" class="mono" type="password" autocomplete="off" /></label>
          <p class="muted small">Install the ntfy app, subscribe to the same topic, done. Anyone who knows a topic name on ntfy.sh can read it, so pick something hard to guess.</p>
        </div>
        <div class="substack" data-kind="discord" hidden>
          <label>Webhook URL <input name="webhookUrl" class="mono" type="password" placeholder="https://discord.com/api/webhooks/…" autocomplete="off" /></label>
          <p class="muted small">Discord channel → Edit channel → Integrations → Webhooks → New webhook → Copy URL.</p>
        </div>
        <div class="substack" data-kind="telegram" hidden>
          <label>Bot token <input name="botToken" class="mono" type="password" placeholder="123456:ABC…" autocomplete="off" /></label>
          <label>Chat ID <input name="chatId" class="mono" placeholder="123456789" /></label>
          <p class="muted small">Create a bot with @BotFather, send it a message, then get your chat id from @userinfobot.</p>
        </div>
        <button class="btn primary" type="submit">Add channel</button>
      </form>
    </details>

    <h2>When to alert</h2>
    <form class="panel rules" id="rules-form">
      ${RULES.map(([k, label, hint]) => `<label class="rule"><input type="checkbox" name="${k}" ${r[k] ? 'checked' : ''}/> <span>${label}${hint ? `<span class="muted small"> · ${hint}</span>` : ''}</span></label>`).join('')}
      <label class="rule"><input type="checkbox" name="diskEnabled" ${r.disk.enabled ? 'checked' : ''}/> <span>A disk is more than <input type="number" name="diskThreshold" min="50" max="99" value="${r.disk.threshold}" class="mono num-in" />% full</span></label>
      <label class="rule"><input type="checkbox" name="probeEnabled" ${r.probeDown.enabled ? 'checked' : ''}/> <span>A linked app's probe fails <input type="number" name="probeFailures" min="1" max="30" value="${r.probeDown.failures}" class="mono num-in" /> times in a row</span></label>
      <div class="toolbar" style="margin:6px 0 0"><button class="btn primary" type="submit">Save rules</button>${a.channels.length ? '<button class="btn" type="button" id="test-all">Send a test to all channels</button>' : ''}</div>
    </form>

    <h2>Scheduled backups</h2>
    ${sc.schedules.length ? `<div class="panel scroll-x"><table class="grid compact"><thead><tr><th>Database</th><th>When</th><th>Next</th><th>Last</th><th></th></tr></thead><tbody>${schRows}</tbody></table></div>` : '<p class="muted">None yet. Open a Postgres container → Database → Backups to schedule one.</p>'}
    <form class="toolbar" id="backup-dir-form">
      <label class="inline">Backup folder <input name="backupDir" class="mono" style="width:320px" placeholder="${esc(sc.effectiveDir)}" value="${esc(sc.backupDir)}" /></label>
      <button class="btn small" type="submit">Save</button>
      <span class="muted small">Now: <span class="mono">${esc(sc.effectiveDir)}</span>. Changing it doesn't move existing backups.</span>
    </form>

    <h2>Recent alerts</h2>
    ${a.events.length ? `<div class="panel scroll-x"><table class="grid compact events"><tbody>${evRows}</tbody></table></div>` : '<p class="muted">Nothing yet.</p>'}`;

  const aflash = (m, bad) => flash(document.getElementById('alerts-flash'), m, bad);
  if (msg) aflash(msg, msgBad);
  const kindSel = document.getElementById('ch-kind');
  kindSel.addEventListener('change', () => {
    document.querySelectorAll('#add-channel [data-kind]').forEach((d) => { d.hidden = d.dataset.kind !== kindSel.value; });
  });
  document.getElementById('add-channel').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const kind = f.get('kind');
    const pick = (keys) => Object.fromEntries(keys.map((k) => [k, f.get(k) || (k === 'topic' ? e.target.topic.placeholder : '')]));
    const config = kind === 'ntfy' ? pick(['server', 'topic', 'token']) : kind === 'discord' ? pick(['webhookUrl']) : pick(['botToken', 'chatId']);
    try {
      const ch = await api('/api/alerts/channels', { method: 'POST', body: JSON.stringify({ kind, name: f.get('name') || kind, config }) });
      const t = await api(`/api/alerts/channels/${ch.id}/test`, { method: 'POST', body: '{}' });
      goAlerts(t.ok ? `Added ${ch.name} and sent a test message. Check that it arrived.` : `Added ${ch.name}, but the test message failed: ${t.error}`, !t.ok);
    } catch (err) { aflash(err.message, true); }
  });
  $app.querySelectorAll('[data-ch-test]').forEach((b) => b.addEventListener('click', async () => {
    const t = await api(`/api/alerts/channels/${b.dataset.chTest}/test`, { method: 'POST', body: '{}' });
    aflash(t.ok ? 'Test sent.' : `Test failed: ${t.error}`, !t.ok);
  }));
  $app.querySelectorAll('[data-ch-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(`Remove channel ${b.dataset.name}?`)) return;
    await api(`/api/alerts/channels/${b.dataset.chDel}`, { method: 'DELETE' });
    goAlerts();
  }));
  $app.querySelectorAll('[data-ch-enable]').forEach((b) => b.addEventListener('change', async () => {
    await api(`/api/alerts/channels/${b.dataset.chEnable}`, { method: 'PATCH', body: JSON.stringify({ enabled: b.checked }) });
  }));
  document.getElementById('rules-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = Object.fromEntries(RULES.map(([k]) => [k, f[k].checked]));
    body.disk = { enabled: f.diskEnabled.checked, threshold: Number(f.diskThreshold.value) };
    body.probeDown = { enabled: f.probeEnabled.checked, failures: Number(f.probeFailures.value) };
    try { await api('/api/alerts/rules', { method: 'PUT', body: JSON.stringify(body) }); aflash('Rules saved.'); } catch (err) { aflash(err.message, true); }
  });
  const ta = document.getElementById('test-all');
  if (ta) ta.addEventListener('click', async () => {
    const r2 = await api('/api/alerts/test-all', { method: 'POST', body: '{}' });
    aflash(`Test sent: ${Object.entries(r2.delivery || {}).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  });
  $app.querySelectorAll('[data-sch-run]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = 'Running…';
    const r2 = await api(`/api/schedules/${b.dataset.schRun}/run`, { method: 'POST', body: '{}' }).catch((e) => ({ ok: false, error: e.message }));
    goAlerts(r2.ok ? `Backup saved: ${r2.file}${r2.removed.length ? `, removed ${r2.removed.length} old` : ''}.` : `Backup failed: ${r2.error}`, !r2.ok);
  }));
  $app.querySelectorAll('[data-sch-open]').forEach((b) => b.addEventListener('click', async () => {
    const [hid, ctr] = b.dataset.schOpen.split('|');
    const hostList = await api('/api/hosts');
    const h = hostList.find((x) => x.id === hid);
    if (!h) return;
    state.host = h; state.view = 'host'; setNav('hosts');
    state.container = ctr; state.tab = 'database';
    state.engineFor = `${hid}/${ctr}`; state.engine = 'postgres';
    state.pg = { sub: 'backups', db: null, readOnly: true };
    renderApp();
  }));
  document.getElementById('backup-dir-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r2 = await api('/api/settings/backup-dir', { method: 'PUT', body: JSON.stringify({ backupDir: e.target.backupDir.value }) });
      goAlerts(`Backups now go to ${r2.effectiveDir}.`);
    } catch (err) { aflash(err.message, true); }
  });
}

// ---------------------------------------------------------------- home view

const HOME_REFRESH_MS = 15_000;

function goHome() {
  state.view = 'home';
  setNav('home');
  if (location.hash && location.hash !== '#home') history.replaceState(null, '', '#home');
  renderHome();
}

function pct(n) { return n == null ? '–' : `${Math.round(n)}%`; }
function level(p) { return p == null ? '' : p >= 90 ? 'bad' : p >= 75 ? 'warn' : 'ok'; }

function meter(label, usedPct, big, small) {
  return `
    <div class="meter panel">
      <div class="meter-top"><span class="meter-label">${esc(label)}</span><span class="meter-big">${esc(big)}</span></div>
      <div class="bar"><i class="${level(usedPct)}" style="width:${Math.max(0, Math.min(100, usedPct ?? 0))}%"></i></div>
      <div class="meter-small muted">${esc(small)}</div>
    </div>`;
}

function renderMeters(st) {
  if (!st) return '';
  if (st.error) return `<div class="flash error">System stats from ${esc(st.host)}: ${esc(st.error)}</div>`;
  const out = [];
  out.push(meter('cpu', st.cpuPercent, pct(st.cpuPercent),
    st.load1 != null ? `load ${st.load1.toFixed(2)}${st.cores ? ` · ${st.cores} cores` : ''}` : ''));
  if (st.mem) {
    const used = st.mem.totalBytes - st.mem.availableBytes;
    const p = (used / st.mem.totalBytes) * 100;
    out.push(meter('memory', p, pct(p), `${fmtBytes(st.mem.availableBytes)} free of ${fmtBytes(st.mem.totalBytes)}`));
  }
  for (const d of st.disks) {
    if (d.error) { out.push(meter(d.path, null, '?', d.error)); continue; }
    const p = ((d.totalBytes - d.freeBytes) / d.totalBytes) * 100;
    out.push(meter(d.path, p, pct(p), `${fmtBytes(d.freeBytes)} free of ${fmtBytes(d.totalBytes)}`));
  }
  return `<section class="meters">${out.join('')}</section>`;
}

/** Icon markup: emoji, image URL, si:<slug>, or the site's favicon with a letter fallback. */
function iconHtml(link, cls = 'icon') {
  const letter = `<span class="${cls} letter">${esc((link.name || '?').trim().charAt(0).toUpperCase())}</span>`;
  const ic = (link.icon || '').trim();
  if (ic.startsWith('si:')) {
    const slug = encodeURIComponent(ic.slice(3).trim().toLowerCase());
    return `<img class="${cls}" alt="" loading="lazy" src="https://cdn.simpleicons.org/${slug}/8fa1ad" data-fallback="${esc(link.name)}">`;
  }
  if (/^(https?:\/\/|\/)/.test(ic)) return `<img class="${cls}" alt="" loading="lazy" src="${esc(ic)}" data-fallback="${esc(link.name)}">`;
  if (ic) return `<span class="${cls} emoji">${esc(ic)}</span>`;
  try {
    const u = new URL(link.href, location.href);
    return `<img class="${cls}" alt="" loading="lazy" src="${esc(u.origin)}/favicon.ico" data-fallback="${esc(link.name)}">`;
  } catch (_) {
    return letter;
  }
}

function wireIconFallbacks(root) {
  root.querySelectorAll('img[data-fallback]').forEach((img) => {
    img.addEventListener('error', () => {
      const span = document.createElement('span');
      span.className = img.className + ' letter';
      span.textContent = (img.dataset.fallback || '?').trim().charAt(0).toUpperCase();
      img.replaceWith(span);
    }, { once: true });
  });
}

const LINK_DOT = { running: 'ok', unhealthy: 'bad', restarting: 'warn', stopped: 'bad', missing: 'warn', unknown: 'warn' };

function linkCard(l) {
  const dot = l.status ? `<span class="dot ${LINK_DOT[l.status] || ''}" title="${esc(l.statusText || l.status)}"></span>` : '';
  const ext = /^https?:/i.test(l.href) ? ' target="_blank" rel="noreferrer"' : '';
  return `
    <a class="link-card panel" href="${esc(l.href)}"${ext} data-find="${esc((l.name + ' ' + (l.description || '')).toLowerCase())}">
      ${iconHtml(l)}
      <span class="link-text">
        <span class="link-name">${esc(l.name)}</span>
        ${l.description ? `<span class="link-desc">${esc(l.description)}</span>` : ''}
      </span>
      ${dot}
    </a>`;
}

function stackTile(s) {
  return `
    <button class="stack-tile panel" data-host="${esc(s.host || '')}" title="${esc(s.label)}">
      <span class="dot ${s.level}"></span>
      <span class="stack-name">${esc(s.name)}</span>
      <span class="stack-label">${esc(s.label.replace(/^⚠\s*/, ''))}</span>
    </button>`;
}

async function renderHome() {
  cleanup();
  setCrumbs([]);
  if (!$app.querySelector('.home')) $app.innerHTML = '<p class="muted">Loading…</p>';

  let m;
  try {
    m = await api('/api/home');
  } catch (e) {
    if (e.message !== 'Unauthorized') $app.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }
  if (state.view !== 'home') return;

  document.title = m.title;
  $note.textContent = m.fleet ? `${m.fleet.runningLabel} running` : '';
  const filter = document.getElementById('home-filter');
  const keepFilter = filter ? filter.value : '';
  const hadFocus = filter && document.activeElement === filter;

  const groups = m.groups.map((g) => `
    <section class="link-group" data-group>
      <h2>${esc(g.name)}</h2>
      <div class="link-list">${g.links.map(linkCard).join('')}</div>
    </section>`).join('');

  const fleet = m.fleet;
  const stacks = fleet ? `
    <section class="stacks-section">
      <h2 class="row-head">
        <span>Stacks</span>
        <span class="head-meta">${esc(fleet.runningLabel)} running${fleet.problems ? ` · <b class="bad-text">${fleet.problems} problem${fleet.problems > 1 ? 's' : ''}</b>` : ''} · last deploy ${esc(fleet.lastDeployText)}</span>
      </h2>
      ${fleet.hostsUnreachable.length ? `<div class="flash error">Can't reach: ${esc(fleet.hostsUnreachable.join(', '))}</div>` : ''}
      <div class="stack-grid">${fleet.stacks.map(stackTile).join('') || '<p class="muted">No containers found.</p>'}</div>
    </section>` : '';

  const bookmarks = m.bookmarks.length ? `
    <section>
      <h2>Bookmarks</h2>
      <div class="bm-groups">
        ${m.bookmarks.map((b) => `
          <div class="bm-group" data-group>
            <div class="bm-title">${esc(b.name)}</div>
            ${b.links.map((l) => `
              <a class="bm" href="${esc(l.href)}" target="_blank" rel="noreferrer" data-find="${esc(l.name.toLowerCase())}">
                ${iconHtml(l, 'icon sm')}<span>${esc(l.name)}</span>
              </a>`).join('')}
          </div>`).join('')}
      </div>
    </section>` : '';

  $app.innerHTML = `
    <div class="home">
      <div class="home-head">
        <div>
          <h1>${esc(m.title)}</h1>
          ${m.subtitle ? `<div class="muted mono">${esc(m.subtitle)}</div>` : ''}
        </div>
        <input id="home-filter" class="filter" type="search" placeholder="Filter links  /" autocomplete="off" value="${esc(keepFilter)}" />
      </div>
      ${m.configError ? `<div class="flash error">home config: ${esc(m.configError)} <a href="#" id="fix-config">Edit page</a></div>` : ''}
      ${renderMeters(m.stats)}
      ${groups ? `<div class="link-groups">${groups}</div>` : ''}
      ${stacks}
      ${bookmarks}
      <div class="home-foot">
        <button class="btn small" id="edit-home">Edit page</button>
        <span class="muted mono">${m.configSource === 'home.yaml' ? 'home.yaml' : 'using home.example.yaml (saving creates home.yaml)'}</span>
      </div>
    </div>`;

  wireIconFallbacks($app);

  const f = document.getElementById('home-filter');
  const applyFilter = () => {
    const q = f.value.trim().toLowerCase();
    $app.querySelectorAll('[data-find]').forEach((el) => { el.hidden = q && !el.dataset.find.includes(q); });
    $app.querySelectorAll('[data-group]').forEach((g) => {
      g.hidden = q && !g.querySelector('[data-find]:not([hidden])');
    });
  };
  f.addEventListener('input', applyFilter);
  f.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = $app.querySelector('[data-find]:not([hidden])');
      if (first) first.click();
    } else if (e.key === 'Escape') {
      f.value = ''; applyFilter(); f.blur();
    }
  });
  applyFilter();
  if (hadFocus) { f.focus(); f.setSelectionRange(f.value.length, f.value.length); }

  document.getElementById('edit-home').addEventListener('click', renderHomeEditor);
  const fix = document.getElementById('fix-config');
  if (fix) fix.addEventListener('click', (e) => { e.preventDefault(); renderHomeEditor(); });

  $app.querySelectorAll('.stack-tile').forEach((t) => {
    t.addEventListener('click', async () => {
      const hosts = await api('/api/hosts');
      const h = hosts.find((x) => x.name === t.dataset.host);
      if (h) goHost(h); else goHosts();
    });
  });

  const timer = setTimeout(() => { if (state.view === 'home') renderHome(); }, HOME_REFRESH_MS);
  cleanups.push(() => clearTimeout(timer));
}

async function renderHomeEditor() {
  cleanup();
  state.view = 'home-edit';
  setCrumbs([{ label: 'home', href: 1, go: goHome }, { label: 'edit page' }]);
  $note.textContent = '';
  let cfg;
  try { cfg = await api('/api/home/config'); } catch (_) { return; }

  $app.innerHTML = `
    <h1>Edit home page</h1>
    <p class="muted">${cfg.source === 'home.yaml'
      ? `Editing <span class="mono">${esc(cfg.path)}</span>.`
      : `Showing the shipped example. Saving writes your own <span class="mono">${esc(cfg.path)}</span>; updates never overwrite it.`}
      Groups, links, bookmarks, icons and disks are all in here. See the comments at the top of the file.</p>
    <div id="edit-flash"></div>
    <textarea id="home-yaml" class="yaml-editor" spellcheck="false">${esc(cfg.yaml)}</textarea>
    <div class="toolbar">
      <button class="btn primary" id="save-home">Save</button>
      <button class="btn" id="cancel-home">Cancel</button>
      <span class="spacer"></span>
      <span class="muted mono" style="font-size:12px">Ctrl+S saves · Tab indents</span>
    </div>`;

  const ta = document.getElementById('home-yaml');
  const save = async () => {
    const btn = document.getElementById('save-home');
    btn.disabled = true;
    try {
      await api('/api/home/config', { method: 'PUT', body: JSON.stringify({ yaml: ta.value }) });
      goHome();
    } catch (e) {
      flash(document.getElementById('edit-flash'), e.message, true);
      btn.disabled = false;
    }
  };
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const { selectionStart: a, selectionEnd: b } = ta;
      ta.setRangeText('  ', a, b, 'end');
    } else if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault();
      save();
    }
  });
  document.getElementById('save-home').addEventListener('click', save);
  document.getElementById('cancel-home').addEventListener('click', goHome);
  ta.focus();
}

// ---------------------------------------------------------------- boot

document.getElementById('home-link').addEventListener('click', (e) => { e.preventDefault(); goHome(); });
document.querySelectorAll('#mainnav a').forEach((a) => {
  a.addEventListener('click', (e) => {
    e.preventDefault();
    if (!signedIn) return renderGate();
    history.replaceState(null, '', `#${a.dataset.go}`);
    goTo(a.dataset.go);
  });
});

// "/" jumps to the link filter from anywhere on the home page.
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || state.view !== 'home') return;
  const tag = (document.activeElement && document.activeElement.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  const f = document.getElementById('home-filter');
  if (f) { e.preventDefault(); f.focus(); }
});

function goTo(view) {
  if (view === 'hosts') goHosts();
  else if (view === 'power') goPower();
  else if (view === 'services') goServices();
  else if (view === 'account') goAccount();
  else if (view === 'files' || view.startsWith('files/')) goFiles(fxFromHash(view));
  else if (view === 'storage') goStorage();
  else if (view === 'alerts') goAlerts();
  else if (view === 'hermes') goHermes();
  else goHome();
}

(async function boot() {
  // Older versions kept the panel token itself in this browser. Use it once, then forget it.
  let old = null;
  try { old = localStorage.getItem('deckhand.token'); localStorage.removeItem('deckhand.token'); } catch (_) {}
  let status = 0;
  try { status = (await fetch('/api/session')).status; } catch (_) {}
  if (status === 200) signedIn = true;
  else if (old) await signIn(old);
  if (signedIn) return goTo(location.hash.replace('#', ''));
  if (status === 0) { $app.innerHTML = '<p class="muted">Can\'t reach deckhand. Reload to try again.</p>'; return; }
  renderGate();
})();

// ---------------------------------------------------------------- hermes view

function hermesIcon(name) {
  const s = 'fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"';
  return {
    send: `<svg viewBox="0 0 24 24" width="18" height="18" ${s} stroke-width="2.2"><path d="M12 19V5M5 12l7-7 7 7"/></svg>`,
    stop: '<svg viewBox="0 0 24 24" width="14" height="14"><rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor"/></svg>',
    edit: `<svg viewBox="0 0 24 24" width="18" height="18" ${s} stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
    copy: `<svg viewBox="0 0 24 24" width="15" height="15" ${s} stroke-width="2"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>`,
    check: `<svg viewBox="0 0 24 24" width="15" height="15" ${s} stroke-width="2.2"><path d="M20 6 9 17l-5-5"/></svg>`,
    menu: `<svg viewBox="0 0 24 24" width="18" height="18" ${s} stroke-width="2"><path d="M4 6h16M4 12h16M4 18h16"/></svg>`,
    tool: `<svg viewBox="0 0 24 24" width="13" height="13" ${s} stroke-width="2"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4Z"/></svg>`,
    pen: `<svg viewBox="0 0 24 24" width="14" height="14" ${s} stroke-width="2"><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
    trash: `<svg viewBox="0 0 24 24" width="14" height="14" ${s} stroke-width="2"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>`,
  }[name] || '';
}

/** Small, safe Markdown: escape everything first, then add formatting. */
function hermesMd(src) {
  const blocks = [];
  const text = esc(src).replace(/```(\w*)\n?([\s\S]*?)(?:```|$)/g, (_, lang, code) => {
    blocks.push(`<pre><div class="hm-code-lang">${lang || 'code'}</div><code>${code.replace(/\n$/, '')}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  const inline = (s) => s
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isTableSep = (l) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l);
  const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

  const lines = text.split('\n');
  let html = '';
  let list = null;
  let para = [];
  const flushPara = () => { if (para.length) { html += `<p>${inline(para.join('<br>'))}</p>`; para = []; } };
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const block = line.match(/^\u0000(\d+)\u0000$/);
    if (block) { flushPara(); closeList(); html += blocks[+block[1]]; continue; }

    // table: a |row| followed by a |---|---| separator
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushPara(); closeList();
      const head = cells(line);
      const aligns = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
      const td = (tag, c, k) => `<${tag}${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${inline(c)}</${tag}>`;
      let t = `<div class="hm-table-wrap"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>`;
      i += 2;
      while (i < lines.length && isTableRow(lines[i])) {
        const row = cells(lines[i]);
        t += `<tr>${head.map((_, k) => td('td', row[k] ?? '', k)).join('')}</tr>`;
        i++;
      }
      i--;
      html += `${t}</tbody></table></div>`;
      continue;
    }

    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flushPara(); closeList(); const n = Math.min(h[1].length + 2, 6); html += `<h${n}>${inline(h[2])}</h${n}>`; continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushPara(); closeList(); html += '<hr>'; continue; }
    const quote = line.match(/^\s*&gt;\s?(.*)$/);
    if (quote) { flushPara(); closeList(); html += `<blockquote>${inline(quote[1])}</blockquote>`; continue; }
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const t = ul ? 'ul' : 'ol';
      if (list !== t) { closeList(); html += `<${t}>`; list = t; }
      html += `<li>${inline((ul || ol)[1])}</li>`;
      continue;
    }
    if (!line.trim()) { flushPara(); closeList(); continue; }
    closeList();
    para.push(line);
  }
  flushPara();
  closeList();
  return html.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[+i]).replace(/<\/blockquote><blockquote>/g, '<br>');
}

function hermesCopy(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } finally { ta.remove(); }
  return Promise.resolve();
}

function hermesSourceLabel(src) {
  if (src === 'api_server') return 'web';
  if (src === 'cli' || src === 'tui' || src === 'local') return 'terminal';
  return src || 'other';
}

function hermesGroup(ts) {
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(new Date()) - day(new Date(ts * 1000))) / 86400000);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return 'Previous 7 days';
  if (diff < 30) return 'Previous 30 days';
  return 'Older';
}

/** Turn stored tool_calls into short "name: detail" lines. */
function hermesToolSummary(toolCalls) {
  let calls = toolCalls;
  if (typeof calls === 'string') { try { calls = JSON.parse(calls); } catch (_) { return []; } }
  if (!Array.isArray(calls)) return [];
  return calls.map((c) => {
    const fn = (c && c.function) || c || {};
    let args = fn.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch (_) { /* keep string */ } }
    const detail = args && typeof args === 'object'
      ? (args.command || args.query || args.url || args.path || args.action || JSON.stringify(args))
      : String(args || '');
    return { name: fn.name || 'tool', detail: String(detail).slice(0, 300) };
  });
}

function goHermes() {
  cleanup();
  state.view = 'hermes';
  setNav('hermes');
  setCrumbs([{ label: 'hermes' }]);
  if (location.hash !== '#hermes') history.replaceState(null, '', '#hermes');
  renderHermes();
  hermesDbInit();
}

function renderHermes() {
  let current = null;
  try { current = JSON.parse(localStorage.getItem('deckhand.hermes.current') || 'null'); } catch (_) {}
  try { localStorage.removeItem('deckhand.hermes.chat'); } catch (_) {}
  let msgs = [];
  let sessions = [];
  let ac = null;
  let searchTimer = null;
  cleanups.push(() => { if (ac) ac.abort(); clearTimeout(searchTimer); });

  const suggestions = [
    'Summarize my job emails from the last week',
    'How much free disk space is on the server?',
    'Search the web for the latest llama.cpp release',
    'What do you remember about me?',
  ];

  $app.innerHTML = `
    <section class="hermes" id="hermes">
      <aside class="hm-side">
        <button class="hm-newbtn" id="hm-new" type="button">${hermesIcon('edit')}<span>New chat</span></button>
        <input class="hm-search" id="hm-search" type="search" placeholder="Search chats" autocomplete="off" />
        <nav class="hm-sessions" id="hm-sessions"><p class="hm-side-note">Loading…</p></nav>
      </aside>
      <div class="hm-main-col">
        <header class="hm-top">
          <button class="hm-icon-btn hm-menu" id="hm-menu" type="button" title="Chats">${hermesIcon('menu')}</button>
          <div class="hm-title"><span class="hm-title-text" id="hm-title-text">Hermes</span><span class="hm-dot" id="hm-dot"></span><span class="hm-status" id="hm-status">checking…</span></div>
        </header>
        <div class="hm-welcome hm-col"><h1>What can I help with?</h1></div>
        <div class="hm-log" id="hm-log"><div class="hm-col" id="hm-list"></div></div>
        <div class="hm-col hm-composer-wrap">
          <div class="hm-readonly" id="hm-readonly" hidden>
            <span>This <b id="hm-ro-src"></b> session is read-only here.</span>
            <button type="button" class="hm-chip" id="hm-continue">Continue in a new chat</button>
          </div>
          <form class="hm-composer" id="hm-form">
            <textarea id="hm-input" rows="1" placeholder="Message Hermes"></textarea>
            <button class="hm-send" id="hm-send" type="submit" title="Send">${hermesIcon('send')}</button>
          </form>
          <div class="hm-chips">${suggestions.map((s) => `<button type="button" class="hm-chip hm-suggest">${esc(s)}</button>`).join('')}</div>
          <p class="hm-foot">Hermes runs locally on your server and can make mistakes. Double-check anything important.</p>
        </div>
      </div>
    </section>`;

  const root = document.getElementById('hermes');
  const logEl = document.getElementById('hm-log');
  const list = document.getElementById('hm-list');
  const input = document.getElementById('hm-input');
  const sendBtn = document.getElementById('hm-send');
  const form = document.getElementById('hm-form');

  const nearBottom = () => logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 120;
  const scroll = (force) => { if (force || nearBottom()) logEl.scrollTop = logEl.scrollHeight; };
  const setEmpty = () => root.classList.toggle('is-empty', list.children.length === 0);
  const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 220) + 'px'; };
  const updateSend = () => { sendBtn.disabled = !ac && !input.value.trim(); };
  const closeSide = () => root.classList.remove('side-open');
  const isReadOnly = () => !!(current && current.source && current.source !== 'api_server');
  const saveCurrent = () => { try { localStorage.setItem('deckhand.hermes.current', JSON.stringify(current)); } catch (_) {} };

  function setBusy(busy) {
    sendBtn.innerHTML = hermesIcon(busy ? 'stop' : 'send');
    sendBtn.title = busy ? 'Stop' : 'Send';
    updateSend();
  }

  function setStatus(ok, text) {
    document.getElementById('hm-dot').className = 'hm-dot ' + (ok ? 'is-on' : 'is-off');
    document.getElementById('hm-status').textContent = text;
  }

  function applyMode() {
    if (!root.isConnected) return;
    const ro = isReadOnly();
    document.getElementById('hm-readonly').hidden = !ro;
    form.hidden = ro;
    document.getElementById('hm-ro-src').textContent = ro ? hermesSourceLabel(current.source) : '';
    const s = current && sessions.find((x) => x.id === current.id);
    document.getElementById('hm-title-text').textContent = s ? s.title : 'Hermes';
    setEmpty();
  }

  function addUser(text) {
    const el = document.createElement('div');
    el.className = 'hm-msg hm-user';
    const bubble = document.createElement('div');
    bubble.className = 'hm-bubble';
    bubble.textContent = text;
    el.appendChild(bubble);
    list.appendChild(el);
  }

  function addAssistant() {
    const el = document.createElement('div');
    el.className = 'hm-msg hm-assistant';
    el.innerHTML = `
      <div class="hm-avatar">H</div>
      <div class="hm-main">
        <details class="hm-think" hidden><summary>Thinking…</summary><div class="hm-think-body"></div></details>
        <div class="hm-tools"></div>
        <div class="hm-content"></div>
        <div class="hm-actions" hidden><button type="button" class="hm-icon-btn hm-copy" title="Copy">${hermesIcon('copy')}</button></div>
      </div>`;
    const think = el.querySelector('.hm-think');
    const thinkBody = el.querySelector('.hm-think-body');
    const summary = think.querySelector('summary');
    const tools = el.querySelector('.hm-tools');
    const content = el.querySelector('.hm-content');
    const actions = el.querySelector('.hm-actions');
    const awaitingOutput = [];
    let raw = '';
    el.querySelector('.hm-copy').addEventListener('click', async (e) => {
      const b = e.currentTarget;
      await hermesCopy(raw).catch(() => {});
      b.innerHTML = hermesIcon('check');
      setTimeout(() => { b.innerHTML = hermesIcon('copy'); }, 1500);
    });
    list.appendChild(el);
    const view = {
      pending() { content.innerHTML = '<span class="hm-typing"><i></i><i></i><i></i></span>'; },
      thinking(t) { think.hidden = false; thinkBody.textContent = t; },
      label(l) { summary.textContent = l; },
      tool(name, detail) {
        const row = document.createElement('div');
        row.className = 'hm-tool';
        row.innerHTML = `<div class="hm-tool-line">${hermesIcon('tool')}<span>${esc(name)}</span>${detail ? `<code>${esc(detail)}</code>` : ''}</div>`;
        tools.appendChild(row);
        awaitingOutput.push(row);
      },
      toolOutput(name, out) {
        if (!awaitingOutput.length) view.tool(name, '');
        const row = awaitingOutput.shift();
        const d = document.createElement('details');
        d.className = 'hm-tool-out';
        d.innerHTML = `<summary>output</summary><pre>${esc(String(out || '').slice(0, 4000))}</pre>`;
        row.appendChild(d);
      },
      content(t) { raw = t; content.innerHTML = hermesMd(t); },
      appendContent(t) { view.content(raw ? `${raw}\n\n${t}` : t); },
      done() { actions.hidden = !raw; },
    };
    return view;
  }

  function showTranscript(items) {
    list.innerHTML = '';
    msgs = [];
    let a = null;
    const finish = () => { if (a) a.done(); a = null; };
    for (const m of items) {
      if (m.role === 'user') {
        finish();
        if (!m.content) continue;
        addUser(m.content);
        msgs.push({ role: 'user', content: m.content });
      } else if (m.role === 'assistant') {
        if (!a) a = addAssistant();
        if (m.reasoning) { a.thinking(m.reasoning); a.label('Thoughts'); }
        for (const t of hermesToolSummary(m.toolCalls)) a.tool(t.name, t.detail);
        if (m.content) { a.appendContent(m.content); msgs.push({ role: 'assistant', content: m.content }); }
      } else if (m.role === 'tool') {
        if (!a) a = addAssistant();
        a.toolOutput(m.toolName || 'tool', m.content);
      }
    }
    finish();
    setEmpty();
    scroll(true);
  }

  function renderSessions() {
    const nav = document.getElementById('hm-sessions');
    if (!nav) return;
    if (!sessions.length) {
      nav.innerHTML = `<p class="hm-side-note">${document.getElementById('hm-search').value.trim() ? 'No matching chats.' : 'No chats yet.'}</p>`;
      return;
    }
    let html = '';
    let lastGroup = '';
    for (const s of sessions) {
      const g = s.pinned ? 'Pinned' : hermesGroup(s.lastActive);
      if (g !== lastGroup) { html += `<div class="hm-group">${g}</div>`; lastGroup = g; }
      const src = hermesSourceLabel(s.source);
      const active = current && current.id === s.id ? ' active' : '';
      html += `<button type="button" class="hm-sess${active}" data-id="${esc(s.id)}" title="${esc(s.title)}"><span class="hm-sess-title">${esc(s.title)}</span>${src !== 'web' ? `<span class="hm-badge">${esc(src)}</span>` : ''}<span class="hm-sess-acts"><span class="hm-act" data-act="rename" title="Rename">${hermesIcon('pen')}</span><span class="hm-act" data-act="delete" title="Delete">${hermesIcon('trash')}</span></span></button>`;
    }
    nav.innerHTML = html;
    nav.querySelectorAll('.hm-sess').forEach((b) => b.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]');
      if (act) {
        e.stopPropagation();
        if (act.dataset.act === 'rename') renameSession(b.dataset.id);
        else if (act.dataset.act === 'delete') deleteSession(b.dataset.id);
        return;
      }
      openSession(b.dataset.id);
    }));
  }

  async function loadSessions() {
    const q = document.getElementById('hm-search')?.value.trim() || '';
    try {
      const r = await api(`/api/hermes/sessions${q ? `?q=${encodeURIComponent(q)}` : ''}`);
      sessions = r.sessions || [];
      if (!root.isConnected) return;
      renderSessions();
      applyMode();
    } catch (e) {
      const nav = document.getElementById('hm-sessions');
      if (nav) nav.innerHTML = `<p class="hm-side-note">Couldn't load chats: ${esc(e.message)}</p>`;
    }
  }

  async function openSession(id) {
    if (ac) ac.abort();
    const known = sessions.find((x) => x.id === id);
    const source = known ? known.source : (current && current.id === id ? current.source : 'api_server');
    current = { id, source };
    saveCurrent();
    closeSide();
    renderSessions();
    root.classList.remove('is-empty');
    list.innerHTML = '<p class="hm-side-note">Loading…</p>';
    applyMode();
    root.classList.remove('is-empty');
    try {
      const r = await api(`/api/hermes/sessions/${encodeURIComponent(id)}/messages`);
      if (!root.isConnected || !current || current.id !== id) return;
      showTranscript(r.messages || []);
    } catch (e) {
      if (!root.isConnected) return;
      list.innerHTML = `<p class="hm-side-note">Couldn't open this chat: ${esc(e.message)}</p>`;
    }
    applyMode();
  }

  async function renameSession(id) {
    const s = sessions.find((x) => x.id === id);
    const title = window.prompt('Rename chat', s ? s.title : '');
    if (title == null || !title.trim()) return;
    try {
      await api(`/api/hermes/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ title: title.trim() }) });
    } catch (e) {
      window.alert(`Couldn't rename: ${e.message}`);
      return;
    }
    await loadSessions();
  }

  async function deleteSession(id) {
    const s = sessions.find((x) => x.id === id);
    const src = s ? hermesSourceLabel(s.source) : 'web';
    const note = src !== 'web' ? `\n\nThis is a ${src} session. Deleting it removes it from Hermes everywhere, not just here.` : '';
    if (!window.confirm(`Delete "${s ? s.title : id}"? This can't be undone.${note}`)) return;
    try {
      await api(`/api/hermes/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (e) {
      window.alert(`Couldn't delete: ${e.message}`);
      return;
    }
    if (current && current.id === id) newChat();
    await loadSessions();
  }

  function newChat() {
    if (ac) ac.abort();
    current = null;
    saveCurrent();
    msgs = [];
    list.innerHTML = '';
    renderSessions();
    applyMode();
    closeSide();
    input.focus();
  }

  async function send(textArg) {
    const text = (textArg ?? input.value).trim();
    if (!text || ac || isReadOnly()) return;
    input.value = '';
    grow();
    msgs.push({ role: 'user', content: text });
    addUser(text);
    setEmpty();
    const out = addAssistant();
    out.pending();
    scroll(true);

    ac = new AbortController();
    setBusy(true);
    const startedId = current ? current.id : null;
    let answer = '';
    let thinking = '';
    let failed = false;
    let t0 = 0;
    let thoughtFor = 0;
    const finishThinking = () => {
      if (t0 && !thoughtFor) {
        thoughtFor = Math.max(1, Math.round((Date.now() - t0) / 1000));
        out.label(`Thought for ${thoughtFor}s`);
      }
    };

    try {
      const res = await fetch('/api/hermes/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: msgs, sessionId: startedId || undefined }),
        signal: ac.signal,
      });
      if (res.status === 401) { renderGate(); return; }
      if (!res.ok || !res.body) {
        const b = await res.json().catch(() => ({}));
        throw new Error(b.error || `Request failed (${res.status})`);
      }
      const sid = res.headers.get('X-Hermes-Session-Id');
      if (sid && !startedId) { current = { id: sid, source: 'api_server' }; saveCurrent(); }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          let j;
          try { j = JSON.parse(data); } catch (_) { continue; }
          if (j.error) throw new Error(j.error.message || String(j.error));
          const d = (j.choices && j.choices[0] && j.choices[0].delta) || {};
          if (d.reasoning_content) {
            if (!t0) t0 = Date.now();
            thinking += d.reasoning_content;
            out.thinking(thinking);
          }
          if (d.content) {
            finishThinking();
            answer += d.content;
            out.content(answer);
          }
          scroll();
        }
      }
      finishThinking();
      if (!answer) out.content('*(no reply)*');
    } catch (e) {
      finishThinking();
      if (e.name === 'AbortError') {
        answer += answer ? '\n\n*Stopped.*' : '*Stopped.*';
      } else {
        failed = true;
        answer += (answer ? '\n\n' : '') + `⚠️ ${e.message}`;
      }
      out.content(answer);
    } finally {
      ac = null;
      if (root.isConnected) {
        setBusy(false);
        out.done();
        if (answer && !failed) msgs.push({ role: 'assistant', content: answer });
        input.focus();
        scroll();
        loadSessions();
        setTimeout(() => { if (root.isConnected) loadSessions(); }, 5000);
      }
    }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (ac) ac.abort();
    else send();
  });
  input.addEventListener('input', () => { grow(); updateSend(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!ac) send();
    }
  });
  root.querySelectorAll('.hm-suggest').forEach((b) => b.addEventListener('click', () => send(b.textContent)));
  document.getElementById('hm-new').addEventListener('click', newChat);
  document.getElementById('hm-menu').addEventListener('click', () => root.classList.toggle('side-open'));
  document.getElementById('hm-continue').addEventListener('click', () => {
    current = null;
    saveCurrent();
    renderSessions();
    applyMode();
    input.focus();
  });
  document.getElementById('hm-search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadSessions, 250);
  });

  api('/api/hermes/status')
    .then((s) => setStatus(s.ok, s.ok ? 'online' : `offline: ${s.error || s.status}`))
    .catch((e) => setStatus(false, `offline: ${e.message}`));

  applyMode();
  updateSend();
  loadSessions();
  if (current) openSession(current.id);
  else input.focus();
}
