/* deckhand files page: a personal cloud drive laid out like Google Drive, in deckhand's colors.
   Loads before app.js; uses its helpers (api, esc, setCrumbs, setNav, fmtBytes, relTime, cleanup, token) at call time. */

const fx = {
  view: 'drive',          // drive | recent | search | trash
  path: '',
  q: '',
  mode: (() => { try { return localStorage.getItem('deckhand.files.mode') || 'grid'; } catch (_) { return 'grid'; } })(),
  sorts: { drive: { k: 'name', d: 1 }, recent: { k: 'mtime', d: -1 }, search: { k: 'name', d: 1 }, trash: { k: 'mtime', d: -1 } },
  sel: new Set(),
  anchor: null,
  entries: [],
  capped: false,
  pendingSel: null,
};
const fxUploads = [];
let fxUploadSeq = 0;
let fxRunning = 0;
let fxRefreshTimer = null;
let fxLoadSeq = 0;
let fxSnipObserver = null;
const FX_PARALLEL = 2;
const FX_MOVE_TYPE = 'application/x-deckhand-files';
const fxTouch = window.matchMedia ? matchMedia('(hover: none)').matches : false;

// ---------------------------------------------------------------- small helpers

function fxJoin(a, b) { return [a, b].filter(Boolean).join('/'); }
function fxParent(p) { return p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''; }
function fxHash(p) { return '#files' + (p ? '/' + p.split('/').map(encodeURIComponent).join('/') : ''); }
function fxFromHash(h) {
  const rest = String(h || '').replace(/^#?files\/?/, '');
  try { return rest.split('/').filter(Boolean).map(decodeURIComponent).join('/'); } catch (_) { return ''; }
}
function fxSize(n) { const s = fmtBytes(n); return s === '0' ? '0 B' : s; }
function fxExt(name) { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i + 1).toLowerCase() : ''; }

const FX_KIND = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico'],
  video: ['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi'],
  audio: ['mp3', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'flac'],
  pdf: ['pdf'],
  archive: ['zip', 'gz', 'tgz', 'xz', 'bz2', '7z', 'rar', 'tar', 'zst'],
  text: ['txt', 'md', 'log', 'json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'csv', 'tsv', 'xml', 'html', 'css', 'js', 'mjs',
    'ts', 'tsx', 'jsx', 'py', 'sh', 'zsh', 'bash', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'rb', 'php', 'sql', 'lua', 'service', 'srt'],
};
function fxKind(e) {
  if (e.type === 'dir') return 'dir';
  if (e.kind) return e.kind;
  const x = fxExt(e.name);
  for (const k in FX_KIND) if (FX_KIND[k].includes(x)) return k;
  return '';
}
const FX_PREVIEW = new Set(['image', 'video', 'audio', 'text']);

function fxWhen(ms) {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString(undefined, { year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric', month: 'short', day: 'numeric' });
}

// ---------------------------------------------------------------- API with folder unlocks

const FX_UNLOCK_KEY = 'deckhand.files.unlocks';
function fxUnlocks() { try { return JSON.parse(sessionStorage.getItem(FX_UNLOCK_KEY) || '[]'); } catch (_) { return []; } }
function fxSaveUnlocks(list) { try { sessionStorage.setItem(FX_UNLOCK_KEY, JSON.stringify(list)); } catch (_) {} }
function fxUnlockHeader() { return fxUnlocks().map((u) => u.token).join(','); }
function fxAddUnlock(r) { fxSaveUnlocks([...fxUnlocks().filter((u) => u.id !== r.id), { token: r.token, id: r.id }].slice(-40)); }

/** Like app.js api(), plus unlock tokens. A locked folder (423) asks for its password, then retries. */
async function fxApi(path, opts = {}, depth = 0) {
  const h = fxUnlockHeader();
  const res = await fetch(path, {
    ...opts,
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      Authorization: `Bearer ${token}`,
      ...(h ? { 'X-Files-Unlock': h } : {}),
    },
  });
  if (res.status === 401) { renderGate(); throw new Error('Unauthorized'); }
  const body = await res.json().catch(() => ({}));
  if (res.status === 423 && body.locked && depth < 3) {
    if (await fxUnlockPrompt(body.locked, body.lockedName)) return fxApi(path, opts, depth + 1);
    throw Object.assign(new Error(''), { cancelled: true, locked: body.locked });
  }
  if (!res.ok) throw Object.assign(new Error(body.error || `Request failed (${res.status})`), { locked: body.locked });
  return body;
}

const fxPendingUnlock = new Map();
/** Ask for a folder's password. Resolves true once unlocked, false if cancelled. One prompt per folder at a time. */
function fxUnlockPrompt(lockedPath, name) {
  if (fxPendingUnlock.has(lockedPath)) return fxPendingUnlock.get(lockedPath);
  const pr = fxPassDialog({
    title: `“${name || 'This folder'}” is locked`,
    text: 'Enter the folder password to open it. It stays unlocked in this tab for 30 minutes after you last use it.',
    okLabel: 'Unlock',
    icon: 'lock',
    fields: [{ key: 'password', label: 'Password', auto: 'current-password' }],
    submit: async (v) => {
      const r = await fxApi('/api/files/unlock', { method: 'POST', body: JSON.stringify({ path: lockedPath, password: v.password }) }, 9);
      fxAddUnlock(r);
    },
  }).finally(() => fxPendingUnlock.delete(lockedPath));
  fxPendingUnlock.set(lockedPath, pr);
  return pr;
}

/** Password dialog with inline errors; stays open until submit() succeeds or the user cancels. */
function fxPassDialog({ title, text, okLabel, fields, submit, icon, danger }) {
  return new Promise((resolve) => {
    const m = document.createElement('div');
    m.className = 'dr-modal top';
    m.innerHTML = `
      <form class="dr-dialog panel" role="dialog" aria-modal="true" autocomplete="off">
        <h2>${icon ? fxI(icon, 'dr-dialog-ic') : ''}${esc(title)}</h2>
        ${text ? `<p class="muted">${esc(text)}</p>` : ''}
        ${fields.map((f) => `<label class="dr-field"><span>${esc(f.label)}</span><input type="password" name="${f.key}" class="dr-input" autocomplete="${f.auto || 'new-password'}" /></label>`).join('')}
        <div class="dr-dialog-err" role="alert"></div>
        <div class="dr-dialog-btns">
          <button type="button" class="btn" data-cancel>Cancel</button>
          <button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${esc(okLabel)}</button>
        </div>
      </form>`;
    document.body.appendChild(m);
    const form = m.querySelector('form');
    const err = m.querySelector('.dr-dialog-err');
    const ok = m.querySelector('[type="submit"]');
    const done = (v) => { window.removeEventListener('keydown', key, true); m.remove(); resolve(v); };
    const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); done(false); } };
    window.addEventListener('keydown', key, true);
    m.addEventListener('mousedown', (e) => { if (e.target === m) done(false); });
    m.querySelector('[data-cancel]').addEventListener('click', () => done(false));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = Object.fromEntries(fields.map((f) => [f.key, form.elements[f.key].value]));
      err.textContent = '';
      ok.disabled = true;
      try { await submit(v); done(true); }
      catch (x) {
        err.textContent = x.message || 'Something went wrong';
        ok.disabled = false;
        form.classList.remove('shake'); void form.offsetWidth; form.classList.add('shake');
        const first = form.querySelector('input'); first.select(); first.focus();
      }
    });
    form.querySelector('input').focus();
  });
}

// ---------------------------------------------------------------- icons

const FX_SVG = {
  plus: '<path d="M10 4v12M4 10h12"/>',
  drive: '<path d="M3 5.5h5l1.5 1.5H17v8.5H3z"/>',
  recent: '<circle cx="10" cy="10" r="7"/><path d="M10 6v4l2.5 2"/>',
  trash: '<path d="M4 6h12M8 6V4h4v2M5.5 6l.8 10h7.4l.8-10"/>',
  search: '<circle cx="9" cy="9" r="5"/><path d="M13 13l4 4"/>',
  grid: '<path d="M4 4h5v5H4zM11 4h5v5h-5zM4 11h5v5H4zM11 11h5v5h-5z"/>',
  list: '<path d="M4 5h12M4 10h12M4 15h12"/>',
  more: '<circle cx="10" cy="4.5" r="1.2"/><circle cx="10" cy="10" r="1.2"/><circle cx="10" cy="15.5" r="1.2"/>',
  download: '<path d="M10 3v9M6 8.5l4 4 4-4M4 16h12"/>',
  rename: '<path d="M4 16h3l8.5-8.5-3-3L4 13z"/>',
  move: '<path d="M3 5.5h5l1.5 1.5H17v8.5H3z"/><path d="M8 11.5h5M11 9.5l2 2-2 2"/>',
  restore: '<path d="M4.5 9a6 6 0 1 1 1.7 5"/><path d="M4 4.5V9h4.5"/>',
  close: '<path d="M5 5l10 10M15 5L5 15"/>',
  open: '<path d="M2.5 10s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5z"/><circle cx="10" cy="10" r="2.2"/>',
  chevron: '<path d="M7 5l5 5-5 5"/>',
  caret: '<path d="M6 8l4 4 4-4"/>',
  upload: '<path d="M10 13V4M6 7.5l4-4 4 4M4 16h12"/>',
  folderplus: '<path d="M3 5.5h5l1.5 1.5H17v8.5H3z"/><path d="M10 9v4.5M7.75 11.25h4.5"/>',
  folderup: '<path d="M3 5.5h5l1.5 1.5H17v8.5H3z"/><path d="M10 14V9.5M8 11.5l2-2 2 2"/>',
  locate: '<path d="M3 5.5h5l1.5 1.5H17v8.5H3z"/><circle cx="10" cy="11.25" r="1.6"/>',
  forever: '<path d="M4 6h12M8 6V4h4v2M5.5 6l.8 10h7.4l.8-10M8.5 9.5l3 3M11.5 9.5l-3 3"/>',
  left: '<path d="M12.5 4.5L7 10l5.5 5.5"/>',
  external: '<path d="M11 3.5h5.5V9M16.5 3.5L9 11"/><path d="M14 11.5v4.5H4V6h4.5"/>',
  right: '<path d="M7.5 4.5L13 10l-5.5 5.5"/>',
  lock: '<rect x="4.5" y="9" width="11" height="8" rx="1.5"/><path d="M7 9V6.5a3 3 0 0 1 6 0V9"/>',
  unlock: '<rect x="4.5" y="9" width="11" height="8" rx="1.5"/><path d="M7 9V6.5a3 3 0 0 1 5.8-1.1"/>',
  key: '<circle cx="6.5" cy="13" r="3"/><path d="M8.7 10.8L15.5 4M13 6.5l2 2M11.5 8l1.5 1.5"/>',
};
function fxI(name, cls = '') { return `<svg class="dr-i ${cls}" viewBox="0 0 20 20" aria-hidden="true">${FX_SVG[name] || ''}</svg>`; }

