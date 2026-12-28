import type { FastifyInstance, FastifyReply } from 'fastify';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';

/**
 * Files: a small personal cloud drive inside deckhand.
 *
 * Everything lives under FILES_ROOT (default /mnt/storage/cloud). Paths from the browser are
 * relative ("photos/2026"), checked segment by segment, then checked again after resolving
 * symlinks, so nothing outside the root can be read or written.
 *
 * Delete moves items to FILES_ROOT/.trash; only "Delete forever" removes data.
 * Downloads go through short-lived tickets on /dl/..., so the panel token never ends up in a URL.
 * Thumbnails come from ffmpeg (images, video) and pdftoppm (PDFs) when installed, cached in DATA_DIR/thumbs,
 * and are served from signed /fx-thumb/... URLs that the folder listing hands out.
 *
 * Locked folders: a hidden .deckhand-lock file (scrypt hash of the folder's password) inside the folder.
 * Every route checks the folder and its parents; entering the password gives an unlock token the page sends
 * back in X-Files-Unlock. The lock travels with the folder when it is renamed, moved or trashed.
 * This is access control inside deckhand, not encryption: files stay readable on the disk itself.
 */

const ROOT = path.resolve(process.env.FILES_ROOT?.trim() || '/mnt/storage/cloud');
const TRASH = '.trash';
const TICKET_TTL_MS = 10 * 60 * 1000;
const UPLOAD_TMP = /^\..+\.uploading-[a-f0-9]{8}$/;
const THUMB_DIR = path.resolve(process.env.DATA_DIR ?? './data', 'thumbs');
const THUMB_TTL_S = 12 * 3600;
const SIGN_KEY = crypto.randomBytes(32);
const LOCK_FILE = '.deckhand-lock';
/** In the trash: <id>.json lists the locks an item was under when deleted, so it stays locked there. */
const TRASH_LOCKS = '.deckhand-trashlocks';
const UNLOCK_IDLE_MS = 30 * 60 * 1000;
const UNLOCK_MAX_MS = 8 * 3600 * 1000;

let rootReal: string | null = null;

