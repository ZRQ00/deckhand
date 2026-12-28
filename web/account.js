/* deckhand account page: signed-in browsers, sign out, activity log. Uses app.js helpers at call time. */

async function goAccount() {
  cleanup();
  state.view = 'account';
  setNav('account');
  setCrumbs([{ label: 'account' }]);
  $note.textContent = '';
  $app.innerHTML = '<p class="muted">Loading…</p>';
  let sessions, log;
  try { [sessions, log] = await Promise.all([api('/api/sessions'), api('/api/activity')]); } catch (e) {
    if (state.view === 'account') $app.innerHTML = `<div class="flash error">${esc(e.message)}</div>`;
    return;
  }
  if (state.view !== 'account') return;
  const day = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

  $app.innerHTML = `
    <h1>Account</h1>
    <div id="ac-flash"></div>
    <h2>Signed-in browsers</h2>
    <div class="panel scroll-x"><table class="grid compact"><tbody>${sessions.map((s) => `
      <tr>
        <td><b>${esc(s.device)}</b>${s.current ? ' <span class="chip ok">this one</span>' : ''}<div class="muted small">signed in ${day(s.createdAt)} · last used ${relTime(s.lastSeenAt)} · expires ${day(s.expiresAt)} if not used</div></td>
        <td class="actions">${s.current ? '<button class="btn small" id="ac-out">Sign out</button>' : `<button class="btn small danger" data-end="${esc(s.id)}">Sign out</button>`}</td>
      </tr>`).join('')}</tbody></table></div>
    ${sessions.length > 1 ? '<div class="toolbar"><button class="btn" id="ac-others">Sign out all other browsers</button></div>' : ''}
    <p class="muted small">Changing DECKHAND_TOKEN in .env and restarting deckhand signs everyone out.</p>

    <h2>Activity</h2>
    ${log.length ? `<div class="panel scroll-x"><table class="grid compact"><thead><tr><th>When</th><th>What</th><th>Who</th></tr></thead><tbody>${log.map((r) => `
      <tr>
        <td class="nowrap muted small" title="${esc(new Date(r.ts).toLocaleString())}">${relTime(r.ts)}</td>
        <td>${esc(r.action)}${r.target ? ` <span class="mono">${esc(r.target)}</span>` : ''}${r.ok ? '' : ' <span class="chip bad">failed</span>'}</td>
        <td class="muted small">${esc(r.who)}</td>
      </tr>`).join('')}</tbody></table></div>` : '<p class="muted">Changes made in deckhand show up here.</p>'}`;

  const out = document.getElementById('ac-out');
  if (out) out.addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST' }); } catch (e) { flash(document.getElementById('ac-flash'), e.message, true); return; }
    try { sessionStorage.clear(); } catch (_) {}
    renderGate();
  });
  $app.querySelectorAll('[data-end]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/api/sessions/${b.dataset.end}`, { method: 'DELETE' }); goAccount(); } catch (e) { flash(document.getElementById('ac-flash'), e.message, true); }
  }));
  const others = document.getElementById('ac-others');
  if (others) others.addEventListener('click', async () => {
    if (!confirm('Sign out every other browser?')) return;
    try { await api('/api/sessions/end-others', { method: 'POST' }); goAccount(); } catch (e) { flash(document.getElementById('ac-flash'), e.message, true); }
  });
}