const FX_FILE_ICON = {
  dir: '<path d="M1.75 3.25h4.1l1.5 1.5h6.9v8H1.75z"/>',
  dirlock: '<path d="M1.75 3.25h4.1l1.5 1.5h6.9v8H1.75z"/><rect x="6" y="8.25" width="4" height="3" rx=".5"/><path d="M6.8 8.25V7.4a1.2 1.2 0 0 1 2.4 0v.85"/>',
  filelock: '<path d="M3.25 1.75h6l3.5 3.5v9h-9.5z"/><rect x="5.75" y="9" width="4.5" height="3.25" rx=".5"/><path d="M6.7 9v-.9a1.3 1.3 0 0 1 2.6 0V9"/>',
  image: '<rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1"/><path d="M2.5 11.5l3.5-3.5 2.5 2.5 2-2 3 3"/><circle cx="10.5" cy="5.75" r="1"/>',
  video: '<rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1"/><path d="M6.5 5.5v5l4-2.5z"/>',
  audio: '<path d="M6 11.5V3.5l7-1.25v8"/><circle cx="4.5" cy="11.5" r="1.5"/><circle cx="11.5" cy="10.25" r="1.5"/>',
  pdf: '<path d="M3.25 1.75h6l3.5 3.5v9h-9.5z"/><path d="M5.5 9.5h5M5.5 11.75h3.5M5.5 7.25h2"/>',
  text: '<path d="M3.25 1.75h6l3.5 3.5v9h-9.5z"/><path d="M9.25 1.75v3.5h3.5M5.5 8h5M5.5 10.25h5M5.5 12.5h3"/>',
  archive: '<path d="M3.25 1.75h9.5v12.5h-9.5z"/><path d="M8 2v1.5M8 4.5V6M8 7v1.5"/><rect x="6.75" y="9" width="2.5" height="2.5"/>',
};
function fxIcon(e, big) {
  const k = e.locked ? (e.type === 'dir' ? 'dirlock' : 'filelock') : fxKind(e);
  const d = FX_FILE_ICON[k] || '<path d="M3.25 1.75h6l3.5 3.5v9h-9.5z"/><path d="M9.25 1.75v3.5h3.5"/>';
  return `<svg class="fx-ic k-${k || 'file'}${big ? ' big' : ''}" viewBox="0 0 16 16" aria-hidden="true">${d}</svg>`;
}

// ---------------------------------------------------------------- entry + shell

function goFiles(p) {
  cleanup();
  state.view = 'files';
  setNav('files');
  $note.textContent = '';
  $app.classList.add('fx-wide');
  cleanups.push(() => { $app.classList.remove('fx-wide'); fxCloseMenu(); fxCloseModal(); fxSnipObserver?.disconnect(); });
  fxBuildShell();
  fxWireDocument();
  fxNav('drive', typeof p === 'string' ? p : fx.path);
}

function fxBuildShell() {
  $app.innerHTML = `
    <div class="dr" id="dr">
      <aside class="dr-side">
        <button class="dr-new" id="dr-new" type="button">${fxI('plus')}<span>New</span></button>
        <nav class="dr-nav">
          <button data-nav="drive" type="button">${fxI('drive')}<span>My files</span></button>
          <button data-nav="recent" type="button">${fxI('recent')}<span>Recent</span></button>
          <button data-nav="trash" type="button">${fxI('trash')}<span>Trash</span></button>
        </nav>
        <div class="dr-storage" id="dr-storage" hidden>
          <div class="bar"><i id="dr-disk-bar"></i></div>
          <div class="small muted" id="dr-disk-text"></div>
        </div>
      </aside>
      <section class="dr-main">
        <label class="dr-search">${fxI('search')}<input id="dr-q" type="search" placeholder="Search in files" autocomplete="off" /><kbd>/</kbd></label>
        <div class="dr-head">
          <div class="dr-crumbs" id="dr-crumbs"></div>
          <div id="dr-lockslot"></div>
          <div class="dr-toggle" role="group" aria-label="Layout">
            <button type="button" data-mode="list" title="List layout">${fxI('list')}</button>
            <button type="button" data-mode="grid" title="Grid layout">${fxI('grid')}</button>
          </div>
        </div>
        <div class="dr-selbar" id="dr-selbar" hidden></div>
        <div class="dr-body" id="dr-body" tabindex="-1"></div>
      </section>
      <button class="dr-fab" id="dr-fab" type="button" aria-label="New">${fxI('plus')}</button>
      <input type="file" id="fx-file" multiple hidden />
      <input type="file" id="fx-dir" webkitdirectory hidden />
    </div>`;

  const fileIn = document.getElementById('fx-file');
  const dirIn = document.getElementById('fx-dir');
  fileIn.addEventListener('change', () => { fxEnqueue([...fileIn.files].map((f) => ({ file: f, dir: fx.path }))); fileIn.value = ''; });
  dirIn.addEventListener('change', () => {
    fxEnqueue([...dirIn.files].map((f) => ({ file: f, dir: fxJoin(fx.path, fxParent(f.webkitRelativePath || f.name)) })));
    dirIn.value = '';
  });
  const newMenu = (anchor) => fxMenuAt(anchor, fxNewItems());
  document.getElementById('dr-new').addEventListener('click', (e) => newMenu(e.currentTarget));
  document.getElementById('dr-fab').addEventListener('click', (e) => newMenu(e.currentTarget));
  document.querySelectorAll('[data-nav]').forEach((b) => b.addEventListener('click', () => fxNav(b.dataset.nav, b.dataset.nav === 'drive' ? '' : undefined)));
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
    fx.mode = b.dataset.mode;
    try { localStorage.setItem('deckhand.files.mode', fx.mode); } catch (_) {}
    fxRenderBody();
  }));

  const q = document.getElementById('dr-q');
  let t = null;
  q.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      const v = q.value.trim();
      if (v) { fx.q = v; fxNav('search'); } else if (fx.view === 'search') fxNav('drive');
    }, 250);
  });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { q.value = ''; q.blur(); if (fx.view === 'search') fxNav('drive'); }
  });
  cleanups.push(() => clearTimeout(t));

  fxWireBody(document.getElementById('dr-body'));
  fxWireDrops(document.getElementById('dr-crumbs'));
}

function fxNewItems() {
  const go = (fn) => () => { if (fx.view !== 'drive') fxNav('drive'); fn(); };
  return [
    { icon: 'folderplus', label: 'New folder', act: go(fxMkdir) },
    { sep: true },
    { icon: 'upload', label: 'File upload', act: go(() => document.getElementById('fx-file').click()) },
    { icon: 'folderup', label: 'Folder upload', act: go(() => document.getElementById('fx-dir').click()) },
  ];
}

function fxNav(view, p) {
  fx.view = view;
  if (view === 'drive' && typeof p === 'string') fx.path = p;
  fx.sel.clear();
  fx.anchor = null;
  fx.entries = [];
  fxApplySel();
  if (view !== 'search') {
    fx.q = '';
    const q = document.getElementById('dr-q');
    if (q && document.activeElement !== q) q.value = '';
  }
  const h = view === 'drive' ? fxHash(fx.path) : '#files';
  if (location.hash !== h) history.replaceState(null, '', h);
  fxCloseMenu();
  fxLoad();
}

function fxDisk(d) {
  const box = document.getElementById('dr-storage');
  if (!box || !d) return;
  box.hidden = false;
  const used = d.totalBytes - d.freeBytes;
  const pctUsed = d.totalBytes ? (used / d.totalBytes) * 100 : 0;
  const bar = document.getElementById('dr-disk-bar');
  bar.style.width = `${pctUsed.toFixed(1)}%`;
  bar.className = pctUsed >= 90 ? 'bad' : pctUsed >= 75 ? 'warn' : '';
  document.getElementById('dr-disk-text').textContent = `${fxSize(d.freeBytes)} free of ${fxSize(d.totalBytes)}`;
}

function fxChrome() {
  document.querySelectorAll('[data-nav]').forEach((b) => b.classList.toggle('active', b.dataset.nav === fx.view));
  document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === fx.mode));
  const slot = document.getElementById('dr-lockslot');
  if (slot) {
    const locks = fx.view === 'drive' ? fx.locks || [] : [];
    slot.innerHTML = locks.length ? `<button type="button" class="dr-lockchip" title="Lock “${esc(locks[0].path.split('/').pop())}” again">${fxI('unlock')}<span>Unlocked</span><b>Lock now</b></button>` : '';
    slot.querySelector('button')?.addEventListener('click', () => fxRelock(locks.map((l) => l.id), fxParent(locks[0].path)));
  }

  // Masthead crumbs, like the rest of deckhand
  const mast = [{ label: 'files', href: '', go: () => fxNav('drive', '') }];
  if (fx.view === 'drive') fx.path.split('/').filter(Boolean).forEach((s, i, a) => mast.push(i === a.length - 1 ? { label: s } : { label: s, href: '', go: () => fxNav('drive', a.slice(0, i + 1).join('/')) }));
  else mast.push({ label: fx.view === 'search' ? 'search' : fx.view });
  if (mast.length === 1) mast[0] = { label: 'files' };
  setCrumbs(mast);

  // Drive-style big breadcrumb
  const el = document.getElementById('dr-crumbs');
  if (!el) return;
  if (fx.view === 'drive') {
    const segs = fx.path ? fx.path.split('/') : [];
    const parts = [{ label: 'My files', path: '' }, ...segs.map((s, i) => ({ label: s, path: segs.slice(0, i + 1).join('/') }))];
    el.innerHTML = parts.map((p, i) => i === parts.length - 1
      ? `<button class="dr-crumb last" data-crumb-menu type="button">${esc(p.label)}${fxI('caret')}</button>`
      : `<button class="dr-crumb" data-crumb="${esc(p.path)}" data-drop="${esc(p.path)}" type="button">${esc(p.label)}</button>${fxI('chevron', 'sep')}`).join('');
    el.querySelectorAll('[data-crumb]').forEach((b) => b.addEventListener('click', () => fxNav('drive', b.dataset.crumb)));
    el.querySelector('[data-crumb-menu]').addEventListener('click', (e) => fxMenuAt(e.currentTarget, fxNewItems()));
  } else {
    const title = fx.view === 'recent' ? 'Recent' : fx.view === 'trash' ? 'Trash' : `Results for “${fx.q}”`;
    el.innerHTML = `<span class="dr-crumb last static">${esc(title)}</span>`;
  }
}