function bad(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

async function root(): Promise<string> {
  if (rootReal) return rootReal;
  try {
    await fs.mkdir(ROOT, { recursive: true });
    rootReal = await fs.realpath(ROOT);
    await fs.mkdir(path.join(rootReal, TRASH), { recursive: true });
  } catch (e) {
    throw bad(`Files folder ${ROOT} is not usable: ${(e as Error).message}. Create it and give the deckhand user write access, or set FILES_ROOT.`, 503);
  }
  return rootReal;
}

/** One file or folder name. */
function validName(n: unknown): string {
  if (typeof n !== 'string') throw bad('name is required');
  const s = n.trim();
  if (!s || s === '.' || s === '..' || /[/\\\0]/.test(s)) throw bad(`"${s}" is not a valid name`);
  if (Buffer.byteLength(s) > 255) throw bad('Name is too long');
  if (s === TRASH || s === LOCK_FILE) throw bad('That name is reserved');
  return s;
}

/** Relative path from the browser → normalized "a/b" ('' is the root). Never touches .trash. */
function relPath(p: unknown): string {
  if (p === undefined || p === null || p === '') return '';
  if (typeof p !== 'string' || p.includes('\0') || p.includes('\\')) throw bad('Invalid path');
  const parts = p.split('/').filter((s) => s && s !== '.');
  if (parts.some((s) => s === '..')) throw bad('Invalid path');
  if (parts[0] === TRASH) throw bad('Use the trash view for deleted items');
  if (parts.includes(LOCK_FILE)) throw bad('Invalid path');
  return parts.join('/');
}

function inside(base: string, p: string) {
  return p === base || p.startsWith(base + path.sep);
}

/** Absolute path for a relative one, after confirming symlinks don't lead out of the root. */
async function abs(rel: string): Promise<string> {
  const base = await root();
  const p = path.join(base, rel);
  let real: string;
  try {
    real = await fs.realpath(p);
  } catch {
    // Doesn't exist yet (new file/folder): check the nearest existing parent instead.
    let dir = path.dirname(p);
    for (;;) {
      try { real = await fs.realpath(dir); break; } catch { dir = path.dirname(dir); }
    }
  }
  if (!inside(base, real)) throw bad('That path leads outside the files folder', 403);
  return p;
}

async function exists(p: string) {
  try { await fs.lstat(p); return true; } catch { return false; }
}

/** "report.pdf" → "report (1).pdf" until free. */
async function freeName(dir: string, name: string): Promise<string> {
  if (!(await exists(path.join(dir, name)))) return name;
  const ext = path.extname(name);
  const stem = ext && ext !== name ? name.slice(0, -ext.length) : name;
  for (let i = 1; i < 10_000; i++) {
    const n = `${stem} (${i})${ext && ext !== name ? ext : ''}`;
    if (!(await exists(path.join(dir, n)))) return n;
  }
  throw bad('Too many files with that name', 409);
}

type Entry = {
  name: string; type: 'dir' | 'file'; size: number; mtime: number;
  kind?: string; thumb?: string; dir?: string; locked?: boolean; open?: boolean; lockId?: string;
};

/** thumbTtl: seconds the thumbnail link stays valid (short inside locked folders); null: no thumbnail. */
function entryFor(name: string, st: { isDirectory(): boolean; size: number; mtimeMs: number }, rel: string | null, thumbTtl = THUMB_TTL_S): Entry {
  if (st.isDirectory()) return { name, type: 'dir', size: 0, mtime: st.mtimeMs };
  const e: Entry = { name, type: 'file', size: st.size, mtime: st.mtimeMs };
  const k = kindOf(name);
  if (k) e.kind = k;
  if (rel !== null && k && THUMBABLE.has(k)) e.thumb = thumbUrl(rel, st.mtimeMs, thumbTtl);
  return e;
}

/** relBase: relative path of `dir` for thumbnail links; null for the trash (no thumbnails). */
async function listDir(dir: string, hide: (n: string) => boolean, relBase: string | null = null, keys?: Set<string>, thumbTtl = THUMB_TTL_S): Promise<Entry[]> {
  const out: Entry[] = [];
  for (const d of await fs.readdir(dir, { withFileTypes: true })) {
    if (d.name === LOCK_FILE || hide(d.name)) continue;
    try {
      const full = path.join(dir, d.name);
      const st = await fs.stat(full);
      const e = entryFor(d.name, st, relBase === null ? null : path.posix.join(relBase, d.name), thumbTtl);
      if (e.type === 'dir') {
        const lock = await readLock(full);
        if (lock) { e.locked = true; e.open = !!keys?.has(lock.id); if (e.open) e.lockId = lock.id; }
      }
      out.push(e);
    } catch { /* broken link or unreadable: skip */ }
  }
  return out;
}

/**
 * Walk the whole drive (not the trash), breadth first, with a cap so a huge tree can't stall the panel.
 * Locked folders that aren't unlocked are reported but never entered.
 */
async function walk(
  keys: Set<string>,
  visit: (rel: string, name: string, isDir: boolean, info: { locked: boolean; open: boolean; underLock: boolean; lockId: string }) => Promise<boolean | void>,
  cap = 30_000,
) {
  const base = await root();
  const queue: { rel: string; underLock: boolean }[] = [{ rel: '', underLock: false }];
  let seen = 0;
  while (queue.length) {
    const { rel, underLock } = queue.shift()!;
    let list;
    try { list = await fs.readdir(path.join(base, rel), { withFileTypes: true }); } catch { continue; }
    for (const d of list) {
      if ((rel === '' && d.name === TRASH) || d.name === LOCK_FILE || UPLOAD_TMP.test(d.name) || d.isSymbolicLink()) continue;
      if (++seen > cap) return true;
      const r = path.posix.join(rel, d.name);
      let locked = false, open = false, lockId = '';
      if (d.isDirectory()) {
        const lock = await readLock(path.join(base, r));
        locked = !!lock;
        open = !!lock && keys.has(lock.id);
        if (open && lock) lockId = lock.id;
        if (!locked || open) queue.push({ rel: r, underLock: underLock || locked });
      }
      if ((await visit(r, d.name, d.isDirectory(), { locked, open, underLock, lockId })) === false) return false;
    }
  }
  return false;
}

// ------------------------------------------------------------------ folder locks

type LockInfo = { v: 1; id: string; salt: string; hash: string; created: number };

async function readLock(dirAbs: string): Promise<LockInfo | null> {
  try {
    const j = JSON.parse(await fs.readFile(path.join(dirAbs, LOCK_FILE), 'utf8')) as LockInfo;
    return j && typeof j.id === 'string' && typeof j.salt === 'string' && typeof j.hash === 'string' ? j : null;
  } catch { return null; }
}

function scrypt(password: string, salt: string): Promise<Buffer> {
  return new Promise((res, rej) => crypto.scrypt(password.normalize('NFC'), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));
}

/** Unlock tokens → lock id. Expire after 30 idle minutes (sliding), 8 hours at most. */
const unlocks = new Map<string, { id: string; until: number; hardUntil: number }>();

function newUnlock(id: string) {
  const now = Date.now();
  for (const [k, v] of unlocks) if (v.until < now || v.hardUntil < now) unlocks.delete(k);
  const token = crypto.randomBytes(24).toString('base64url');
  unlocks.set(token, { id, until: now + UNLOCK_IDLE_MS, hardUntil: now + UNLOCK_MAX_MS });
  return { token, expires: now + UNLOCK_IDLE_MS };
}

/** Lock ids this request has unlocked (and keep those unlocks alive). */
function keysOf(req: { headers: Record<string, unknown> }): Set<string> {
  const out = new Set<string>();
  const h = req.headers['x-files-unlock'];
  if (typeof h !== 'string' || !h) return out;
  const now = Date.now();
  for (const t of h.split(',').slice(0, 50)) {
    const u = unlocks.get(t.trim());
    if (!u || u.until < now || u.hardUntil < now) continue;
    u.until = Math.min(now + UNLOCK_IDLE_MS, u.hardUntil);
    out.add(u.id);
  }
  return out;
}

function lockedError(lockedPath: string, name: string) {
  return Object.assign(new Error(`“${name}” is locked`), { statusCode: 423, locked: lockedPath, lockedName: name });
}

/**
 * Throws 423 if `rel` or any folder above it is locked and not unlocked.
 * Returns the locks it passed through (so the page can offer "Lock now").
 */
async function need(rel: string, keys: Set<string>): Promise<{ path: string; id: string }[]> {
  const base = await root();
  const segs = rel ? rel.split('/') : [];
  const passed: { path: string; id: string }[] = [];
  for (let i = 1; i <= segs.length; i++) {
    const r = segs.slice(0, i).join('/');
    const lock = await readLock(path.join(base, r));
    if (!lock) continue;
    if (!keys.has(lock.id)) throw lockedError(r, segs[i - 1]);
    passed.push({ path: r, id: lock.id });
  }
  return passed;
}

/** Every lock inside a folder (for deleting forever: all of them must be unlocked). */
async function locksInside(dirAbs: string, depth = 0): Promise<LockInfo[]> {
  if (depth > 40) return [];
  const out: LockInfo[] = [];
  let list;
  try { list = await fs.readdir(dirAbs, { withFileTypes: true }); } catch { return out; }
  for (const d of list) {
    if (d.name === LOCK_FILE) { const l = await readLock(dirAbs); if (l) out.push(l); }
    else if (d.isDirectory() && !d.isSymbolicLink()) out.push(...(await locksInside(path.join(dirAbs, d.name), depth + 1)));
  }
  return out;
}

/** Wrong-password throttle per lock: after 5 misses, wait 30 s, doubling each time (max 15 min). */
const misses = new Map<string, { n: number; until: number }>();
async function checkPassword(lock: LockInfo, password: unknown) {
  const now = Date.now();
  const m = misses.get(lock.id);
  if (m && m.until > now) throw bad(`Too many wrong passwords. Try again in ${Math.ceil((m.until - now) / 1000)} s.`, 429);
  if (typeof password !== 'string' || !password) throw bad('Enter the password');
  const got = await scrypt(password, lock.salt);
  const want = Buffer.from(lock.hash, 'base64');
  if (got.length === want.length && crypto.timingSafeEqual(got, want)) { misses.delete(lock.id); return; }
  const n = (m?.n ?? 0) + 1;
  misses.set(lock.id, { n, until: n >= 5 ? now + Math.min(15 * 60_000, 30_000 * 2 ** (n - 5)) : 0 });
  await new Promise((r) => setTimeout(r, 400));
  throw bad('Wrong password', 403);
}

/** Lock state of a trash item: its own lock, or a locked folder it was deleted from that still exists. */
async function trashRecord(base: string, id: string): Promise<LockInfo[]> {
  try {
    const j = JSON.parse(await fs.readFile(path.join(base, TRASH, TRASH_LOCKS, `${id}.json`), 'utf8'));
    return Array.isArray(j) ? j.filter((l) => l && typeof l.id === 'string' && typeof l.hash === 'string') : [];
  } catch { return []; }
}

/** All locks guarding a trash item: its own (if it is a locked folder) and the ones it was under when deleted. */
async function trashLocks(base: string, id: string): Promise<LockInfo[]> {
  const own = await readLock(path.join(base, TRASH, id));
  return [...(own ? [own] : []), ...(await trashRecord(base, id))];
}

async function trashLock(base: string, id: string, from: string, keys: Set<string>): Promise<{ lockedPath: string; name: string } | null> {
  if ((await trashLocks(base, id)).some((l) => !keys.has(l.id))) return { lockedPath: `trash:${id}`, name: path.posix.basename(from) };
  try { await need(path.posix.dirname(from) === '.' ? '' : relPath(path.posix.dirname(from)), keys); }
  catch (e) {
    const le = e as { locked?: string; lockedName?: string };
    if (le.locked) return { lockedPath: le.locked, name: le.lockedName ?? '' };
  }
  return null;
}

// ------------------------------------------------------------------ thumbnails

const KINDS: Record<string, string[]> = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico'],
  video: ['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi'],
  audio: ['mp3', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'flac'],
  pdf: ['pdf'],
};
const THUMBABLE = new Set(['image', 'video', 'pdf', 'text']);

