/* Hermes tab: Chats / Collections switch and a read-only browser for Hermes's database.
   Called by goHermes() in app.js after the chat view is drawn. Uses esc() and api() from app.js. */

function hermesDbInit() {
  const root = document.getElementById('hermes');
  const side = root && root.querySelector('.hm-side');
  if (!side) return;
  const PAGE = 50;
  const store = {
    get(k) { try { return localStorage.getItem(`deckhand.hermes.${k}`) || ''; } catch (_) { return ''; } },
    set(k, v) { try { localStorage.setItem(`deckhand.hermes.${k}`, v); } catch (_) {} },
  };

  let cols = [];
  let col = store.get('collection');
  let rows = [];
  let total = 0;
  let seq = 0; // drops replies that arrive after a newer request
  let timer = null;
  cleanups.push(() => { clearTimeout(timer); seq++; });

  const tabs = document.createElement('div');
  tabs.className = 'hd-tabs hd-keep';
  tabs.innerHTML = `
    <button type="button" data-tab="chats">Chats</button>
    <button type="button" data-tab="collections">Collections</button>`;
  side.prepend(tabs);
  const nav = document.createElement('nav');
  nav.className = 'hd-nav hd-keep';
  side.appendChild(nav);

  const main = document.createElement('div');
  main.className = 'hd-main';
  main.innerHTML = `
    <div class="hd-list">
      <header class="hd-head">
        <button class="hm-icon-btn hm-menu" type="button" data-el="menu" title="Collections">${hermesIcon('menu')}</button>
        <div class="hd-heading"><h2 data-el="name">Collections</h2><p data-el="desc"></p></div>
        <button class="hm-chip" type="button" data-el="refresh">Refresh</button>
      </header>
      <div class="hd-tools" data-el="tools" hidden>
        <input class="hm-search" data-el="q" type="search" placeholder="Search records" aria-label="Search records" autocomplete="off" />
        <label data-el="archwrap"><input type="checkbox" data-el="arch" /> <span data-el="archlabel"></span></label>
        <span class="hd-count" data-el="count" role="status"></span>
      </div>
      <div class="hd-scroll" data-el="body"></div>
    </div>
    <div class="hd-detail" data-el="detail" tabindex="-1" hidden></div>`;
  root.appendChild(main);
  const $ = (n) => main.querySelector(`[data-el="${n}"]`);
  const listPane = main.querySelector('.hd-list');
  const detail = $('detail');

  const when = (iso, full) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso || '';
    return full
      ? d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  };
  const label = (k) => String(k).replace(/_/g, ' ');
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const fieldsOf = (d) => (isObj(d) ? d : d == null || d === '' ? {} : { data: d });
  const plain = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const valueHtml = (v) => {
    if (v == null || v === '') return '<span class="hd-none">empty</span>';
    if (typeof v === 'object') {
      return Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object')
        ? esc(v.join(', ')) : `<pre>${esc(JSON.stringify(v, null, 2))}</pre>`;
    }
    return esc(v).replace(/https?:\/\/(?:(?!&quot;|&#39;|&lt;|&gt;)[^\s])+/g, (u) => {
      const tail = (u.match(/[.,;:!?)]+$/) || [''])[0];
      const link = tail && !u.endsWith('&amp;') ? u.slice(0, -tail.length) : u;
      return `<a href="${link}" target="_blank" rel="noopener noreferrer">${link}</a>${u.slice(link.length)}`;
    });
  };
  const note = (t) => `<p class="hm-side-note">${esc(t)}</p>`;

  function showTab(tab) {
    const db = tab === 'collections';
    root.classList.toggle('db-mode', db);
    tabs.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tab === tab)));
    store.set('tab', tab);
    if (db) loadCollections();
  }

  function renderNav() {
    nav.innerHTML = cols.length ? cols.map((c) => `
      <button type="button" class="hm-sess${c.name === col ? ' active' : ''}" data-name="${esc(c.name)}"${c.name === col ? ' aria-current="true"' : ''} title="${esc(c.description)}">
        <span class="hm-sess-title">${esc(label(c.name))}</span><span class="hd-n">${c.active}</span>
      </button>`).join('') : note('No collections yet.');
  }

  function showList() {
    detail.hidden = true;
    listPane.hidden = false;
  }

  async function loadCollections() {
    const mine = ++seq;
    if (!cols.length) nav.innerHTML = note('Loading…');
    try {
      const r = await api('/api/hermes/collections');
      if (mine !== seq) return;
      cols = r.collections;
    } catch (e) {
      if (mine !== seq) return;
      cols = [];
      nav.innerHTML = '';
      showList();
      $('tools').hidden = true;
      $('body').innerHTML = note(`Couldn't load collections: ${e.message}`);
      return;
    }
    if (!cols.some((c) => c.name === col)) { col = cols.length ? cols[0].name : ''; resetFilters(); }
    renderNav();
    if (col) return loadRecords();
    showList();
    $('tools').hidden = true;
    $('name').textContent = 'Collections';
    $('desc').textContent = '';
    $('body').innerHTML = note('Nothing saved yet. Ask Hermes in a chat to create a collection and save a record to it.');
  }

  function resetFilters() {
    $('q').value = '';
    $('arch').checked = false;
  }

  async function loadRecords(more) {
    const c = cols.find((x) => x.name === col);
    if (!c) return;
    const mine = ++seq;
    if (!more) {
      $('tools').hidden = false;
      $('name').textContent = label(c.name);
      $('desc').textContent = c.description;
      $('archwrap').hidden = !c.archived;
      $('archlabel').textContent = `Show archived (${c.archived})`;
      if (!c.archived) $('arch').checked = false;
    }
    const p = new URLSearchParams({ limit: PAGE, offset: more ? rows.length : 0 });
    if ($('q').value.trim()) p.set('q', $('q').value.trim());
    if ($('arch').checked) p.set('archived', '1');
    try {
      const r = await api(`/api/hermes/collections/${encodeURIComponent(col)}/records?${p}`);
      if (mine !== seq) return;
      rows = more ? rows.concat(r.records) : r.records;
      total = r.total;
      renderRows(c);
      if (!more) $('body').scrollTop = 0;
    } catch (e) {
      if (mine !== seq) return;
      $('count').textContent = '';
      $('body').innerHTML = note(`Couldn't load records: ${e.message}`);
    }
  }

  function renderRows(c) {
    $('count').textContent = `${total.toLocaleString()} ${total === 1 ? 'record' : 'records'}`;
    if (!rows.length) {
      $('body').innerHTML = note($('q').value.trim() ? 'No matching records.' : 'No records in this collection yet.');
      return;
    }
    // Required fields first; if there are none, the fields the newest records use.
    let keys = c.fields;
    if (!keys.length) keys = [...new Set(rows.slice(0, 20).flatMap((r) => Object.keys(fieldsOf(r.data))))];
    keys = keys.slice(0, 4);
    $('body').innerHTML = `
      <table class="hd-table">
        <thead><tr><th>Title</th>${keys.map((k) => `<th>${esc(label(k))}</th>`).join('')}<th>Added</th></tr></thead>
        <tbody>${rows.map((r) => {
          const d = fieldsOf(r.data);
          return `<tr data-id="${r.id}" class="${r.archivedAt ? 'is-archived' : ''}">
            <td class="hd-title"><button type="button">${esc(r.title)}</button>${r.archivedAt ? '<span class="hm-badge">archived</span>' : ''}</td>
            ${keys.map((k) => `<td data-label="${esc(label(k))}"><div class="hd-clamp">${esc(plain(d[k]))}</div></td>`).join('')}
            <td class="hd-date" title="${esc(when(r.createdAt, true))}">${esc(when(r.createdAt))}</td></tr>`;
        }).join('')}</tbody>
      </table>
      ${rows.length < total ? `<button type="button" class="hm-chip hd-more">Show ${Math.min(PAGE, total - rows.length)} more</button>` : ''}`;
  }

  /** A history entry's "before" may be the whole record or only its fields. Flatten either. */
  function flat(before) {
    if (!isObj(before)) return {};
    let { data } = before;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch (_) {} }
    if (!isObj(data)) return before;
    return { ...data, ...('title' in before ? { title: before.title } : {}), ...('source' in before ? { source: before.source } : {}) };
  }

  const dl = (obj) => `<dl class="hd-fields">${Object.entries(obj).map(([k, v]) => `<dt>${esc(label(k))}</dt><dd>${valueHtml(v)}</dd>`).join('')}</dl>`;

  async function openRecord(id) {
    const mine = ++seq;
    let r;
    try {
      r = await api(`/api/hermes/records/${id}`);
    } catch (e) {
      if (mine === seq) flash($('body'), `Couldn't open that record: ${e.message}`, true);
      return;
    }
    if (mine !== seq) return;
    const { record: rec, history } = r;
    const befores = history.map((h) => flat(h.before));
    const now = { ...fieldsOf(rec.data), title: rec.title, source: rec.source };
    // Show only values that the change replaced: compare with the next known value of the same field.
    const replaced = (i) => Object.fromEntries(Object.entries(befores[i]).filter(([k, v]) => {
      if (['id', 'collection', 'created_at', 'updated_at', 'archived_at'].includes(k)) return false;
      const later = befores.slice(i + 1).find((b) => k in b);
      return JSON.stringify((later || now)[k]) !== JSON.stringify(v);
    }));
    detail.innerHTML = `
      <button type="button" class="hm-chip hd-back">← Back to ${esc(label(rec.collection))}</button>
      <h2>${esc(rec.title)}${rec.archivedAt ? ' <span class="hm-badge">archived</span>' : ''}</h2>
      ${dl(fieldsOf(rec.data))}
      <h3>About this record</h3>
      ${dl({
        ID: rec.id, source: rec.source, added: when(rec.createdAt, true),
        ...(rec.updatedAt !== rec.createdAt ? { updated: when(rec.updatedAt, true) } : {}),
        ...(rec.archivedAt ? { archived: when(rec.archivedAt, true) } : {}),
      })}
      <h3>History</h3>
      ${history.length ? `<ol class="hd-history">${history.map((h, i) => {
        const old = replaced(i);
        return `<li><div><b>${esc(label(h.action))}</b> <span class="hd-when">${esc(when(h.at, true))}</span></div>
          ${h.reason ? `<p>${esc(h.reason)}</p>` : ''}
          ${Object.keys(old).length ? `<div class="hd-old"><span>Previous values</span>${dl(old)}</div>` : ''}</li>`;
      }).reverse().join('')}</ol>` : note('No history for this record.')}`;
    listPane.hidden = true;
    detail.hidden = false;
    detail.dataset.id = id;
    detail.scrollTop = 0;
    detail.focus();
  }

  function back() {
    showList();
    const b = main.querySelector(`tr[data-id="${detail.dataset.id}"] button`);
    if (b) b.focus();
  }

  tabs.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (b) showTab(b.dataset.tab);
  });
  nav.addEventListener('click', (e) => {
    const b = e.target.closest('[data-name]');
    if (!b) return;
    clearTimeout(timer);
    if (b.dataset.name !== col) resetFilters();
    col = b.dataset.name;
    store.set('collection', col);
    root.classList.remove('side-open');
    showList();
    renderNav();
    loadRecords();
  });
  $('menu').addEventListener('click', () => root.classList.toggle('side-open'));
  $('refresh').addEventListener('click', loadCollections);
  $('arch').addEventListener('change', () => loadRecords());
  $('q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => loadRecords(), 250); });
  $('body').addEventListener('click', (e) => {
    if (e.target.closest('.hd-more')) return loadRecords(true);
    const tr = e.target.closest('tr[data-id]');
    if (tr && !String(window.getSelection())) openRecord(tr.dataset.id);
  });
  detail.addEventListener('click', (e) => { if (e.target.closest('.hd-back')) back(); });
  detail.addEventListener('keydown', (e) => { if (e.key === 'Escape') back(); });

  showTab(store.get('tab') === 'collections' ? 'collections' : 'chats');
}