// ---------------------------------------------------------------- loading

async function fxLoad(quiet) {
  const my = ++fxLoadSeq;
  fxChrome();
  const body = document.getElementById('dr-body');
  if (!body) return;
  if (!quiet) body.innerHTML = '<p class="muted dr-loading">Loading…</p>';
  try {
    if (fx.view === 'drive') {
      const r = await fxApi(`/api/files/list?path=${encodeURIComponent(fx.path)}`);
      if (my !== fxLoadSeq) return;
      fx.entries = r.entries.map((e) => ({ ...e, path: fxJoin(r.path, e.name), dir: r.path }));
      fx.root = r.root;
      fx.locks = r.locks || [];
      fxDisk(r.disk);
    } else if (fx.view === 'recent' || fx.view === 'search') {
      const r = await fxApi(fx.view === 'recent' ? '/api/files/recent' : `/api/files/search?q=${encodeURIComponent(fx.q)}`);
      if (my !== fxLoadSeq) return;
      fx.entries = r.results.map((e) => ({ ...e, path: fxJoin(e.dir, e.name) }));
      fx.capped = r.capped;
      fx.locks = [];
    } else {
      const r = await fxApi('/api/files/trash');
      if (my !== fxLoadSeq) return;
      fx.entries = r.items.map((i) => ({ ...i, path: i.id, dir: fxParent(i.from), mtime: i.deleted }));
      fx.locks = [];
      fxDisk(r.disk);
    }
  } catch (e) {
    if (my !== fxLoadSeq || state.view !== 'files') return;
    if (e.cancelled && fx.view === 'drive' && e.locked) return fxNav('drive', fxParent(e.locked));
    body.innerHTML = `<div class="flash error">${esc(e.message)}</div>${fx.view === 'drive' && fx.path ? '<button class="btn" id="fx-home">Back to My files</button>' : ''}`;
    document.getElementById('fx-home')?.addEventListener('click', () => fxNav('drive', ''));
    return;
  }
  if (state.view !== 'files') return;
  for (const k of [...fx.sel]) if (!fx.entries.some((e) => e.path === k)) fx.sel.delete(k);
  if (fx.pendingSel && fx.entries.some((e) => e.path === fx.pendingSel)) { fx.sel = new Set([fx.pendingSel]); fx.anchor = fx.pendingSel; }
  const focus = fx.pendingSel;
  fx.pendingSel = null;
  fxRenderBody();
  if (focus) document.querySelector(`.dr-item[data-key="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: 'center' });
}

// ---------------------------------------------------------------- rendering

function fxSorted() {
  const { k, d } = fx.sorts[fx.view];
  const val = (e) => (k === 'name' ? e.name : k === 'size' ? e.size : e.mtime);
  return [...fx.entries].sort((a, b) => {
    if (a.type !== b.type && fx.view !== 'recent') return a.type === 'dir' ? -1 : 1;
    const x = val(a), y = val(b);
    const c = k === 'name' ? x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' }) : x - y;
    return c * d || a.name.localeCompare(b.name);
  });
}

const FX_SORT_LABEL = { name: 'Name', mtime: 'Last modified', size: 'File size' };
function fxSortLabel(k) { return k === 'mtime' && fx.view === 'trash' ? 'Date deleted' : FX_SORT_LABEL[k]; }

function fxSortButton() {
  const s = fx.sorts[fx.view];
  return `<button class="dr-sortbtn" id="dr-sort" type="button">${fxSortLabel(s.k)}<span class="dr-arrow" data-flip title="Reverse">${s.d > 0 ? '↑' : '↓'}</span></button>`;
}

function fxEmpty() {
  if (fx.view === 'trash') return `<div class="dr-empty">${fxIcon({ type: 'file', name: 'x', kind: '' }, true)}<h3>Trash is empty</h3><p>Items you delete land here, so you can bring them back.</p></div>`;
  if (fx.view === 'search') return `<div class="dr-empty">${fxI('search', 'huge')}<h3>No matches</h3><p>Nothing in your files is named like “${esc(fx.q)}”.</p></div>`;
  if (fx.view === 'recent') return '<div class="dr-empty"><h3>No files yet</h3><p>Files you add or change show up here.</p></div>';
  return `<div class="dr-empty drop">${fxI('upload', 'huge')}<h3>Drop files here</h3><p>or use the <b>New</b> button</p></div>`;
}

function fxRenderBody() {
  const body = document.getElementById('dr-body');
  if (!body) return;
  fxChrome();
  fxSnipObserver?.disconnect();
  const list = fxSorted();
  const banner = fx.view === 'trash' && list.length
    ? `<div class="dr-banner"><span>Items here stay until you empty the trash.</span><button class="btn small danger" id="dr-empty-trash" type="button">Empty trash</button></div>`
    : fx.view === 'search' && fx.capped ? '<div class="dr-banner"><span>Showing the first matches. Type more of the name to narrow it down.</span></div>' : '';

  let html;
  if (!list.length) html = fxEmpty();
  else if (fx.mode === 'grid') {
    const folders = list.filter((e) => e.type === 'dir');
    const files = list.filter((e) => e.type !== 'dir');
    const head = (label, withSort) => `<div class="dr-sec"><h3>${label}</h3>${withSort ? fxSortButton() : ''}</div>`;
    html = (folders.length ? head('Folders', true) + `<div class="dr-folders">${folders.map(fxFolderTile).join('')}</div>` : '')
      + (files.length ? head(fx.view === 'recent' ? 'Recent files' : 'Files', !folders.length) + `<div class="dr-files">${files.map(fxFileCard).join('')}</div>` : '');
  } else html = fxTable(list);
  body.innerHTML = banner + html;

  body.querySelectorAll('.dr-thumb img').forEach((img) => img.addEventListener('error', () => {
    const card = img.closest('.dr-item');
    const e = fx.entries.find((x) => x.path === card?.dataset.key);
    img.parentElement.classList.add('noimg');
    img.replaceWith(Object.assign(document.createElement('div'), { className: 'dr-bigicon', innerHTML: e ? fxIcon(e, true) : '' }));
  }));
  const snips = body.querySelectorAll('pre[data-snip]');
  if (snips.length && 'IntersectionObserver' in window) {
    fxSnipObserver = new IntersectionObserver((items) => {
      for (const it of items) {
        if (!it.isIntersecting) continue;
        fxSnipObserver.unobserve(it.target);
        fetch(it.target.dataset.snip).then((r) => (r.ok ? r.text() : '')).then((t) => { it.target.textContent = t; }).catch(() => {});
      }
    }, { rootMargin: '200px' });
    snips.forEach((s) => fxSnipObserver.observe(s));
  }

  document.getElementById('dr-empty-trash')?.addEventListener('click', fxEmptyTrash);
  const sortBtn = document.getElementById('dr-sort');
  if (sortBtn) sortBtn.addEventListener('click', (e) => {
    const s = fx.sorts[fx.view];
    if (e.target.closest('[data-flip]')) { s.d = -s.d; return fxRenderBody(); }
    fxMenuAt(sortBtn, Object.keys(FX_SORT_LABEL).map((k) => ({
      label: fxSortLabel(k), check: s.k === k,
      act: () => { if (s.k !== k) { s.k = k; s.d = k === 'name' ? 1 : -1; } fxRenderBody(); },
    })));
  });
  body.querySelectorAll('th[data-sort]').forEach((th) => th.addEventListener('click', () => {
    const s = fx.sorts[fx.view];
    if (s.k === th.dataset.sort) s.d = -s.d; else { s.k = th.dataset.sort; s.d = s.k === 'name' ? 1 : -1; }
    fxRenderBody();
  }));
  fxApplySel();
}

function fxDragAttrs(e) {
  const drag = fx.view !== 'trash' && !fxTouch ? 'draggable="true"' : '';
  const drop = e.type === 'dir' && fx.view !== 'trash' ? `data-drop="${esc(e.path)}"` : '';
  return `${drag} ${drop}`;
}

function fxMoreBtn() {
  return `<button class="dr-more" data-more type="button" aria-label="More actions">${fxI('more')}</button>`;
}

function fxFolderTile(e) {
  return `<div class="dr-item dr-folder${e.locked ? ' locked' : ''}" data-key="${esc(e.path)}" ${fxDragAttrs(e)} title="${esc(e.name)}${e.locked ? (e.open ? ' (unlocked)' : ' (locked)') : ''}">
    ${fxIcon(e)}<span class="dr-name">${esc(e.name)}</span>${fxMoreBtn()}</div>`;
}

function fxFileCard(e) {
  const k = fxKind(e);
  let inner;
  if (e.thumb && k === 'text') inner = `<pre class="dr-snip" data-snip="${esc(e.thumb)}"></pre>`;
  else if (e.thumb) inner = `<img loading="lazy" decoding="async" src="${esc(e.thumb)}" alt="" draggable="false" />${k === 'video' ? `<span class="dr-play">▶</span>` : ''}`;
  else inner = `<div class="dr-bigicon">${fxIcon(e, true)}</div>`;
  const where = fx.view === 'recent' || fx.view === 'search' ? `<div class="dr-card-sub">${esc(e.dir || 'My files')}</div>` : '';
  return `<div class="dr-item dr-card" data-key="${esc(e.path)}" ${fxDragAttrs(e)}>
    <div class="dr-card-top">${fxIcon(e)}<span class="dr-name" title="${esc(e.name)}">${esc(e.name)}</span>${fxMoreBtn()}</div>
    <div class="dr-thumb k-${k || 'file'}${e.thumb ? '' : ' noimg'}">${inner}</div>${where}</div>`;
}

function fxTable(list) {
  const s = fx.sorts[fx.view];
  const arrow = (k) => (s.k === k ? `<span class="dr-arrow">${s.d > 0 ? '↑' : '↓'}</span>` : '');
  const showLoc = fx.view !== 'drive';
  const locLabel = fx.view === 'trash' ? 'Original location' : 'Location';
  const rows = list.map((e) => `
    <tr class="dr-item dr-row" data-key="${esc(e.path)}" ${fxDragAttrs(e)}>
      <td><span class="dr-namecell">${fxIcon(e)}<span class="dr-name" title="${esc(e.name)}">${esc(e.name)}</span></span></td>
      ${showLoc ? `<td class="dr-loc">${fx.view === 'trash' ? `<span class="muted">${e.locked ? '—' : esc(e.dir || 'My files')}</span>` : `<button class="dr-loclink" data-loc="${esc(e.dir || '')}" type="button">${fxI('drive')}${esc(e.dir || 'My files')}</button>`}</td>` : ''}
      <td class="muted dr-mod" title="${esc(new Date(e.mtime).toLocaleString())}">${esc(fxWhen(e.mtime))}</td>
      <td class="muted num">${e.type === 'dir' || e.locked ? '—' : fxSize(e.size)}</td>
      <td class="dr-more-cell">${fxMoreBtn()}</td>
    </tr>`).join('');
  return `<table class="dr-table"><thead><tr>
      <th data-sort="name">Name ${arrow('name')}</th>
      ${showLoc ? `<th class="dr-loc">${locLabel}</th>` : ''}
      <th data-sort="mtime" class="dr-mod">${fx.view === 'trash' ? 'Date deleted' : 'Last modified'} ${arrow('mtime')}</th>
      <th data-sort="size" class="num">File size ${arrow('size')}</th><th></th>
    </tr></thead><tbody>${rows}</tbody></table>`;
}

// ---------------------------------------------------------------- selection

function fxSelected() { return fx.entries.filter((e) => fx.sel.has(e.path)); }

function fxApplySel() {
  document.querySelectorAll('#dr-body .dr-item').forEach((el) => el.classList.toggle('sel', fx.sel.has(el.dataset.key)));
  const bar = document.getElementById('dr-selbar');
  if (!bar) return;
  const n = fx.sel.size;
  bar.hidden = false;
  bar.classList.toggle('idle', n === 0);
  if (!n) {
    const dirs = fx.entries.filter((e) => e.type === 'dir').length;
    const files = fx.entries.length - dirs;
    const bytes = fx.entries.reduce((t, e) => t + (e.size || 0), 0);
    const parts = [];
    if (dirs) parts.push(`${dirs} folder${dirs === 1 ? '' : 's'}`);
    if (files) parts.push(`${files} file${files === 1 ? '' : 's'}`);
    if (files) parts.push(fxSize(bytes));
    bar.innerHTML = parts.length ? `<span class="dr-summary">${parts.join(' · ')}</span>` : '';
    return;
  }
  const items = fxSelected();
  const one = items.length === 1 ? items[0] : null;
  const btn = (icon, title, act, cls = '') => `<button type="button" class="dr-ibtn ${cls}" data-sb="${act}" title="${title}" aria-label="${title}">${fxI(icon)}</button>`;
  bar.innerHTML = fx.view === 'trash'
    ? `${btn('close', 'Clear selection', 'clear')}<span class="dr-selcount">${n} selected</span><span class="dr-selsep"></span>
       ${btn('restore', 'Restore', 'restore')}${btn('forever', 'Delete forever', 'purge', 'danger')}`
    : `${btn('close', 'Clear selection', 'clear')}<span class="dr-selcount">${n} selected</span><span class="dr-selsep"></span>
       ${items.some((e) => e.type === 'file') ? btn('download', 'Download', 'download') : ''}
       ${one ? btn('rename', 'Rename', 'rename') : ''}
       ${btn('move', 'Move', 'move')}
       ${one && fx.view !== 'drive' ? btn('locate', 'Show file location', 'locate') : ''}
       ${btn('trash', 'Move to trash', 'trash')}
       <span class="dr-selsep"></span>${btn('more', 'More actions', 'more')}`;
  bar.querySelectorAll('[data-sb]').forEach((b) => b.addEventListener('click', (e) => {
    const act = b.dataset.sb;
    if (act === 'clear') { fx.sel.clear(); fxApplySel(); }
    else if (act === 'more') fxMenuAt(e.currentTarget, fxItemMenu());
    else fxDo(act, fxSelected());
  }));
}

function fxSelectClick(key, e) {
  const order = fxSorted().map((x) => x.path);
  if (e.shiftKey && fx.anchor && order.includes(fx.anchor)) {
    const [a, b] = [order.indexOf(fx.anchor), order.indexOf(key)].sort((x, y) => x - y);
    if (!(e.ctrlKey || e.metaKey)) fx.sel.clear();
    order.slice(a, b + 1).forEach((k) => fx.sel.add(k));
  } else if (e.ctrlKey || e.metaKey) {
    if (fx.sel.has(key)) fx.sel.delete(key); else fx.sel.add(key);
    fx.anchor = key;
  } else {
    fx.sel = new Set([key]);
    fx.anchor = key;
  }
  fxApplySel();
}

function fxWireBody(body) {
  body.addEventListener('click', (e) => {
    const loc = e.target.closest('[data-loc]');
    if (loc) { e.stopPropagation(); return fxNav('drive', loc.dataset.loc); }
    const item = e.target.closest('.dr-item');
    const more = e.target.closest('[data-more]');
    if (more && item) {
      if (!fx.sel.has(item.dataset.key)) { fx.sel = new Set([item.dataset.key]); fx.anchor = item.dataset.key; fxApplySel(); }
      return fxMenuAt(more, fxItemMenu());
    }
    if (item) {
      if (fxTouch && fx.view !== 'trash' && !fx.sel.size) return fxOpenEntry(fx.entries.find((x) => x.path === item.dataset.key));
      if (fxTouch) { if (fx.sel.has(item.dataset.key)) fx.sel.delete(item.dataset.key); else fx.sel.add(item.dataset.key); return fxApplySel(); }
      return fxSelectClick(item.dataset.key, e);
    }
    if (!e.target.closest('button, a, input, th, .dr-banner') && fx.sel.size) { fx.sel.clear(); fxApplySel(); }
  });
  body.addEventListener('dblclick', (e) => {
    const item = e.target.closest('.dr-item');
    if (!item || e.target.closest('[data-more]')) return;
    const entry = fx.entries.find((x) => x.path === item.dataset.key);
    if (fx.view === 'trash') { fx.sel = new Set([entry.path]); fxApplySel(); return fxMenuAt({ x: e.clientX, y: e.clientY }, fxItemMenu()); }
    fxOpenEntry(entry);
  });
  body.addEventListener('contextmenu', (e) => {
    const item = e.target.closest('.dr-item');
    e.preventDefault();
    if (item) {
      if (!fx.sel.has(item.dataset.key)) { fx.sel = new Set([item.dataset.key]); fx.anchor = item.dataset.key; fxApplySel(); }
      fxMenuAt({ x: e.clientX, y: e.clientY }, fxItemMenu());
    } else if (fx.view === 'drive') {
      fx.sel.clear(); fxApplySel();
      fxMenuAt({ x: e.clientX, y: e.clientY }, fxNewItems());
    }
  });
  body.addEventListener('dragstart', (e) => {
    const item = e.target.closest('.dr-item[draggable]');
    if (!item) return;
    if (!fx.sel.has(item.dataset.key)) { fx.sel = new Set([item.dataset.key]); fx.anchor = item.dataset.key; fxApplySel(); }
    e.dataTransfer.setData(FX_MOVE_TYPE, JSON.stringify([...fx.sel]));
    e.dataTransfer.effectAllowed = 'move';
  });
  fxWireDrops(body);
}

/** Folders (tiles, rows, breadcrumb parts) accept moved items and files dragged in from the desktop. */
function fxWireDrops(root) {
  const target = (e) => e.target.closest('[data-drop]');
  const types = (e) => [...(e.dataTransfer?.types || [])];
  root.addEventListener('dragover', (e) => {
    const t = target(e);
    if (!t) return;
    const ty = types(e);
    if (ty.includes(FX_MOVE_TYPE) || ty.includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = ty.includes('Files') ? 'copy' : 'move';
      root.querySelectorAll('.drop-on').forEach((x) => x !== t && x.classList.remove('drop-on'));
      t.classList.add('drop-on');
    }
  });
  root.addEventListener('dragleave', (e) => { const t = target(e); if (t && !t.contains(e.relatedTarget)) t.classList.remove('drop-on'); });
  root.addEventListener('drop', (e) => {
    const t = target(e);
    if (!t) return;
    t.classList.remove('drop-on');
    const dest = t.dataset.drop;
    if (types(e).includes(FX_MOVE_TYPE)) {
      e.preventDefault();
      e.stopPropagation();
      let paths = [];
      try { paths = JSON.parse(e.dataTransfer.getData(FX_MOVE_TYPE)); } catch (_) { return; }
      paths = paths.filter((p) => p !== dest);
      if (paths.length) fxMove(paths, dest);
    } else if (types(e).includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
      $app.classList.remove('fx-dragging');
      fxDropUpload(e.dataTransfer, dest);
    }
  });
}

// ---------------------------------------------------------------- menus

let fxMenuEl = null;
function fxCloseMenu() {
  if (!fxMenuEl) return;
  fxMenuEl.remove();
  fxMenuEl = null;
  document.removeEventListener('mousedown', fxMenuOutside, true);
  window.removeEventListener('resize', fxCloseMenu);
  window.removeEventListener('scroll', fxCloseMenu, true);
}
function fxMenuOutside(e) { if (fxMenuEl && !fxMenuEl.contains(e.target)) fxCloseMenu(); }

/** at: an element (menu opens under it) or {x, y}. */
function fxMenuAt(at, items) {
  fxCloseMenu();
  const m = document.createElement('div');
  m.className = 'dr-menu';
  m.setAttribute('role', 'menu');
  m.innerHTML = items.map((it, i) => it.sep ? '<div class="dr-menu-sep"></div>' : `
    <button type="button" role="menuitem" data-i="${i}" class="${it.danger ? 'danger' : ''}">
      <span class="dr-menu-ic">${it.check !== undefined ? (it.check ? '✓' : '') : it.icon ? fxI(it.icon) : ''}</span>
      <span>${esc(it.label)}</span>${it.kbd ? `<kbd>${esc(it.kbd)}</kbd>` : ''}
    </button>`).join('');
  document.body.appendChild(m);
  const r = at instanceof Element ? at.getBoundingClientRect() : { left: at.x, right: at.x, top: at.y, bottom: at.y };
  const w = m.offsetWidth, h = m.offsetHeight;
  let x = r.left, y = r.bottom + 4;
  if (x + w > innerWidth - 8) x = Math.max(8, (at instanceof Element ? r.right : r.left) - w);
  if (y + h > innerHeight - 8) y = Math.max(8, r.top - h - 4);
  m.style.left = `${x}px`;
  m.style.top = `${y}px`;
  m.addEventListener('click', (e) => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    const it = items[Number(b.dataset.i)];
    fxCloseMenu();
    it.act();
  });
  m.addEventListener('keydown', (e) => {
    const btns = [...m.querySelectorAll('button')];
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1) % btns.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
  });
  fxMenuEl = m;
  setTimeout(() => {
    document.addEventListener('mousedown', fxMenuOutside, true);
    window.addEventListener('resize', fxCloseMenu);
    window.addEventListener('scroll', fxCloseMenu, true);
  });
  if (!(at && 'x' in at)) m.querySelector('button')?.focus({ preventScroll: true });
}

function fxItemMenu() {
  const items = fxSelected();
  if (!items.length) return [];
  if (fx.view === 'trash') {
    return [
      { icon: 'restore', label: 'Restore', act: () => fxDo('restore', items) },
      { sep: true },
      { icon: 'forever', label: 'Delete forever', danger: true, act: () => fxDo('purge', items) },
    ];
  }
  const one = items.length === 1 ? items[0] : null;
  const files = items.filter((e) => e.type === 'file');
  const m = [];
  if (one) m.push({ icon: 'open', label: one.type === 'dir' ? 'Open' : 'Preview', kbd: 'Enter', act: () => fxOpenEntry(one) });
  if (one && one.type === 'file' && fxKind(one) === 'pdf') m.push({ icon: 'external', label: 'Open in new tab', act: () => fxOpenTab(one.path) });
  if (files.length) m.push({ icon: 'download', label: files.length > 1 ? `Download ${files.length} files` : 'Download', act: () => fxDo('download', items) });
  if (one) m.push({ icon: 'rename', label: 'Rename', kbd: 'F2', act: () => fxDo('rename', items) });
  m.push({ icon: 'move', label: 'Move to…', act: () => fxDo('move', items) });
  if (one && one.type === 'dir') {
    m.push({ sep: true });
    if (!one.locked) m.push({ icon: 'lock', label: 'Lock with password…', act: () => fxLockFolder(one) });
    else {
      if (one.open && one.lockId) m.push({ icon: 'lock', label: 'Lock now', act: () => fxRelock([one.lockId]) });
      else m.push({ icon: 'unlock', label: 'Unlock…', act: () => fxNav('drive', one.path) });
      m.push({ icon: 'key', label: 'Change password…', act: () => fxChangePassword(one) });
      m.push({ icon: 'unlock', label: 'Remove lock…', act: () => fxRemoveLock(one) });
    }
  }
  if (one && fx.view !== 'drive') m.push({ icon: 'locate', label: 'Show file location', act: () => fxDo('locate', items) });
  m.push({ sep: true }, { icon: 'trash', label: 'Move to trash', kbd: 'Del', act: () => fxDo('trash', items) });
  return m;
}

function fxDo(act, items) {
  if (!items.length) return;
  if (act === 'download') fxDownloadMany(items.filter((e) => e.type === 'file'));
  else if (act === 'rename') fxRename(items[0]);
  else if (act === 'move') fxMoveDialog(items);
  else if (act === 'trash') fxTrash(items);
  else if (act === 'locate') { fx.pendingSel = items[0].path; fxNav('drive', items[0].dir || ''); }
  else if (act === 'restore') fxRestore(items);
  else if (act === 'purge') fxPurge(items);
}

// ---------------------------------------------------------------- dialogs + toasts

let fxModalEl = null;
function fxCloseModal() { if (fxModalEl) { fxModalEl.remove(); fxModalEl = null; } }

/** Small Drive-style dialog. Resolves with the input value (or true) on OK, null on cancel. */
function fxDialog({ title, text, value, okLabel = 'OK', danger, selectStem }) {
  fxCloseModal();
  return new Promise((resolve) => {
    const m = document.createElement('div');
    m.className = 'dr-modal';
    m.innerHTML = `
      <form class="dr-dialog panel" role="dialog" aria-modal="true">
        <h2>${esc(title)}</h2>
        ${text ? `<p class="muted">${esc(text)}</p>` : ''}
        ${value !== undefined ? `<input class="dr-input" value="${esc(value)}" autocomplete="off" spellcheck="false" />` : ''}
        <div class="dr-dialog-btns">
          <button type="button" class="btn" data-cancel>Cancel</button>
          <button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${esc(okLabel)}</button>
        </div>
      </form>`;
    document.body.appendChild(m);
    fxModalEl = m;
    const input = m.querySelector('input');
    const done = (v) => { document.removeEventListener('keydown', key, true); fxCloseModal(); resolve(v); };
    const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); } };
    document.addEventListener('keydown', key, true);
    m.addEventListener('mousedown', (e) => { if (e.target === m) done(null); });
    m.querySelector('[data-cancel]').addEventListener('click', () => done(null));
    m.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); done(input ? input.value.trim() : true); });
    if (input) {
      input.focus();
      const dot = value.lastIndexOf('.');
      input.setSelectionRange(0, selectStem && dot > 0 ? dot : value.length);
    } else m.querySelector('[type="submit"]').focus();
  });
}

let fxToastEl = null;
let fxToastTimer = null;
function fxToast(msg, actionLabel, action, isError) {
  if (!msg) return;
  clearTimeout(fxToastTimer);
  fxToastEl?.remove();
  const t = document.createElement('div');
  t.className = 'dr-toast' + (isError ? ' error' : '');
  t.innerHTML = `<span>${esc(msg)}</span>${actionLabel ? `<button type="button">${esc(actionLabel)}</button>` : ''}<button type="button" class="dr-toast-x" aria-label="Dismiss">${fxI('close')}</button>`;
  document.body.appendChild(t);
  fxToastEl = t;
  const close = () => { t.remove(); if (fxToastEl === t) fxToastEl = null; };
  if (actionLabel) t.querySelector('button').addEventListener('click', () => { close(); action(); });
  t.querySelector('.dr-toast-x').addEventListener('click', close);
  fxToastTimer = setTimeout(close, isError ? 9000 : 7000);
}

// ---------------------------------------------------------------- actions

function fxOpenEntry(e) {
  if (!e || fx.view === 'trash') return;
  if (e.type === 'dir') return fxNav('drive', e.path);
  // Every file opens in the preview window; downloading is always an explicit choice.
  return fxPreview(e);
}

async function fxTicket(p) {
  return (await fxApi('/api/files/ticket', { method: 'POST', body: JSON.stringify({ path: p }) })).url;
}

async function fxDownload(p) {
  try {
    const url = await fxTicket(p);
    const a = document.createElement('a');
    a.href = url;
    a.download = p.split('/').pop();
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch (e) { fxToast(e.message, null, null, true); }
}

async function fxDownloadMany(files) {
  if (files.length > 1) fxToast(`Downloading ${files.length} files. Your browser may ask to allow multiple downloads.`);
  for (const f of files) { await fxDownload(f.path); await new Promise((r) => setTimeout(r, 350)); }
}

async function fxOpenTab(p) {
  const w = window.open('', '_blank');
  try {
    const url = await fxTicket(p);
    if (w) w.location = `${url}?inline=1`; else location.href = `${url}?inline=1`;
  } catch (e) { if (w) w.close(); fxToast(e.message, null, null, true); }
}

async function fxMkdir() {
  const name = await fxDialog({ title: 'New folder', value: 'Untitled folder', okLabel: 'Create' });
  if (!name) return;
  try {
    await fxApi('/api/files/mkdir', { method: 'POST', body: JSON.stringify({ path: fx.path, name }) });
    fx.pendingSel = fxJoin(fx.path, name);
    fxLoad(true);
  } catch (e) { fxToast(e.message, null, null, true); }
}

async function fxRename(e) {
  const next = await fxDialog({ title: 'Rename', value: e.name, okLabel: 'OK', selectStem: e.type === 'file' });
  if (!next || next === e.name) return;
  try {
    await fxApi('/api/files/rename', { method: 'POST', body: JSON.stringify({ path: e.path, name: next }) });
    fx.pendingSel = fxJoin(fxParent(e.path), next);
    fxLoad(true);
  } catch (err) { fxToast(err.message, null, null, true); }
}

async function fxTrash(items) {
  try {
    const r = await fxApi('/api/files/delete', { method: 'POST', body: JSON.stringify({ paths: items.map((e) => e.path) }) });
    fx.sel.clear();
    fxToast(items.length === 1 ? `“${items[0].name}” moved to trash` : `${items.length} items moved to trash`, 'Undo', async () => {
      for (const id of r.ids) { try { await fxApi('/api/files/trash/restore', { method: 'POST', body: JSON.stringify({ id }) }); } catch (_) {} }
      fx.pendingSel = items.length === 1 ? items[0].path : null;
      if (state.view === 'files') fxLoad(true);
    });
    fxLoad(true);
  } catch (e) { fxToast(e.message, null, null, true); }
}

async function fxMove(paths, to) {
  try {
    const r = await fxApi('/api/files/move', { method: 'POST', body: JSON.stringify({ paths, to }) });
    fx.sel.clear();
    if (r.moved.length) {
      fxToast(`${r.moved.length === 1 ? `“${r.moved[0]}”` : `${r.moved.length} items`} moved to ${to ? to.split('/').pop() : 'My files'}`, 'Open folder', () => fxNav('drive', to));
    }
    fxLoad(true);
  } catch (e) { fxToast(e.message, null, null, true); }
}

async function fxRestore(items) {
  let last = '';
  for (const e of items) {
    try { last = (await fxApi('/api/files/trash/restore', { method: 'POST', body: JSON.stringify({ id: e.path }) })).path; }
    catch (err) { fxToast(err.message, null, null, true); }
  }
  fx.sel.clear();
  if (last) fxToast(items.length === 1 ? `“${items[0].name}” restored` : `${items.length} items restored`, 'Show file location', () => { fx.pendingSel = last; fxNav('drive', fxParent(last)); });
  fxLoad(true);
}

async function fxPurge(items) {
  const ok = await fxDialog({
    title: items.length === 1 ? 'Delete forever?' : `Delete ${items.length} items forever?`,
    text: `${items.length === 1 ? `“${items[0].name}”` : 'These items'} will be deleted forever and can't be restored.`,
    okLabel: 'Delete forever', danger: true,
  });
  if (!ok) return;
  for (const e of items) {
    try { await fxApi('/api/files/trash/purge', { method: 'POST', body: JSON.stringify({ id: e.path }) }); } catch (err) { fxToast(err.message, null, null, true); }
  }
  fx.sel.clear();
  fxLoad(true);
}