function kindOf(name: string): string {
  const ext = path.extname(name).slice(1).toLowerCase();
  for (const k in KINDS) if (KINDS[k].includes(ext)) return k;
  if (TEXT.has(ext)) return 'text';
  return '';
}

function sign(s: string) {
  return crypto.createHmac('sha256', SIGN_KEY).update(s).digest('base64url').slice(0, 22);
}

function thumbUrl(rel: string, mtime: number, ttl = THUMB_TTL_S): string {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  return `/fx-thumb/${exp}/${sign(`${rel}\n${exp}`)}?p=${encodeURIComponent(rel)}&v=${Math.round(mtime)}`;
}

const haveTool: Record<string, Promise<boolean>> = {};
function tool(name: string): Promise<boolean> {
  return (haveTool[name] ??= new Promise((res) => {
    execFile(name, name === 'pdftoppm' ? ['-v'] : ['-version'], { timeout: 5000 }, (err) => res(!err || (err as { code?: unknown }).code !== 'ENOENT'));
  }));
}

function run(cmd: string, args: string[]) {
  return new Promise<void>((res, rej) => {
    execFile(cmd, args, { timeout: 30_000, maxBuffer: 1024 * 1024 }, (err) => (err ? rej(err) : res()));
  });
}

// At most two thumbnails render at once, so a folder of 500 photos doesn't swamp the CPU.
let thumbSlots = 2;
const thumbWait: (() => void)[] = [];
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (thumbSlots <= 0) await new Promise<void>((r) => thumbWait.push(r));
  thumbSlots--;
  try { return await fn(); } finally { thumbSlots++; thumbWait.shift()?.(); }
}

const thumbJobs = new Map<string, Promise<string | null>>();

/** Path of a cached thumbnail (made on first request), or null if this file can't have one. */
async function makeThumb(file: string, st: { size: number; mtimeMs: number }, kind: string): Promise<string | null> {
  const ext = path.extname(file).slice(1).toLowerCase();
  const alpha = kind === 'image' && ['png', 'gif', 'webp', 'ico', 'bmp', 'avif'].includes(ext);
  const key = crypto.createHash('sha1').update(`${file}|${st.mtimeMs}|${st.size}`).digest('hex');
  const out = path.join(THUMB_DIR, key.slice(0, 2), `${key}.${alpha ? 'png' : 'jpg'}`);
  if (await exists(out)) return out;
  if (await exists(`${out}.fail`)) return null;
  const pending = thumbJobs.get(out);
  if (pending) return pending;
  const job = limited(async () => {
    await fs.mkdir(path.dirname(out), { recursive: true });
    const tmp = `${out}.${crypto.randomBytes(4).toString('hex')}.tmp${alpha ? '.png' : '.jpg'}`;
    const scale = 'scale=w=480:h=480:force_original_aspect_ratio=decrease';
    try {
      if (kind === 'pdf') {
        if (!(await tool('pdftoppm'))) return null;
        const prefix = tmp.replace(/\.jpg$/, '');
        await run('pdftoppm', ['-f', '1', '-l', '1', '-singlefile', '-scale-to', '480', '-jpeg', '-jpegopt', 'quality=80', file, prefix]);
      } else {
        if (!(await tool('ffmpeg'))) return null;
        const common = ['-v', 'error', '-y'];
        const enc = ['-frames:v', '1', '-vf', scale, ...(alpha ? [] : ['-q:v', '4']), '-update', '1', tmp];
        if (kind === 'video') {
          await run('ffmpeg', [...common, '-ss', '1', '-i', file, ...enc]).catch(() => undefined);
          if (!(await exists(tmp)) || (await fs.stat(tmp)).size === 0) await run('ffmpeg', [...common, '-i', file, ...enc]);
        } else {
          await run('ffmpeg', [...common, '-i', file, ...enc]);
        }
      }
      if (!(await exists(tmp)) || (await fs.stat(tmp)).size === 0) throw new Error('no output');
      await fs.rename(tmp, out);
      return out;
    } catch {
      await fs.rm(tmp, { force: true });
      await fs.writeFile(`${out}.fail`, '').catch(() => undefined);
      return null;
    }
  });
  thumbJobs.set(out, job);
  try { return await job; } finally { thumbJobs.delete(out); }
}

async function disk() {
  try {
    const s = await fs.statfs(await root());
    return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
  } catch { return null; }
}

// ------------------------------------------------------------------ trash naming

/** Trash entries are "<ms>~<base64url(original relative path)>", so restore needs no index file. */
function trashId(rel: string): string {
  const id = `${Date.now()}~${Buffer.from(rel).toString('base64url')}`;
  return Buffer.byteLength(id) <= 250 ? id : `${Date.now()}~~${path.basename(rel).slice(0, 200)}`;
}

