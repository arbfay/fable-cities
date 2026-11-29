/**
 * save module — save games in localStorage.
 *
 *   world.save.api
 *     save()            save the current city to its own slot (one manual slot per city, max 10)
 *     autosave(sync?)   write the single autosave slot (sync = uncompressed, for the page closing)
 *     load(id)          restore a save into this world (the world must have been built from its seed)
 *     snapshot()        the save object for the current city (no storage)
 *     list() / remove(id) / cityId
 *
 * Restoring is done in dependency order: terrain edits (the graded ground itself, on top of the seed
 * terrain) → clock → roads (saved heights, no re-grading) → service buildings (saved pads) → zones
 * (lots rebuilt from the roads) → buildings (matched to lots by geometry key, saved ground height) →
 * economy, occupancy and milestones → camera and weather. Nothing edits the terrain while loading, so
 * the ground comes back exactly as saved (to 2 cm) and save → load → save is stable.
 *
 * Autosave: every AUTOSAVE_DAYS game days, and when the tab is hidden or the page closes.
 * Ctrl/Cmd+S saves. Storage: src/shared/saveStore.js.
 */
import {
  AUTOSAVE_ID, MAX_MANUAL, SAVE_FORMAT, SaveStorageError,
  listSaves, getSaveMeta, manualSaveCount, readSave, writeSave, writeSaveSync, deleteSave, storageAvailable,
} from '../../shared/saveStore.js';

export const name = 'save';

const AUTOSAVE_DAYS = 7;
const THUMB_W = 240, THUMB_H = 135;

let ctx = null;
let cityId = null;
let lastAutoDay = null;
let busy = false;
let thumbRequest = null;
let loading = false;
// last encoded terrain edits, so a save made while the page closes (no time for async work) has them
let terrainCache = { version: -1, edits: null };
const offs = [];

const newCityId = () => 'c' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);

export async function init(c) {
  ctx = c;
  const { world, events, engine } = ctx;
  const choice = ctx.startChoice || {};
  cityId = choice.cityId || newCityId();

  world.save = {
    api: {
      get cityId() { return cityId; },
      save: () => saveCity(),
      autosave: (sync = false) => autosave(sync),
      load: (id) => loadSave(id),
      snapshot: () => snapshot(),
      /** synchronous snapshot without terrain edits (tests, debugging) */
      snapshotSync: () => buildSnapshot(),
      list: () => listSaves(),
      remove: (id) => deleteSave(id),
      maxSaves: MAX_MANUAL,
    },
  };

  // thumbnails: copy the frame right after it is rendered (the drawing buffer is not preserved)
  engine.onAfterRender(() => {
    if (!thumbRequest) return;
    const resolve = thumbRequest;
    thumbRequest = null;
    try {
      const c2 = document.createElement('canvas');
      c2.width = THUMB_W; c2.height = THUMB_H;
      const src = engine.renderer.domElement;
      const sw = src.width, sh = src.height, want = THUMB_W / THUMB_H;
      let w = sw, h = sw / want;
      if (h > sh) { h = sh; w = sh * want; }
      c2.getContext('2d').drawImage(src, (sw - w) / 2, (sh - h) / 2, w, h, 0, 0, THUMB_W, THUMB_H);
      resolve(c2.toDataURL('image/jpeg', 0.72));
    } catch { resolve(null); }
  });

  offs.push(events.on('time:day', () => {
    const d = world.time.totalDays || 0;
    if (lastAutoDay == null) { lastAutoDay = d; return; }
    if (d - lastAutoDay >= AUTOSAVE_DAYS) { lastAutoDay = d; autosave(false); }
  }));
  offs.push(events.on('terrain:changed', scheduleTerrainCache));
  // a hidden tab keeps running, so the normal compressed autosave has time to finish; only an actual
  // page close (pagehide) needs the synchronous, uncompressed write
  const onHide = () => { if (document.visibilityState === 'hidden') autosave(false); };
  const onPageHide = () => autosave(true);
  const onKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 's' || e.key === 'S')) { e.preventDefault(); saveCity(); }
  };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('keydown', onKey);
  offs.push(() => document.removeEventListener('visibilitychange', onHide));
  offs.push(() => window.removeEventListener('pagehide', onPageHide));
  offs.push(() => window.removeEventListener('keydown', onKey));
}

export function dispose() { for (const off of offs.splice(0)) { try { off(); } catch { /* ignore */ } } }

// ------------------------------------------------------------------------------------ snapshot

function isEmptyCity() {
  const w = ctx.world;
  return !(w.roads.segments && w.roads.segments.size) && !(w.services.list && w.services.list.length);
}

async function terrainEdits() {
  const t = ctx.world.terrain.api;
  if (!t || typeof t.serializeEdits !== 'function') return null;
  const v = t.heightmap ? t.heightmap.version : 0;
  if (terrainCache.version !== v) terrainCache = { version: v, edits: await t.serializeEdits() };
  return terrainCache.edits;
}

/** Full save object. `sync` uses the cached terrain edits instead of encoding them now. */
async function snapshot(sync = false) {
  const snap = buildSnapshot();
  snap.terrain = sync ? terrainCache.edits : await terrainEdits();
  return snap;
}