async function fxEmptyTrash() {
  const ok = await fxDialog({ title: 'Delete forever?', text: `All ${fx.entries.length} items in the trash will be deleted forever and can't be restored.`, okLabel: 'Delete forever', danger: true });
  if (!ok) return;
  try { await fxApi('/api/files/trash/purge', { method: 'POST', body: JSON.stringify({ id: 'all' }) }); fxLoad(true); }
  catch (e) { fxToast(e.message, null, null, true); }
}

/** Folder picker like Drive's "Move to" dialog. */
async function fxMoveDialog(items) {
  fxCloseModal();
  const moving = items.map((e) => e.path);
  const from = items[0].dir ?? fxParent(items[0].path);
  let at = from;
  const m = document.createElement('div');
  m.className = 'dr-modal';
  m.innerHTML = `
    <div class="dr-dialog dr-picker panel" role="dialog" aria-modal="true">
      <h2>Move ${items.length === 1 ? `“${esc(items[0].name)}”` : `${items.length} items`}</h2>
      <div class="dr-picker-where" id="pk-where"></div>
      <div class="dr-picker-list" id="pk-list"></div>
      <div class="dr-dialog-btns">
        <button type="button" class="btn small" id="pk-new">${fxI('folderplus')} New folder</button>
        <span class="spacer"></span>
        <button type="button" class="btn" data-cancel>Cancel</button>
        <button type="button" class="btn primary" id="pk-go">Move here</button>
      </div>
    </div>`;
  document.body.appendChild(m);
  fxModalEl = m;
  const close = () => { document.removeEventListener('keydown', key, true); fxCloseModal(); };
  const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener('keydown', key, true);
  m.addEventListener('mousedown', (e) => { if (e.target === m) close(); });
  m.querySelector('[data-cancel]').addEventListener('click', close);

  const blocked = (p) => moving.some((s) => p === s || p.startsWith(s + '/'));
  const draw = async () => {
    const where = m.querySelector('#pk-where');
    const list = m.querySelector('#pk-list');
    const segs = at ? at.split('/') : [];
    where.innerHTML = (at ? `<button type="button" class="dr-ibtn" id="pk-up" title="Back">${fxI('left')}</button>` : '')
      + `<span>${esc(at ? segs[segs.length - 1] : 'My files')}</span>`;
    m.querySelector('#pk-up')?.addEventListener('click', () => { at = fxParent(at); draw(); });
    list.innerHTML = '<p class="muted pad">Loading…</p>';
    let r;
    try { r = await fxApi(`/api/files/list?path=${encodeURIComponent(at)}`); } catch (e) { list.innerHTML = `<div class="flash error">${esc(e.message)}</div>`; return; }
    const dirs = r.entries.filter((e) => e.type === 'dir').sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    list.innerHTML = dirs.length ? dirs.map((d) => {
      const p = fxJoin(at, d.name);
      return `<button type="button" class="dr-picker-row" data-p="${esc(p)}" ${blocked(p) ? 'disabled' : ''}>${fxIcon(d)}<span>${esc(d.name)}</span>${fxI('chevron')}</button>`;
    }).join('') : '<p class="muted pad">No folders here.</p>';
    list.querySelectorAll('[data-p]').forEach((b) => b.addEventListener('click', () => { at = b.dataset.p; draw(); }));
    const go = m.querySelector('#pk-go');
    go.disabled = at === from || blocked(at);
  };
  m.querySelector('#pk-go').addEventListener('click', () => { const to = at; close(); fxMove(moving, to); });
  m.querySelector('#pk-new').addEventListener('click', async () => {
    const name = prompt('New folder name:', 'Untitled folder');
    if (!name || !name.trim()) return;
    try { await fxApi('/api/files/mkdir', { method: 'POST', body: JSON.stringify({ path: at, name: name.trim() }) }); at = fxJoin(at, name.trim()); draw(); }
    catch (e) { fxToast(e.message, null, null, true); }
  });
  draw();
}