function parseTrashId(id: string): { deleted: number; from: string } | null {
  const m = /^(\d+)~(~?)(.+)$/.exec(id);
  if (!m) return null;
  const from = m[2] ? m[3] : Buffer.from(m[3], 'base64url').toString();
  return { deleted: Number(m[1]), from };
}

function trashPath(base: string, id: unknown): string {
  if (typeof id !== 'string' || !parseTrashId(id) || /[/\\\0]/.test(id)) throw bad('Unknown trash item', 404);
  return path.join(base, TRASH, id);
}

// ------------------------------------------------------------------ download tickets

const tickets = new Map<string, { file: string; expires: number }>();

function newTicket(file: string): string {
  const now = Date.now();
  for (const [k, v] of tickets) if (v.expires < now) tickets.delete(k);
  const t = crypto.randomBytes(24).toString('base64url');
  tickets.set(t, { file, expires: now + TICKET_TTL_MS });
  return t;
}

const TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac',
  pdf: 'application/pdf',
};
const TEXT = new Set(['txt', 'md', 'log', 'json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'csv', 'tsv', 'xml', 'html', 'css',
  'js', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'sh', 'zsh', 'bash', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'rb', 'php', 'sql', 'lua', 'service', 'srt']);

function contentType(name: string): string {
  const ext = path.extname(name).slice(1).toLowerCase();
  if (TYPES[ext]) return TYPES[ext];
  if (TEXT.has(ext) || !ext) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

async function sendFile(reply: FastifyReply, file: string, inline: boolean, range: string | undefined) {
  const st = await fs.stat(file).catch(() => null);
  if (!st || !st.isFile()) return reply.code(404).type('text/plain').send('File not found');
  const name = path.basename(file);
  const type = inline ? contentType(name) : 'application/octet-stream';
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  reply.header('Content-Type', type);
  reply.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`);
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Cache-Control', 'private, no-store');
  reply.header('Accept-Ranges', 'bytes');
  // Uploaded files are untrusted: never let one run script on deckhand's origin. (Chrome's PDF viewer needs no sandbox.)
  if (type !== 'application/pdf') reply.header('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");

  let start = 0;
  let end = st.size - 1;
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (m && (m[1] || m[2]) && st.size > 0) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), st.size - 1); }
    else { start = Math.max(0, st.size - Number(m[2])); }
    if (start > end || start >= st.size) {
      return reply.code(416).header('Content-Range', `bytes */${st.size}`).send();
    }
    reply.code(206).header('Content-Range', `bytes ${start}-${end}/${st.size}`);
  }
  reply.header('Content-Length', String(st.size ? end - start + 1 : 0));
  if (!st.size) return reply.send('');
  return reply.send(createReadStream(file, { start, end }));
}

// ------------------------------------------------------------------ peek (archive contents, file type)

type ArchiveEntry = { name: string; size: number; dir: boolean; mtime: number | null; encrypted?: boolean };
const PEEK_MAX_ENTRIES = 20_000;

/** Zip listing from the central directory: reads only the end of the file, extracts nothing. */
async function listZip(file: string): Promise<{ entries: ArchiveEntry[]; truncated: boolean }> {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 65_557 + 20);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw bad('This does not look like a zip file (or it is damaged).', 422);
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOff = tail.readUInt32LE(eocd + 16);
    // Zip64: the real numbers live in the zip64 end record, found through its locator.
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
      const loc = eocd - 20;
      if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) {
        const recOff = Number(tail.readBigUInt64LE(loc + 8));
        const rec = Buffer.alloc(56);
        await fh.read(rec, 0, 56, recOff);
        if (rec.readUInt32LE(0) === 0x06064b50) {
          count = Number(rec.readBigUInt64LE(32));
          cdSize = Number(rec.readBigUInt64LE(40));
          cdOff = Number(rec.readBigUInt64LE(48));
        }
      }
    }
    if (cdSize > 256 * 1024 * 1024) throw bad('This zip has too many entries to list here.', 422);
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOff);
    const entries: ArchiveEntry[] = [];
    let p = 0;
    for (let n = 0; n < count && p + 46 <= cd.length; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) break;
      const flags = cd.readUInt16LE(p + 8);
      const time = cd.readUInt16LE(p + 12);
      const date = cd.readUInt16LE(p + 14);
      let usize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const nameBuf = cd.subarray(p + 46, p + 46 + nameLen);
      // Bit 11: UTF-8 names. Older zips use the DOS code page; latin1 is close enough to show.
      const name = nameBuf.toString(flags & 0x800 ? 'utf8' : 'latin1');
      if (usize === 0xffffffff) {
        const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
        for (let q = 0; q + 4 <= extra.length;) {
          const id = extra.readUInt16LE(q); const len = extra.readUInt16LE(q + 2);
          if (id === 0x0001 && len >= 8) { usize = Number(extra.readBigUInt64LE(q + 4)); break; }
          q += 4 + len;
        }
      }
      const mtime = date ? new Date(((date >> 9) & 0x7f) + 1980, ((date >> 5) & 0xf) - 1, date & 0x1f, (time >> 11) & 0x1f, (time >> 5) & 0x3f, (time & 0x1f) * 2).getTime() : null;
      if (entries.length < PEEK_MAX_ENTRIES) {
        entries.push({ name: name.replace(/\\/g, '/'), size: usize, dir: name.endsWith('/'), mtime, ...(flags & 1 ? { encrypted: true } : {}) });
      }
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { entries, truncated: count > PEEK_MAX_ENTRIES };
  } finally {
    await fh.close();
  }
}

function runOut(cmd: string, args: string[], timeout = 20_000): Promise<string> {
  return new Promise((res, rej) => {
    execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (err, out, errOut) => {
      if (err) rej(Object.assign(err, { stderr: String(errOut || '') }));
      else res(out);
    });
  });
}

/** tar, tar.gz, tgz, tar.xz, tar.bz2, tar.zst: GNU tar detects the compression itself. */
async function listTar(file: string): Promise<{ entries: ArchiveEntry[]; truncated: boolean }> {
  const out = await runOut('tar', ['--list', '--verbose', '--full-time', '--quoting-style=literal', '-f', file]);
  const entries: ArchiveEntry[] = [];
  let total = 0;
  for (const line of out.split('\n')) {
    // -rw-r--r-- user/group  1234 2026-12-01 10:00:00 path/to/file
    const m = /^(\S)\S*\s+\S+\s+(\d+)\s+(\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?)\s+(.*)$/.exec(line);
    if (!m) continue;
    total++;
    if (entries.length >= PEEK_MAX_ENTRIES) continue;
    let name = m[4];
    if (m[1] === 'l') name = name.replace(/ -> .*$/, '');
    if (m[1] === 'h') name = name.replace(/ link to .*$/, '');
    const dir = m[1] === 'd';
    entries.push({ name: dir && !name.endsWith('/') ? `${name}/` : name, size: Number(m[2]), dir, mtime: Date.parse(m[3].replace(' ', 'T')) || null });
  }
  return { entries, truncated: total > PEEK_MAX_ENTRIES };
}

/** 7z / rar need an extra tool; bsdtar (libarchive-tools) or 7-Zip both work. */
async function listOther(file: string): Promise<{ entries: ArchiveEntry[]; truncated: boolean } | null> {
  for (const bin of ['7z', '7zz']) {
    let out: string;
    try { out = await runOut(bin, ['l', '-slt', '-ba', file]); } catch (e) {
      if ((e as { code?: unknown }).code === 'ENOENT') continue;
      throw bad(`${bin} couldn't read it: ${String((e as { stderr?: string }).stderr || (e as Error).message).trim().split('\n').pop()}`, 422);
    }
    const entries: ArchiveEntry[] = [];
    for (const block of out.split(/\n\s*\n/)) {
      const f: Record<string, string> = {};
      for (const l of block.split('\n')) { const i = l.indexOf(' = '); if (i > 0) f[l.slice(0, i)] = l.slice(i + 3); }
      if (!f.Path) continue;
      const dir = f.Folder === '+' || (f.Attributes ?? '').startsWith('D');
      entries.push({ name: dir ? `${f.Path}/` : f.Path, size: Number(f.Size) || 0, dir, mtime: f.Modified ? Date.parse(f.Modified.replace(' ', 'T')) || null : null, ...(f.Encrypted === '+' ? { encrypted: true } : {}) });
      if (entries.length >= PEEK_MAX_ENTRIES) break;
    }
    return { entries, truncated: entries.length >= PEEK_MAX_ENTRIES };
  }
  try {
    const out = await runOut('bsdtar', ['-tvf', file]);
    const entries: ArchiveEntry[] = [];
    for (const line of out.split('\n')) {
      const m = /^(\S)\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\w+\s+\d+\s+[\d:]+\s+(.*)$/.exec(line);
      if (!m) continue;
      const dir = m[1] === 'd';
      entries.push({ name: dir && !m[3].endsWith('/') ? `${m[3]}/` : m[3], size: Number(m[2]), dir, mtime: null });
      if (entries.length >= PEEK_MAX_ENTRIES) break;
    }
    return { entries, truncated: entries.length >= PEEK_MAX_ENTRIES };
  } catch (e) {
    if ((e as { code?: unknown }).code === 'ENOENT') return null;
    throw bad(`Couldn't read this archive: ${String((e as { stderr?: string }).stderr || '').trim().split('\n').pop() || (e as Error).message}`, 422);
  }
}

