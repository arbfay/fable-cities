/**
 * Save-game storage in localStorage (≈5 MiB per site). Pure storage — no game logic — so the start
 * screen can list saves before any game module has loaded.
 *
 *   fable.saves.v1        index: [{ id, kind, name, seed, cityId, savedAt, gameDate, population, money, bytes }]
 *   fable.save.<id>       "gz:<base64 gzip JSON>" (normal saves) or "json:<JSON>" (written while the page closes)
 *   fable.thumb.<id>      small JPEG data URL for the load screen
 *
 * One autosave slot (id "autosave") plus up to MAX_MANUAL saves, one per city.
 */
const INDEX_KEY = 'fable.saves.v1';
const DATA_PREFIX = 'fable.save.';
const THUMB_PREFIX = 'fable.thumb.';
export const AUTOSAVE_ID = 'autosave';
export const MAX_MANUAL = 10;
export const SAVE_FORMAT = 1;

export class SaveStorageError extends Error {
  constructor(message, { quota = false } = {}) { super(message); this.name = 'SaveStorageError'; this.quota = quota; }
}

function storage() {
  try { return window.localStorage; } catch { return null; }
}

const isQuota = (err) => err && (err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014 || /quota/i.test(err.message || ''));

function readIndex() {
  const ls = storage();
  if (!ls) return [];
  try {
    const list = JSON.parse(ls.getItem(INDEX_KEY) || '[]');
    return Array.isArray(list) ? list.filter((m) => m && m.id) : [];
  } catch { return []; }
}

function writeIndex(list) {
  storage().setItem(INDEX_KEY, JSON.stringify(list));
}

/** All saves, newest first. */
export function listSaves() {
  return readIndex().sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
}

export function latestSave() { return listSaves()[0] || null; }

export function getSaveMeta(id) { return readIndex().find((m) => m.id === id) || null; }

export function manualSaveCount() { return readIndex().filter((m) => m.kind !== 'auto').length; }

export function readThumb(id) {
  try { return storage()?.getItem(THUMB_PREFIX + id) || null; } catch { return null; }
}

export function storageAvailable() {
  const ls = storage();
  if (!ls) return false;
  try { ls.setItem('fable.probe', '1'); ls.removeItem('fable.probe'); return true; } catch { return false; }
}

/** Characters used by save games (localStorage counts characters, roughly 5 M allowed per site). */
export function saveStorageUsed() {
  const ls = storage();
  if (!ls) return 0;
  let n = 0;
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i);
    if (k && k.startsWith('fable.sav') || k && k.startsWith(THUMB_PREFIX)) n += k.length + (ls.getItem(k) || '').length;
  }
  return n;
}

// ---------------------------------------------------------------------------- encoding

function bytesToBase64(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(s);
}

function base64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function pipe(bytes, stream) {
  const res = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await res.arrayBuffer());
}

const canGzip = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

export async function encodeSnapshot(snapshot) {
  const json = JSON.stringify(snapshot);
  if (!canGzip()) return 'json:' + json;
  const gz = await pipe(new TextEncoder().encode(json), new CompressionStream('gzip'));
  return 'gz:' + bytesToBase64(gz);
}

export async function decodeSnapshot(text) {
  if (!text) return null;
  if (text.startsWith('json:')) return JSON.parse(text.slice(5));
  if (text.startsWith('gz:')) {
    const raw = await pipe(base64ToBytes(text.slice(3)), new DecompressionStream('gzip'));
    return JSON.parse(new TextDecoder().decode(raw));
  }
  throw new Error('unrecognised save data');
}

// ---------------------------------------------------------------------------- read / write

export async function readSave(id) {
  const ls = storage();
  if (!ls) throw new SaveStorageError('This browser does not allow the game to store data.');
  const text = ls.getItem(DATA_PREFIX + id);
  if (!text) throw new SaveStorageError('That save no longer exists.');
  return decodeSnapshot(text);
}

/**
 * Store an encoded snapshot. `meta` lands in the index; `thumb` (data URL) is optional and dropped
 * first if space runs out. Throws SaveStorageError on a full or unavailable storage.
 */
export function writeEncoded(id, meta, text, thumb = null) {
  const ls = storage();
  if (!ls) throw new SaveStorageError('This browser does not allow the game to store data.');
  const index = readIndex().filter((m) => m.id !== id);
  const entry = { ...meta, id, bytes: text.length };
  try {
    ls.setItem(DATA_PREFIX + id, text);
    writeIndex([entry, ...index]);
  } catch (err) {
    if (!getSaveMeta(id)) { try { ls.removeItem(DATA_PREFIX + id); } catch { /* ignore */ } }
    throw new SaveStorageError(isQuota(err) ? 'Browser storage is full. Delete an old save from the start screen.' : `Could not save: ${err.message}`, { quota: isQuota(err) });
  }
  if (thumb) {
    try { ls.setItem(THUMB_PREFIX + id, thumb); } catch { try { ls.removeItem(THUMB_PREFIX + id); } catch { /* ignore */ } }
  }
  return entry;
}

export async function writeSave(id, meta, snapshot, thumb = null) {
  return writeEncoded(id, meta, await encodeSnapshot(snapshot), thumb);
}

/** Synchronous, uncompressed write — for the moment the page is closing and async work may not finish. */
export function writeSaveSync(id, meta, snapshot) {
  return writeEncoded(id, meta, 'json:' + JSON.stringify(snapshot));
}

export function deleteSave(id) {
  const ls = storage();
  if (!ls) return;
  try {
    ls.removeItem(DATA_PREFIX + id);
    ls.removeItem(THUMB_PREFIX + id);
    writeIndex(readIndex().filter((m) => m.id !== id));
  } catch { /* ignore */ }
}