// ---------------------------------------------------------------- folder locks

async function fxLockFolder(e) {
  const ok = await fxPassDialog({
    title: `Lock “${e.name}”`,
    text: 'Anyone opening this folder in deckhand will need this password. Its files are hidden from search, Recent and Trash until it is unlocked. There is no way to recover a forgotten password from the page.',
    okLabel: 'Lock folder',
    icon: 'lock',
    fields: [{ key: 'password', label: 'Password' }, { key: 'confirm', label: 'Confirm password' }],
    submit: async (v) => {
      if (v.password.length < 4) throw new Error('Use at least 4 characters.');
      if (v.password !== v.confirm) throw new Error("The passwords don't match.");
      fxAddUnlock(await fxApi('/api/files/lock', { method: 'POST', body: JSON.stringify({ path: e.path, password: v.password }) }));
    },
  });
  if (!ok) return;
  fxToast(`“${e.name}” is locked. It stays open in this tab until you lock it again.`, 'Lock now', () => fxLoad(true).then(() => {
    const ent = fx.entries.find((x) => x.path === e.path);
    if (ent?.lockId) fxRelock([ent.lockId]);
  }));
  fx.pendingSel = e.path;
  fxLoad(true);
}

async function fxChangePassword(e) {
  const ok = await fxPassDialog({
    title: `Change password for “${e.name}”`,
    okLabel: 'Change password',
    icon: 'key',
    fields: [{ key: 'password', label: 'Current password', auto: 'current-password' }, { key: 'next', label: 'New password' }, { key: 'confirm', label: 'Confirm new password' }],
    submit: async (v) => {
      if (v.next.length < 4) throw new Error('Use at least 4 characters.');
      if (v.next !== v.confirm) throw new Error("The new passwords don't match.");
      await fxApi('/api/files/lock/change', { method: 'POST', body: JSON.stringify({ path: e.path, password: v.password, newPassword: v.next }) });
    },
  });
  if (ok) fxToast(`Password changed for “${e.name}”`);
}