const TAR_LIKE = /\.(tar|tgz|tbz2?|txz|tzst|tar\.(gz|bz2|xz|zst|lz|lzma|z))$/i;
const SINGLE_COMPRESSED = /\.(gz|bz2|xz|zst|lz|lzma)$/i;

async function describeFile(file: string): Promise<string | null> {
  try { return (await runOut('file', ['-b', '--', file], 5000)).trim().split('\n')[0].slice(0, 200) || null; } catch { return null; }
}

/** Is the start of the file readable text? No NUL bytes and valid UTF-8 (allowing a cut-off last character). */
async function looksLikeText(file: string): Promise<boolean> {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, 8192, 0);
    if (!bytesRead) return true;
    const b = buf.subarray(0, bytesRead);
    if (b.includes(0)) return false;
    try { new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, Math.max(0, bytesRead - 4))); return true; } catch { return false; }
  } finally {
    await fh.close();
  }
}

async function peekFile(file: string) {
  const name = path.basename(file);
  const st = await fs.stat(file);
  const lower = name.toLowerCase();
  const ext = path.extname(lower).slice(1);
  const base = { name, size: st.size, mtime: st.mtimeMs };

  let listing: { entries: ArchiveEntry[]; truncated: boolean } | null = null;
  let format = '';
  try {
    if (['zip', 'jar', 'war', 'apk', 'epub', 'whl'].includes(ext)) { format = 'zip'; listing = await listZip(file); }
    else if (TAR_LIKE.test(lower)) { format = 'tar'; listing = await listTar(file); }
    else if (['7z', 'rar'].includes(ext)) {
      format = ext;
      listing = await listOther(file);
      if (!listing) {
        return { ...base, kind: 'archive', format, entries: [], truncated: false,
          note: `Listing .${ext} files needs 7-Zip on the server: sudo apt install 7zip (or p7zip-full).` };
      }
    } else if (SINGLE_COMPRESSED.test(lower)) {
      // foo.log.gz: one compressed file, not an archive.
      const inner = name.replace(SINGLE_COMPRESSED, '');
      return { ...base, kind: 'archive', format: ext, single: inner, entries: [{ name: inner, size: -1, dir: false, mtime: null }], truncated: false };
    }
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode) throw e;
    const msg = String((e as { stderr?: string }).stderr || (e as Error).message).trim().split('\n').filter(Boolean).pop();
    throw bad(`Couldn't read this archive: ${msg ?? 'unknown error'}`, 422);
  }
  if (listing) {
    const files = listing.entries.filter((x) => !x.dir);
    return {
      ...base, kind: 'archive', format, entries: listing.entries, truncated: listing.truncated,
      files: files.length, unpacked: files.reduce((n, x) => n + Math.max(0, x.size), 0),
      encrypted: listing.entries.some((x) => x.encrypted),
    };
  }

  if (await looksLikeText(file)) return { ...base, kind: 'text' };
  return { ...base, kind: 'binary', type: await describeFile(file) };
}

// ------------------------------------------------------------------ routes

type Req = { headers: Record<string, unknown>; query: unknown; body: unknown };

