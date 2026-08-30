/* deckhand panel. Vanilla on purpose: no build step, works from any browser on the network. */

const $app = document.getElementById('app');
const $crumbs = document.getElementById('crumbs');
const $note = document.getElementById('masthead-note');

let token = localStorage.getItem('deckhand.token') || '';
const state = { view: 'hosts', host: null, container: null, linkedAppId: null, tab: 'overview' };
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
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(opts.headers || {}),
    },
  });
  if (res.status === 401) {
    renderGate();
    throw new Error('Unauthorized');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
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
  cleanup();
  setCrumbs([]);
  $note.textContent = '';
  $app.innerHTML = `
    <div class="gate">
      <h1>Panel token</h1>
      <p>Enter the value of DECKHAND_TOKEN from the server's environment.</p>
      <form class="stack panel" id="gate-form">
        <label>Token <input type="password" id="gate-token" class="mono" autocomplete="off" /></label>
        <button class="btn primary" type="submit">Open panel</button>
      </form>
    </div>`;
  document.getElementById('gate-form').addEventListener('submit', (e) => {
    e.preventDefault();
    token = document.getElementById('gate-token').value.trim();
    localStorage.setItem('deckhand.token', token);
    goHosts();
  });
}

// ---------------------------------------------------------------- hosts view

function goHosts() {
  state.view = 'hosts';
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
        <div class="sub mono">${hostLine(h)}</div>`;
      card.addEventListener('click', () => goHost(h));
      cards.appendChild(card);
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

// ---------------------------------------------------------------- host view

function goHost(host) {
  state.view = 'host';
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
    if (group) rows += `<li><div class="group-label">compose · ${esc(group)}</div></li>`;
    for (const a of items) {
      rows += `
        <li><button class="row" data-ref="${esc(a.ref)}" data-linked="${a.linkedAppId ?? ''}">
          <span class="dot ${stateDot(a.state)}"></span>
          <span class="name">${esc(a.name)}</span>
          <span class="image">${esc(a.image)}</span>
          ${a.build && a.build.revision ? `<span class="chip rev">${esc(a.build.revision.slice(0, 7))}</span>` : ''}
          ${a.ports.length ? `<span class="chip">${esc(a.ports[0])}${a.ports.length > 1 ? ` +${a.ports.length - 1}` : ''}</span>` : ''}
          <span class="status">${esc(a.status)}</span>
        </button></li>`;
    }
  }

  $app.innerHTML = `
    <h1>${esc(h.name)}</h1>
    <p class="muted mono">${hostLine(h)}</p>
    <h2>Manifest</h2>
    ${list.length ? `<ul class="manifest panel">${rows}</ul>` : `<p class="muted">No containers found on this host.</p>`}
    <div class="toolbar">
      <button class="btn" id="refresh">Refresh</button>
      <span class="spacer"></span>
      <button class="btn danger" id="remove-host">Remove host</button>
    </div>`;

  document.getElementById('refresh').addEventListener('click', renderHost);
  document.getElementById('remove-host').addEventListener('click', removeHost);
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

  $app.innerHTML = `
    <h1 class="mono" style="font-size:18px">${esc(name)}</h1>
    <div class="tabs" id="tabs">
      ${tabButton('overview', 'Overview')}
      ${tabButton('logs', 'Logs')}
      ${tabButton('deploy', 'Deploy')}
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
    `${proto}://${location.host}/api/hosts/${state.host.id}/containers/${encodeURIComponent(state.container)}/logs?token=${encodeURIComponent(token)}`,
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

// ---------------------------------------------------------------- boot

document.getElementById('home-link').addEventListener('click', (e) => { e.preventDefault(); goHosts(); });

if (!token) renderGate();
else goHosts();