function buildSnapshot() {
  const w = ctx.world;
  const sim = w.simulation && w.simulation.api;
  const zapi = w.zones && w.zones.api;
  // building id → lot geometry key (ids are renumbered on load, lot keys are not)
  const keyOf = new Map();
  for (const b of w.buildings.list || []) {
    const lot = zapi && zapi.lotById ? zapi.lotById(b.lotId) : null;
    if (lot && lot.key) keyOf.set(b.id, lot.key);
  }
  const t = w.time, e = w.economy;
  const cam = ctx.cameraController && ctx.cameraController.getView ? ctx.cameraController.getView() : null;
  return {
    header: {
      format: SAVE_FORMAT, game: 'fable-cities', seed: w.seed, mapSize: w.size, cityId, cityName: e.cityName,
      savedAt: new Date().toISOString(), gameDate: { year: t.year, month: t.month, day: t.day }, population: Math.round(e.population || 0), money: Math.round(e.money || 0),
    },
    roads: w.roads.api.serialize(),
    zones: zapi.serialize(),
    buildings: w.buildings.api.serialize(),
    sim: sim.save.serialize((id) => keyOf.get(id) || null),
    camera: cam ? { target: { x: cam.target.x, y: cam.target.y, z: cam.target.z }, distance: cam.distance, yaw: cam.yaw, pitch: cam.pitch } : null,
    weather: w.env && w.env.weather ? String(w.env.weather) : null,
  };
}

function metaFor(snap, kind) {
  const h = snap.header;
  return { kind, name: h.cityName, seed: h.seed, cityId: h.cityId, savedAt: h.savedAt, gameDate: h.gameDate, population: h.population, money: h.money, format: h.format };
}

function thumbnail() {
  return new Promise((resolve) => {
    thumbRequest = resolve;
    setTimeout(() => { if (thumbRequest === resolve) { thumbRequest = null; resolve(null); } }, 1500);
  });
}

function notify(kind, title, text) { ctx.events.emit('notification', { kind, title, text }); }

// ------------------------------------------------------------------------------------ save

async function saveCity() {
  if (busy || loading) return null;
  if (!storageAvailable()) { notify('error', 'Cannot save', 'This browser does not allow the game to store data (private window or storage disabled).'); return null; }
  if (!getSaveMeta(cityId) && manualSaveCount() >= MAX_MANUAL) {
    notify('warning', 'Save slots full', `You already have ${MAX_MANUAL} saved cities. Delete one from the start screen to save this city.`);
    return null;
  }
  busy = true;
  try {
    const snap = await snapshot();
    const thumb = await thumbnail();
    const entry = await writeSave(cityId, metaFor(snap, 'manual'), snap, thumb);
    notify('success', 'City saved', `${snap.header.cityName} · ${fmtSize(entry.bytes)}`);
    ctx.events.emit('save:saved', entry);
    return entry;
  } catch (err) {
    notify('error', 'Save failed', err instanceof SaveStorageError ? err.message : String(err && err.message || err));
    if (!(err instanceof SaveStorageError)) console.error('[save] save failed', err);
    return null;
  } finally { busy = false; }
}

/** sync = the page is going away: write immediately, uncompressed, with the cached terrain edits. */
function autosave(sync) {
  if (loading || isEmptyCity() || !storageAvailable()) return null;
  if (sync) {
    try {
      const snap = buildSnapshot();
      snap.terrain = terrainCache.edits;
      return writeSaveSync(AUTOSAVE_ID, metaFor(snap, 'auto'), snap);
    } catch { return null; }
  }
  return autosaveAsync();
}

async function autosaveAsync() {
  if (busy) return null;
  busy = true;
  try {
    const snap = await snapshot();
    const thumb = await thumbnail();
    const entry = await writeSave(AUTOSAVE_ID, metaFor(snap, 'auto'), snap, thumb);
    ctx.events.emit('save:autosaved', entry);
    return entry;
  } catch (err) {
    notify('warning', 'Autosave failed', err instanceof SaveStorageError ? err.message : String(err && err.message || err));
    return null;
  } finally { busy = false; }
}

/** Keep the cached terrain edits fresh so a sync autosave (page closing) is accurate. */
let terrainTimer = 0;
function scheduleTerrainCache() {
  clearTimeout(terrainTimer);
  terrainTimer = setTimeout(() => { if (!loading && !busy) terrainEdits().catch(() => {}); }, 4000);
}

// ------------------------------------------------------------------------------------ load

async function loadSave(id) {
  const snap = await readSave(id);
  return applySnapshot(snap);
}

/** Rebuild a saved city in this world. The world must have been generated from the save's seed. */
async function applySnapshot(snap) {
  const w = ctx.world;
  const h = snap && snap.header;
  if (!h || h.game !== 'fable-cities') throw new Error('not a Fable Cities save');
  if (h.format > SAVE_FORMAT) throw new Error('this save was made by a newer version of the game');
  if (h.seed !== w.seed) throw new Error(`save is for map seed ${h.seed}, this world is seed ${w.seed}`);
  loading = true;
  try {
    const sim = w.simulation.api;
    if (snap.terrain && w.terrain.api && w.terrain.api.restoreEdits) await w.terrain.api.restoreEdits(snap.terrain);
    sim.save.restoreTime(snap.sim && snap.sim.time);
    w.roads.api.restore(snap.roads);
    sim.save.restoreServices(snap.sim && snap.sim.services);
    w.zones.api.restore(snap.zones);
    const placed = w.buildings.api.restore(snap.buildings);
    sim.save.restoreState(snap.sim, (key) => placed.get(key) || null);
    if (h.cityName) w.economy.cityName = h.cityName;
    if (h.cityId) cityId = h.cityId;
    if (snap.weather) ctx.events.emit('weather:set', snap.weather);
    if (snap.camera && ctx.cameraController) ctx.cameraController.setView(snap.camera, true);
    lastAutoDay = w.time.totalDays || 0;
    ctx.events.emit('save:loaded', { header: h, buildings: placed.size });
    return { buildings: placed.size, roads: w.roads.segments.size, services: w.services.list.length };
  } finally { loading = false; }
}

function fmtSize(chars) { return chars > 1e6 ? `${(chars / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(chars / 1000))} KB`; }

export function update() {}