/** Personal file storage. /api/files/* is protected by the panel token like every /api route; /dl/* by tickets. */
export function registerFilesRoutes(app: FastifyInstance) {
  // Own scope, so a locked folder can answer with { error, locked, lockedName } for the page to prompt for the password.
  app.register(async (api) => {
    api.setErrorHandler((err: Error & { statusCode?: number; locked?: string; lockedName?: string }, _req, reply) => {
      const body: Record<string, unknown> = { error: err.message || 'Internal error' };
      if (err.locked !== undefined) { body.locked = err.locked; body.lockedName = err.lockedName; }
      reply.code(err.statusCode ?? 500).send(body);
    });
    registerRoutes(api);
  });
}

function registerRoutes(app: FastifyInstance) {
  app.get('/api/files/list', async (req) => {
    const keys = keysOf(req);
    const rel = relPath((req.query as { path?: unknown }).path);
    const locks = await need(rel, keys);
    const dir = await abs(rel);
    const st = await fs.stat(dir).catch(() => null);
    if (!st) throw bad('Folder not found', 404);
    if (!st.isDirectory()) throw bad('Not a folder');
    const ttl = locks.length ? UNLOCK_IDLE_MS / 1000 : THUMB_TTL_S;
    const entries = await listDir(dir, (n) => (rel === '' && n === TRASH) || UPLOAD_TMP.test(n), rel, keys, ttl);
    return { path: rel, root: ROOT, host: os.hostname(), entries, locks, disk: await disk() };
  });

  app.post('/api/files/mkdir', async (req) => {
    const keys = keysOf(req);
    const b = (req.body ?? {}) as { path?: unknown; name?: unknown };
    const parentRel = relPath(b.path);
    await need(parentRel, keys);
    const dir = await abs(parentRel);
    const name = validName(b.name);
    const target = await abs(path.posix.join(parentRel, name));
    if (await exists(target)) throw bad(`"${name}" already exists`, 409);
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(target);
    return { ok: true, name };
  });

  app.post('/api/files/rename', async (req) => {
    const keys = keysOf(req);
    const b = (req.body ?? {}) as { path?: unknown; name?: unknown };
    const rel = relPath(b.path);
    if (!rel) throw bad('Cannot rename the root folder');
    await need(rel, keys);
    const from = await abs(rel);
    const name = validName(b.name);
    const to = await abs(path.posix.join(path.posix.dirname(rel), name));
    if (!(await exists(from))) throw bad('Not found', 404);
    if (from !== to && (await exists(to)) && from.toLowerCase() !== to.toLowerCase()) throw bad(`"${name}" already exists`, 409);
    await fs.rename(from, to);
    return { ok: true, name };
  });

  app.post('/api/files/move', async (req) => {
    const keys = keysOf(req);
    const b = (req.body ?? {}) as { paths?: unknown; to?: unknown };
    if (!Array.isArray(b.paths) || !b.paths.length || b.paths.length > 1000) throw bad('paths (array) is required');
    const destRel = relPath(b.to);
    await need(destRel, keys);
    const dest = await abs(destRel);
    const st = await fs.stat(dest).catch(() => null);
    if (!st?.isDirectory()) throw bad('Destination folder not found', 404);
    const rels = b.paths.map((p) => relPath(p)).filter(Boolean);
    for (const rel of rels) {
      await need(rel, keys);
      if (destRel === rel || destRel.startsWith(rel + '/')) throw bad(`Can't move "${rel}" into itself`);
    }
    const moved: string[] = [];
    for (const rel of rels) {
      const from = await abs(rel);
      if (path.dirname(from) === dest) continue;
      const name = await freeName(dest, path.basename(from));
      await fs.rename(from, path.join(dest, name));
      moved.push(name);
    }
    return { ok: true, moved };
  });

  app.post('/api/files/delete', async (req) => {
    const keys = keysOf(req);
    const b = (req.body ?? {}) as { paths?: unknown };
    if (!Array.isArray(b.paths) || !b.paths.length || b.paths.length > 1000) throw bad('paths (array) is required');
    const base = await root();
    const rels = b.paths.map((p) => relPath(p));
    for (const rel of rels) {
      if (!rel) throw bad('Cannot delete the root folder');
      await need(rel, keys);
    }
    const ids: string[] = [];
    for (const rel of rels) {
      const from = await abs(rel);
      if (!(await exists(from))) continue;
      let id = trashId(rel);
      while (await exists(path.join(base, TRASH, id))) id = `${Number(id.split('~')[0]) + 1}~${id.split('~').slice(1).join('~')}`;
      // Remember the locked folders above it, so it stays locked in the trash even if those folders go away.
      const above: LockInfo[] = [];
      for (const l of await need(rel, keys)) {
        if (l.path === rel) continue;
        const info = await readLock(path.join(base, l.path));
        if (info) above.push(info);
      }
      if (above.length) {
        await fs.mkdir(path.join(base, TRASH, TRASH_LOCKS), { recursive: true, mode: 0o700 });
        await fs.writeFile(path.join(base, TRASH, TRASH_LOCKS, `${id}.json`), JSON.stringify(above), { mode: 0o600 });
      }
      await fs.rename(from, path.join(base, TRASH, id));
      ids.push(id);
    }
    return { ok: true, trashed: ids.length, ids };
  });

  app.get('/api/files/trash', async (req) => {
    const keys = keysOf(req);
    const base = await root();
    const raw = (await listDir(path.join(base, TRASH), (n) => n === TRASH_LOCKS, null, keys))
      .map((e) => ({ ...e, id: e.name, ...(parseTrashId(e.name) ?? { deleted: e.mtime, from: e.name }) }));
    const items = [];
    for (const e of raw) {
      const lk = await trashLock(base, e.id, e.from, keys);
      // Locked items keep their secrets: no name, no original location, no size.
      if (lk) items.push({ id: e.id, name: 'Locked item', type: e.type, size: 0, mtime: e.deleted, deleted: e.deleted, from: '', locked: true, open: false, lockedPath: lk.lockedPath });
      else items.push({ ...e, name: path.posix.basename(e.from) });
    }
    items.sort((a, b) => b.deleted - a.deleted);
    return { items, disk: await disk() };
  });

  const trashNeed = async (base: string, id: string, keys: Set<string>) => {
    const info = parseTrashId(id);
    const lk = await trashLock(base, id, info?.from ?? id, keys);
    if (lk) throw lockedError(lk.lockedPath, lk.name);
  };

  app.post('/api/files/trash/restore', async (req) => {
    const keys = keysOf(req);
    const base = await root();
    const id = (req.body as { id?: unknown } | undefined)?.id;
    const src = trashPath(base, id);
    if (!(await exists(src))) throw bad('Already gone from the trash', 404);
    await trashNeed(base, id as string, keys);
    const info = parseTrashId(id as string)!;
    let parentRel = '';
    try { parentRel = relPath(path.posix.dirname(info.from)); } catch { parentRel = ''; }
    const parent = await abs(parentRel);
    const record = await trashRecord(base, id as string);
    if (record.length && !(await exists(parent))) throw bad('This came from a locked folder that is gone. Restore that folder first.', 409);
    await need(parentRel, keys);
    await fs.mkdir(parent, { recursive: true });
    const name = await freeName(parent, validName(path.posix.basename(info.from)));
    await fs.rename(src, path.join(parent, name));
    await fs.rm(path.join(base, TRASH, TRASH_LOCKS, `${id}.json`), { force: true });
    return { ok: true, path: path.posix.join(parentRel, name) };
  });

  /** Deleting forever needs every lock involved unlocked; "Empty trash" skips locked items. */
  app.post('/api/files/trash/purge', async (req) => {
    const keys = keysOf(req);
    const base = await root();
    const id = (req.body as { id?: unknown } | undefined)?.id;
    const allOpen = async (tid: string) => {
      try { await trashNeed(base, tid, keys); } catch { return false; }
      return (await locksInside(path.join(base, TRASH, tid))).every((l) => keys.has(l.id));
    };
    if (id === 'all') {
      const dir = path.join(base, TRASH);
      let kept = 0;
      for (const n of await fs.readdir(dir)) {
        if (n === TRASH_LOCKS) continue;
        if (parseTrashId(n) && !(await allOpen(n))) { kept++; continue; }
        await fs.rm(path.join(dir, n), { recursive: true, force: true });
        await fs.rm(path.join(dir, TRASH_LOCKS, `${n}.json`), { force: true });
      }
      return { ok: true, kept };
    }
    const p = trashPath(base, id);
    await trashNeed(base, id as string, keys);
    if (!(await allOpen(id as string))) throw bad('This item contains a locked folder. Restore it and unlock that folder first.', 423);
    await fs.rm(p, { recursive: true, force: true });
    await fs.rm(path.join(base, TRASH, TRASH_LOCKS, `${id}.json`), { force: true });
    return { ok: true };
  });

  /** Search names across the whole drive (locked folders are listed but not searched inside). */
  app.get('/api/files/search', async (req) => {
    const keys = keysOf(req);
    const q = String((req.query as { q?: unknown }).q ?? '').trim().toLowerCase();
    if (!q) return { results: [], capped: false };
    const base = await root();
    const results: Entry[] = [];
    const capped = await walk(keys, async (rel, name, _isDir, info) => {
      if (!name.toLowerCase().includes(q)) return;
      try {
        const st = await fs.stat(path.join(base, rel));
        const e = entryFor(name, st, rel, info.underLock ? UNLOCK_IDLE_MS / 1000 : THUMB_TTL_S);
        if (info.locked) { e.locked = true; e.open = info.open; if (info.open) e.lockId = info.lockId; }
        results.push({ ...e, dir: path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel) });
      } catch { /* skip */ }
      if (results.length >= 300) return false;
    });
    return { results, capped: capped || results.length >= 300 };
  });

  /** Most recently changed files anywhere in the drive (outside locked folders unless unlocked). */
  app.get('/api/files/recent', async (req) => {
    const keys = keysOf(req);
    const base = await root();
    const found: Entry[] = [];
    const capped = await walk(keys, async (rel, name, isDir, info) => {
      if (isDir) return;
      try {
        const st = await fs.stat(path.join(base, rel));
        found.push({ ...entryFor(name, st, rel, info.underLock ? UNLOCK_IDLE_MS / 1000 : THUMB_TTL_S), dir: path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel) });
      } catch { /* skip */ }
    });
    found.sort((a, b) => b.mtime - a.mtime);
    return { results: found.slice(0, 80), capped };
  });

  // ---------------------------------------------------------------- lock management

  app.post('/api/files/lock', async (req) => {
    const keys = keysOf(req);
    const b = (req.body ?? {}) as { path?: unknown; password?: unknown };
    const rel = relPath(b.path);
    if (!rel) throw bad('The top folder cannot be locked');
    await need(rel, keys);
    const dir = await abs(rel);
    const st = await fs.stat(dir).catch(() => null);
    if (!st?.isDirectory()) throw bad('Only folders can be locked');
    if (await readLock(dir)) throw bad('This folder is already locked', 409);
    if (typeof b.password !== 'string' || b.password.length < 4 || b.password.length > 200) throw bad('Use a password of at least 4 characters');
    const salt = crypto.randomBytes(16).toString('base64');
    const lock: LockInfo = { v: 1, id: crypto.randomUUID(), salt, hash: (await scrypt(b.password, salt)).toString('base64'), created: Date.now() };
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify(lock), { flag: 'wx', mode: 0o600 });
    return { ok: true, ...newUnlock(lock.id), id: lock.id };
  });

  /** path: a folder ("a/b") or a trashed locked folder ("trash:<id>"). */
  const lockAt = async (p: unknown, keys: Set<string>) => {
    const base = await root();
    if (typeof p === 'string' && p.startsWith('trash:')) {
      const dir = trashPath(base, p.slice(6));
      const lock = (await trashLocks(base, p.slice(6))).find((l) => !keys.has(l.id));
      if (!lock) throw bad('That item is not locked', 404);
      return { lock, dir };
    }
    const dir = await abs(relPath(p));
    const lock = await readLock(dir);
    if (!lock) throw bad('That folder is not locked', 404);
    return { lock, dir };
  };

  app.post('/api/files/unlock', async (req) => {
    const b = (req.body ?? {}) as { path?: unknown; password?: unknown };
    const { lock } = await lockAt(b.path, keysOf(req));
    await checkPassword(lock, b.password);
    return { ok: true, ...newUnlock(lock.id), id: lock.id };
  });

  /** Forget unlock tokens now ("Lock now"). */
  app.post('/api/files/relock', async (req) => {
    const t = (req.body as { tokens?: unknown } | undefined)?.tokens;
    if (Array.isArray(t)) for (const x of t) if (typeof x === 'string') unlocks.delete(x);
    return { ok: true };
  });

  app.post('/api/files/lock/remove', async (req) => {
    const keys = keysOf(req);
    const b = (req.body ?? {}) as { path?: unknown; password?: unknown };
    const rel = relPath(b.path);
    const { lock, dir } = await lockAt(rel, new Set());
    const segs = rel.split('/');
    await need(segs.slice(0, -1).join('/'), keys); // folders above must be open
    await checkPassword(lock, b.password);
    await fs.rm(path.join(dir, LOCK_FILE), { force: true });
    for (const [k, v] of unlocks) if (v.id === lock.id) unlocks.delete(k);
    return { ok: true };
  });

  app.post('/api/files/lock/change', async (req) => {
    const keys = keysOf(req);
    const b = (req.body ?? {}) as { path?: unknown; password?: unknown; newPassword?: unknown };
    const rel = relPath(b.path);
    const { lock, dir } = await lockAt(rel, new Set());
    await need(rel.split('/').slice(0, -1).join('/'), keys);
    await checkPassword(lock, b.password);
    if (typeof b.newPassword !== 'string' || b.newPassword.length < 4 || b.newPassword.length > 200) throw bad('Use a password of at least 4 characters');
    const salt = crypto.randomBytes(16).toString('base64');
    const next: LockInfo = { ...lock, salt, hash: (await scrypt(b.newPassword, salt)).toString('base64') };
    const tmp = path.join(dir, `${LOCK_FILE}.${crypto.randomBytes(4).toString('hex')}`);
    await fs.writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
    await fs.rename(tmp, path.join(dir, LOCK_FILE));
    return { ok: true };
  });

  // ---------------------------------------------------------------- file bytes

  /** Thumbnails: signed links from the listing, so <img> tags work without the panel token. */
  app.get('/fx-thumb/:exp/:sig', async (req, reply) => {
    const { exp, sig } = req.params as { exp: string; sig: string };
    const p = String((req.query as { p?: unknown }).p ?? '');
    const sigOk = sig.length === 22 && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(`${p}\n${exp}`)));
    if (!sigOk || Number(exp) < Date.now() / 1000) return reply.code(403).type('text/plain').send('Expired');
    const file = await abs(relPath(p));
    const st = await fs.stat(file).catch(() => null);
    if (!st?.isFile()) return reply.code(404).send();
    const kind = kindOf(file);
    reply.header('Cache-Control', 'private, max-age=1800');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    if (kind === 'text') {
      const fh = await fs.open(file, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, 2048));
        await fh.read(buf, 0, buf.length, 0);
        return reply.type('text/plain; charset=utf-8').send(buf.toString('utf8'));
      } finally { await fh.close(); }
    }
    const ext = path.extname(file).slice(1).toLowerCase();
    if (kind === 'image' && ext === 'svg') return reply.type('image/svg+xml').send(createReadStream(file));
    const thumb = THUMBABLE.has(kind) ? await makeThumb(file, st, kind) : null;
    if (thumb) return reply.type(thumb.endsWith('.png') ? 'image/png' : 'image/jpeg').send(createReadStream(thumb));
    // No ffmpeg: small pictures are sent as-is and the browser scales them.
    if (kind === 'image' && st.size <= 15 * 1024 * 1024) return reply.type(TYPES[ext] ?? 'application/octet-stream').send(createReadStream(file));
    return reply.code(404).send();
  });

  /** What's inside an archive, or what kind of file this is, for the preview window. Read-only. */
  app.get('/api/files/peek', async (req) => {
    const keys = keysOf(req);
    const rel = relPath((req.query as { path?: unknown } | undefined)?.path);
    await need(rel, keys);
    const file = await abs(rel);
    const st = await fs.stat(file).catch(() => null);
    if (!st?.isFile()) throw bad('File not found', 404);
    return peekFile(file);
  });

  /** Short-lived link for downloading or previewing one file. */
  app.post('/api/files/ticket', async (req) => {
    const keys = keysOf(req);
    const rel = relPath((req.body as { path?: unknown } | undefined)?.path);
    await need(rel, keys);
    const file = await abs(rel);
    const st = await fs.stat(file).catch(() => null);
    if (!st?.isFile()) throw bad('File not found', 404);
    return { url: `/dl/${newTicket(file)}/${encodeURIComponent(path.basename(file))}` };
  });

  app.get('/dl/:ticket/:name', async (req, reply) => {
    const { ticket } = req.params as { ticket: string };
    const t = tickets.get(ticket);
    if (!t || t.expires < Date.now()) return reply.code(410).type('text/plain').send('This link has expired. Open the file again from deckhand.');
    const inline = (req.query as { inline?: string }).inline === '1';
    return sendFile(reply, t.file, inline, req.headers.range);
  });

  // Uploads stream straight to disk, so they get their own scope with a pass-through body parser
  // (the panel's 1 MB JSON limit doesn't apply here).
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, _payload, done) => done(null));

    scope.put('/api/files/upload', async (req) => {
      const keys = keysOf(req as unknown as Req);
      const q = req.query as { dir?: unknown; name?: unknown };
      const dirRel = relPath(q.dir);
      const name = validName(q.name);
      await need(dirRel, keys);
      const dir = await abs(dirRel);
      await fs.mkdir(dir, { recursive: true });
      await abs(dirRel); // re-check now that it exists

      const len = Number(req.headers['content-length'] ?? 0);
      const d = await disk();
      if (d && len && len > d.freeBytes - 512 * 1024 * 1024) throw bad('Not enough free disk space for this file', 507);

      const tmp = path.join(dir, `.${name.slice(0, 200)}.uploading-${crypto.randomBytes(4).toString('hex')}`);
      try {
        await pipeline(req.raw, createWriteStream(tmp, { flags: 'wx' }));
        if (len) {
          const st = await fs.stat(tmp);
          if (st.size !== len) throw bad('Upload was cut off', 400);
        }
        const finalName = await freeName(dir, name);
        await fs.rename(tmp, path.join(dir, finalName));
        return { ok: true, name: finalName, path: path.posix.join(dirRel, finalName) };
      } catch (e) {
        await fs.rm(tmp, { force: true });
        throw e;
      }
    });
  });
}