async function fxRemoveLock(e) {
  const ok = await fxPassDialog({
    title: `Remove lock from “${e.name}”?`,
    text: 'The folder will open without a password again.',
    okLabel: 'Remove lock',
    icon: 'unlock',
    fields: [{ key: 'password', label: 'Password', auto: 'current-password' }],
    submit: async (v) => { await fxApi('/api/files/lock/remove', { method: 'POST', body: JSON.stringify({ path: e.path, password: v.password }) }); },
  });
  if (!ok) return;
  fxToast(`“${e.name}” is no longer locked`);
  fxLoad(true);
}

/** Forget this tab's unlocks for these locks; optionally go to a folder outside them. */
async function fxRelock(ids, goTo) {
  const all = fxUnlocks();
  const drop = all.filter((u) => ids.includes(u.id));
  fxSaveUnlocks(all.filter((u) => !ids.includes(u.id)));
  try { await fxApi('/api/files/relock', { method: 'POST', body: JSON.stringify({ tokens: drop.map((u) => u.token) }) }, 9); } catch (_) {}
  fxToast('Folder locked');
  if (typeof goTo === 'string') fxNav('drive', goTo); else fxLoad(true);
}

// ---------------------------------------------------------------- keyboard + page drop

function fxWireDocument() {
  let depth = 0;
  const isFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const canDrop = () => fx.view === 'drive';
  const enter = (e) => { if (!canDrop() || !isFiles(e)) return; depth++; $app.classList.add('fx-dragging'); };
  const leave = (e) => { if (!isFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) $app.classList.remove('fx-dragging'); };
  const over = (e) => { if (canDrop() && isFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } };
  const drop = (e) => {
    if (!isFiles(e)) return;
    e.preventDefault();
    depth = 0;
    $app.classList.remove('fx-dragging');
    if (canDrop()) fxDropUpload(e.dataTransfer, fx.path);
  };
  const key = (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.querySelector('.dr-modal, .fx-view')) return;
    if (fxMenuEl) { if (e.key === 'Escape') { e.preventDefault(); fxCloseMenu(); } return; }
    const items = fxSelected();
    if (e.key === '/') { e.preventDefault(); document.getElementById('dr-q')?.focus(); }
    else if (e.key === 'Escape' && fx.sel.size) { fx.sel.clear(); fxApplySel(); }
    else if ((e.key === 'a' || e.key === 'A') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); fx.sel = new Set(fx.entries.map((x) => x.path)); fxApplySel(); }
    else if (e.key === 'Enter' && items.length === 1) { e.preventDefault(); fxOpenEntry(items[0]); }
    else if (e.key === 'F2' && items.length === 1 && fx.view !== 'trash') { e.preventDefault(); fxRename(items[0]); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && items.length) { e.preventDefault(); fxDo(fx.view === 'trash' ? 'purge' : 'trash', items); }
    else if (e.key === 'Backspace' && fx.view === 'drive' && fx.path) { e.preventDefault(); fxNav('drive', fxParent(fx.path)); }
  };
  document.addEventListener('dragenter', enter);
  document.addEventListener('dragleave', leave);
  document.addEventListener('dragover', over);
  document.addEventListener('drop', drop);
  document.addEventListener('keydown', key);
  cleanups.push(() => {
    document.removeEventListener('dragenter', enter);
    document.removeEventListener('dragleave', leave);
    document.removeEventListener('dragover', over);
    document.removeEventListener('drop', drop);
    document.removeEventListener('keydown', key);
    $app.classList.remove('fx-dragging');
  });
}

// ---------------------------------------------------------------- preview

async function fxPreview(start) {
  const items = fxSorted().filter((e) => e.type === 'file');
  let idx = Math.max(0, items.findIndex((e) => e.path === start.path));

  const view = document.createElement('div');
  view.className = 'fx-view';
  view.setAttribute('role', 'dialog');
  view.setAttribute('aria-modal', 'true');
  view.innerHTML = `
    <div class="fx-view-bar">
      <button class="dr-ibtn" data-act="close" title="Close (Esc)">${fxI('left')}</button>
      <span class="fx-view-ic"></span>
      <span class="fx-view-name"></span>
      <span class="spacer"></span>
      <span class="muted small fx-view-meta"></span>
      <button class="dr-ibtn" data-act="tab" title="Open in new tab" hidden>${fxI('external')}</button>
      <button class="dr-ibtn" data-act="dl" title="Download">${fxI('download')}</button>
      <button class="dr-ibtn" data-act="close" title="Close (Esc)">${fxI('close')}</button>
    </div>
    <div class="fx-view-body"></div>
    <button class="fx-nav prev" data-act="prev" title="Previous (←)">${fxI('left')}</button>
    <button class="fx-nav next" data-act="next" title="Next (→)">${fxI('right')}</button>`;
  document.body.appendChild(view);
  const bodyEl = view.querySelector('.fx-view-body');
  let seq = 0;

  const show = async () => {
    const e = items[idx];
    const my = ++seq;
    view.querySelector('.fx-view-name').textContent = e.name;
    view.querySelector('.fx-view-ic').innerHTML = fxIcon(e);
    view.querySelector('.fx-view-meta').textContent = `${fxSize(e.size)} · ${idx + 1} of ${items.length}`;
    view.querySelectorAll('.fx-nav').forEach((b) => { b.hidden = items.length < 2; });
    view.querySelector('[data-act="tab"]').hidden = fxKind(e) !== 'pdf';
    bodyEl.innerHTML = '<p class="muted">Loading…</p>';
    let url;
    try { url = `${await fxTicket(e.path)}?inline=1`; } catch (err) { bodyEl.innerHTML = `<div class="flash error">${esc(err.message)}</div>`; return; }
    if (my !== seq) return;
    let k = fxKind(e);
    bodyEl.classList.toggle('fx-wide', false);
    if (k === 'image') bodyEl.innerHTML = `<img src="${esc(url)}" alt="${esc(e.name)}" />`;
    else if (k === 'video') bodyEl.innerHTML = `<video src="${esc(url)}" controls autoplay playsinline></video>`;
    else if (k === 'audio') bodyEl.innerHTML = `<div class="fx-audio">${fxIcon(e, true)}<audio src="${esc(url)}" controls autoplay></audio></div>`;
    else if (k === 'pdf') {
      bodyEl.classList.add('fx-wide');
      bodyEl.innerHTML = `<iframe class="fx-pdf" src="${esc(url)}" title="${esc(e.name)}"></iframe>`;
    }
    if (k === 'image' || k === 'video' || k === 'audio' || k === 'pdf') return;

    // Anything else: ask the server what it is (archive contents, text, or a file type).
    if (k !== 'text') {
      let info;
      try { info = await fxApi(`/api/files/peek?path=${encodeURIComponent(e.path)}`); } catch (err) {
        if (my !== seq) return;
        bodyEl.innerHTML = fxInfoCard(e, null, err.message);
        return;
      }
      if (my !== seq) return;
      if (info.kind === 'archive') { bodyEl.classList.add('fx-wide'); fxArchiveView(bodyEl, e, info); return; }
      if (info.kind === 'binary') { bodyEl.innerHTML = fxInfoCard(e, info.type); return; }
      k = 'text';
    }
    {
      try {
        const res = await fetch(url, { headers: { Range: 'bytes=0-524287' } });
        const text = await res.text();
        if (my !== seq) return;
        const cut = e.size > 524288 ? `<p class="muted small">Showing the first 512 KB of ${fxSize(e.size)}. Download for the rest.</p>` : '';
        bodyEl.innerHTML = `<div class="fx-textwrap">${cut}<pre class="fx-text"></pre></div>`;
        bodyEl.querySelector('pre').textContent = text;
      } catch (err) { bodyEl.innerHTML = `<div class="flash error">${esc(err.message)}</div>`; }
    }
  };
  const close = () => {
    seq++;
    view.querySelectorAll('video, audio').forEach((m) => m.pause());
    view.remove();
    document.removeEventListener('keydown', key, true);
  };
  const step = (d) => { if (items.length > 1) { idx = (idx + d + items.length) % items.length; show(); } };
  const key = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
  };
  document.addEventListener('keydown', key, true);
  cleanups.push(close);
  view.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'close' || e.target === bodyEl) close();
    else if (act === 'prev') step(-1);
    else if (act === 'next') step(1);
    else if (act === 'dl') fxDownload(items[idx].path);
    else if (act === 'tab') fxOpenTab(items[idx].path);
  });
  show();
}

const FX_TYPE_NAMES = {
  doc: 'Word document', docx: 'Word document', odt: 'Text document', rtf: 'Rich text document',
  xls: 'Excel spreadsheet', xlsx: 'Excel spreadsheet', ods: 'Spreadsheet', numbers: 'Numbers spreadsheet',
  ppt: 'PowerPoint presentation', pptx: 'PowerPoint presentation', odp: 'Presentation', key: 'Keynote presentation',
  exe: 'Windows program', msi: 'Windows installer', dmg: 'Mac disk image', pkg: 'Mac installer', deb: 'Debian package',
  rpm: 'RPM package', appimage: 'AppImage program', iso: 'Disk image', img: 'Disk image', apk: 'Android app',
  ttf: 'Font', otf: 'Font', woff: 'Web font', woff2: 'Web font', psd: 'Photoshop image', ai: 'Illustrator file',
  sketch: 'Sketch file', fig: 'Figma file', heic: 'HEIC photo', raw: 'Camera raw photo', cr2: 'Camera raw photo',
  nef: 'Camera raw photo', arw: 'Camera raw photo', dng: 'Camera raw photo', db: 'Database file', sqlite: 'SQLite database',
  dump: 'Database dump', bin: 'Binary file', xopp: 'Xournal++ notes', blend: 'Blender file',
};

/** Friendly name first; the server's `file` description as a detail when it adds something. */
function fxTypeLabel(e, detail) {
  const x = fxExt(e.name);
  let main = FX_TYPE_NAMES[x];
  if ((!main || x === 'bin') && detail) {
    if (/^ELF .*executable|^ELF .*shared object/.test(detail)) main = 'Program (Linux)';
    else if (/^PE32\+? executable/.test(detail)) main = 'Windows program';
    else if (/^SQLite/.test(detail)) main = 'SQLite database';
    else if (/^Microsoft Word|^Microsoft Excel|^Microsoft PowerPoint|^Microsoft OOXML/.test(detail)) main = detail.split(',')[0];
  }
  main = main || (x ? `.${x} file` : 'File');
  const short = detail ? detail.split(',').slice(0, 2).join(',').trim() : '';
  return { main, detail: short && short.toLowerCase() !== main.toLowerCase() ? short : '' };
}

/** Shown for files with no visual preview: what it is, and a Download button. */
function fxInfoCard(e, type, error) {
  const t = fxTypeLabel(e, type);
  return `
    <div class="fx-info panel">
      ${fxIcon(e, true)}
      <div class="fx-info-name">${esc(e.name)}</div>
      <div>${esc(t.main)}</div>
      ${t.detail ? `<div class="muted small mono fx-info-detail" title="${esc(type)}">${esc(t.detail)}</div>` : ''}
      <div class="muted small">${fxSize(e.size)} · modified ${esc(fxWhen(e.mtime))}</div>
      ${error ? `<div class="flash error">${esc(error)}</div>` : '<p class="muted small">There\'s no preview for this kind of file.</p>'}
      <button class="btn primary" data-act="dl">${fxI('download')} Download</button>
    </div>`;
}

/** Browse an archive's contents like a folder, without extracting it. */
function fxArchiveView(el, e, info) {
  // Build a folder tree from the flat entry list (parents are implied by paths).
  const tree = new Map([['', new Map()]]);
  const ensureDir = (dir) => {
    if (tree.has(dir)) return;
    const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
    ensureDir(parent);
    const name = dir.slice(parent ? parent.length + 1 : 0);
    tree.get(parent).set(name, { name, dir: true, size: 0, mtime: null });
    tree.set(dir, new Map());
  };
  for (const x of info.entries) {
    const clean = x.name.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!clean || clean.split('/').includes('..')) continue;
    if (x.dir) { ensureDir(clean); continue; }
    const parent = clean.includes('/') ? clean.slice(0, clean.lastIndexOf('/')) : '';
    ensureDir(parent);
    tree.get(parent).set(clean.slice(parent ? parent.length + 1 : 0), { ...x, name: clean.slice(parent ? parent.length + 1 : 0), dir: false });
  }
  // A single top folder (common for zips of a project): start inside it.
  let cwd = '';
  const top = tree.get('');
  if (top.size === 1 && [...top.values()][0].dir) cwd = [...top.keys()][0];

  const fmt = { zip: 'Zip archive', tar: 'Tar archive', '7z': '7-Zip archive', rar: 'RAR archive' }[info.format] || `${(info.format || '').toUpperCase()} file`;
  const summary = info.single
    ? `Compressed file. Download it to get <span class="mono">${esc(info.single)}</span>.`
    : info.note ? fxSize(e.size)
    : `${(info.files ?? 0).toLocaleString()} file${info.files === 1 ? '' : 's'} · ${fxSize(info.unpacked ?? 0)} unpacked from ${fxSize(e.size)}`;

  const render = () => {
    const kids = [...(tree.get(cwd) || new Map()).values()].sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.dir ? -1 : 1));
    const crumbs = cwd ? cwd.split('/') : [];
    const rows = kids.slice(0, 3000).map((x) => {
      const ent = { name: x.name, type: x.dir ? 'dir' : 'file' };
      return `<tr class="${x.dir ? 'fx-arc-dir' : ''}" ${x.dir ? `data-into="${esc(cwd ? `${cwd}/${x.name}` : x.name)}" tabindex="0"` : ''}>
        <td class="fx-arc-name">${fxIcon(ent)}<span>${esc(x.name)}</span>${x.encrypted ? ` <span class="chip warn" title="Password protected">${fxI('lock')}</span>` : ''}</td>
        <td class="num muted">${x.dir ? (() => { const n = tree.get(cwd ? `${cwd}/${x.name}` : x.name)?.size ?? 0; return `${n} item${n === 1 ? '' : 's'}`; })() : x.size >= 0 ? fxSize(x.size) : ''}</td>
        <td class="muted small">${x.mtime ? esc(fxWhen(x.mtime)) : ''}</td>
      </tr>`;
    }).join('');
    el.innerHTML = `
      <div class="fx-arc panel">
        <div class="fx-arc-head">
          ${fxIcon(e, true)}
          <div>
            <div class="fx-info-name">${esc(e.name)}</div>
            <div class="muted small">${esc(fmt)} · ${summary}</div>
          </div>
          <span class="spacer"></span>
          <button class="btn" data-act="dl">${fxI('download')} Download</button>
        </div>
        ${info.note ? `<div class="flash">${esc(info.note)}</div>` : ''}
        ${info.encrypted ? '<div class="flash">Some files in this archive are password protected.</div>' : ''}
        ${info.truncated ? `<div class="flash">This archive is very large; only the first ${info.entries.length.toLocaleString()} entries are listed.</div>` : ''}
        ${info.single ? '' : `
        <div class="fx-arc-crumbs">
          <button class="fx-arc-crumb" data-into="">${esc(e.name)}</button>
          ${crumbs.map((c, i) => `<span class="muted">/</span><button class="fx-arc-crumb" data-into="${esc(crumbs.slice(0, i + 1).join('/'))}">${esc(c)}</button>`).join('')}
        </div>
        <div class="fx-arc-scroll"><table class="grid compact fx-arc-table">
          <tbody>
            ${cwd ? `<tr class="fx-arc-dir" data-into="${esc(cwd.includes('/') ? cwd.slice(0, cwd.lastIndexOf('/')) : '')}" tabindex="0"><td class="fx-arc-name">${fxI('left')}<span>..</span></td><td></td><td></td></tr>` : ''}
            ${rows || '<tr><td class="muted">Empty folder.</td></tr>'}
            ${kids.length > 3000 ? `<tr><td class="muted" colspan="3">…and ${(kids.length - 3000).toLocaleString()} more</td></tr>` : ''}
          </tbody>
        </table></div>`}
      </div>`;
    el.querySelectorAll('[data-into]').forEach((r) => {
      const go = () => { cwd = r.dataset.into; render(); };
      r.addEventListener('click', (ev) => { ev.stopPropagation(); go(); });
      r.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); go(); } });
    });
  };
  render();
}

// ---------------------------------------------------------------- uploads

/** Read a drop, including whole folders, into {file, dir} pairs. */
async function fxDropUpload(dt, baseDir) {
  const entries = [...(dt.items || [])].map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null));
  if (!entries.length || entries.some((e) => !e)) {
    return fxEnqueue([...dt.files].map((f) => ({ file: f, dir: baseDir })));
  }
  const out = [];
  const readAll = (reader) => new Promise((res, rej) => {
    const acc = [];
    const next = () => reader.readEntries((batch) => { if (!batch.length) res(acc); else { acc.push(...batch); next(); } }, rej);
    next();
  });
  const walk = async (entry, dir) => {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, dir });
    } else if (entry.isDirectory) {
      const sub = fxJoin(dir, entry.name);
      const kids = await readAll(entry.createReader());
      if (!kids.length) {
        try { await fxApi('/api/files/mkdir', { method: 'POST', body: JSON.stringify({ path: dir, name: entry.name }) }); } catch (_) {}
      }
      for (const k of kids) await walk(k, sub);
    }
  };
  try { for (const e of entries) await walk(e, baseDir); } catch (e) { fxToast(`Couldn't read the dropped folder: ${e.message}`, null, null, true); }
  fxEnqueue(out);
  if (!out.length) fxScheduleRefresh(baseDir);
}

function fxEnqueue(items) {
  for (const it of items) fxUploads.push({ id: ++fxUploadSeq, file: it.file, dir: it.dir, loaded: 0, status: 'queued', msg: '', xhr: null });
  if (items.length) fxTrayOpen = true;
  fxPump();
  fxTray();
}

function fxPump() {
  while (fxRunning < FX_PARALLEL) {
    const u = fxUploads.find((x) => x.status === 'queued');
    if (!u) break;
    fxRunning++;
    fxSend(u);
  }
}

function fxSend(u) {
  u.status = 'up';
  const x = new XMLHttpRequest();
  u.xhr = x;
  x.open('PUT', `/api/files/upload?dir=${encodeURIComponent(u.dir)}&name=${encodeURIComponent(u.file.name)}`);
  x.setRequestHeader('Authorization', `Bearer ${token}`);
  x.setRequestHeader('Content-Type', 'application/octet-stream');
  const uh = fxUnlockHeader();
  if (uh) x.setRequestHeader('X-Files-Unlock', uh);
  x.upload.onprogress = (e) => { u.loaded = e.loaded; fxTray(); };
  const finish = (status, msg) => {
    if (u.status !== 'up') return;
    u.status = status;
    u.msg = msg || '';
    u.xhr = null;
    fxRunning--;
    if (status === 'done') u.loaded = u.file.size;
    fxScheduleRefresh(u.dir);
    fxPump();
    fxTray();
  };
  x.onload = () => {
    let b = {};
    try { b = JSON.parse(x.responseText || '{}'); } catch (_) {}
    if (x.status === 401) { finish('error', 'Unauthorized'); return renderGate(); }
    if (x.status === 423 && b.locked && !u.triedUnlock) {
      u.triedUnlock = true;
      u.status = 'paused';
      u.xhr = null;
      fxRunning--;
      fxTray();
      fxUnlockPrompt(b.locked, b.lockedName).then((ok) => {
        if (ok) { u.status = 'queued'; u.loaded = 0; } else { u.status = 'error'; u.msg = 'folder is locked'; }
        fxPump();
        fxTray();
      });
      return;
    }
    if (x.status >= 200 && x.status < 300) finish('done', b.name && b.name !== u.file.name ? `saved as ${b.name}` : '');
    else finish('error', b.error || `failed (${x.status})`);
  };
  x.onerror = () => finish('error', 'network error');
  x.onabort = () => finish('cancel', 'cancelled');
  x.send(u.file);
}

function fxScheduleRefresh(dir) {
  if (state.view !== 'files') return;
  const relevant = fx.view === 'recent' || (fx.view === 'drive' && (dir === fx.path || dir.startsWith(fx.path ? fx.path + '/' : '')));
  if (!relevant) return;
  clearTimeout(fxRefreshTimer);
  fxRefreshTimer = setTimeout(() => { if (state.view === 'files') fxLoad(true); }, 400);
}

let fxTrayFrame = 0;
let fxTrayOpen = true;
function fxTray() {
  if (fxTrayFrame) return;
  fxTrayFrame = requestAnimationFrame(() => { fxTrayFrame = 0; fxDrawTray(); });
}

function fxDrawTray() {
  let tray = document.getElementById('fx-tray');
  if (!fxUploads.length) { if (tray) tray.remove(); return; }
  if (!tray) {
    tray = document.createElement('aside');
    tray.id = 'fx-tray';
    tray.className = 'fx-tray';
    document.body.appendChild(tray);
    tray.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.cancel) {
        const u = fxUploads.find((x) => x.id === Number(b.dataset.cancel));
        if (u && u.xhr) u.xhr.abort();
        else if (u && u.status === 'queued') { u.status = 'cancel'; u.msg = 'cancelled'; fxTray(); }
      } else if (b.dataset.act === 'close') {
        for (let i = fxUploads.length - 1; i >= 0; i--) {
          if (['up', 'queued'].includes(fxUploads[i].status)) { fxUploads[i].xhr?.abort(); if (fxUploads[i].status === 'queued') fxUploads[i].status = 'cancel'; }
        }
        fxUploads.length = 0;
        fxTray();
      } else if (b.dataset.act === 'toggle') { fxTrayOpen = !fxTrayOpen; fxTray(); }
    });
  }
  const active = fxUploads.filter((u) => u.status === 'up' || u.status === 'queued' || u.status === 'paused');
  const done = fxUploads.filter((u) => u.status === 'done').length;
  const failed = fxUploads.filter((u) => u.status === 'error').length;
  const totalBytes = fxUploads.filter((u) => u.status !== 'cancel').reduce((s, u) => s + u.file.size, 0);
  const sentBytes = fxUploads.filter((u) => u.status !== 'cancel').reduce((s, u) => s + u.loaded, 0);
  const pctAll = totalBytes ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 100;
  const head = active.length
    ? `Uploading ${active.length} item${active.length === 1 ? '' : 's'}`
    : `${done} upload${done === 1 ? '' : 's'} complete${failed ? `, ${failed} failed` : ''}`;
  const rows = fxUploads.slice(-200).reverse().map((u) => {
    const pct = u.file.size ? Math.round((u.loaded / u.file.size) * 100) : (u.status === 'done' ? 100 : 0);
    const state_ = u.status === 'done'
      ? `<span class="fx-up-ok" title="${esc(u.msg || 'Uploaded')}">✓</span>`
      : u.status === 'error' ? `<span class="bad-text small" title="${esc(u.msg)}">failed</span>`
      : u.status === 'cancel' ? '<span class="muted small">cancelled</span>'
      : u.status === 'paused' ? `<span class="muted small">waiting for password</span>`
      : `<span class="fx-ring" style="--p:${u.status === 'queued' ? 0 : pct}" title="${u.status === 'queued' ? 'waiting' : `${pct}%`}"></span><button class="fx-x" data-cancel="${u.id}" title="Cancel">${fxI('close')}</button>`;
    return `<div class="fx-up-row ${u.status}">${fxIcon({ type: 'file', name: u.file.name })}
      <span class="fx-up-name" title="${esc(fxJoin(u.dir, u.file.name))}">${esc(u.file.name)}${u.status === 'error' ? `<span class="fx-up-err">${esc(u.msg)}</span>` : u.msg && u.status === 'done' ? `<span class="fx-up-err muted">${esc(u.msg)}</span>` : ''}</span>${state_}</div>`;
  }).join('');
  tray.innerHTML = `
    <div class="fx-tray-head">
      <span>${head}</span>
      <span class="spacer"></span>
      <button class="fx-x" data-act="toggle" title="${fxTrayOpen ? 'Minimize' : 'Expand'}">${fxI('caret', fxTrayOpen ? '' : 'flip')}</button>
      <button class="fx-x" data-act="close" title="${active.length ? 'Cancel all' : 'Close'}">${fxI('close')}</button>
    </div>
    ${active.length ? `<div class="fx-tray-sub"><span>${pctAll}% · ${fxSize(sentBytes)} of ${fxSize(totalBytes)}</span><div class="bar"><i style="width:${pctAll}%"></i></div></div>` : ''}
    ${fxTrayOpen ? `<div class="fx-tray-list">${rows}</div>` : ''}`;
}

window.addEventListener('beforeunload', (e) => {
  if (fxUploads.some((u) => u.status === 'up' || u.status === 'queued')) { e.preventDefault(); e.returnValue = ''; }
});
