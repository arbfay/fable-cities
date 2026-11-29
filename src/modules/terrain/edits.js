/**
 * Terrain edits for save games: the difference between the current heightmap and the one the seed
 * generates, quantised to `q` metres and stored compactly.
 *
 * Encoding (inside the bounding box of edited cells): planar prediction (left + up − up-left) on the
 * quantised field, zig-zag to unsigned, low/high byte planes, gzip, base64. Graded ground is smooth,
 * so the prediction residual is mostly zero: a 20-day town costs ~50 KB, the demo city ~290 KB at 2 cm.
 */

function bytesToBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function base64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function through(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

/**
 * Returns null when nothing was edited. `waterLevel`: quantising never moves a cell across the
 * waterline — "is this water?" is a hard threshold for zoning, growth and service placement, so a
 * shoreline cell 5 mm above the water must stay above it after a load.
 */
export async function encodeEdits(data, pristine, N, q = 0.02, waterLevel = null) {
  let i0 = N, i1 = -1, j0 = N, j1 = -1;
  const half = q / 2;
  const wl = Number.isFinite(waterLevel) ? waterLevel : null;
  const crosses = (k) => wl != null && (data[k] < wl) !== (pristine[k] < wl);
  for (let j = 0; j < N; j++) {
    const row = j * N;
    for (let i = 0; i < N; i++) {
      if (Math.abs(data[row + i] - pristine[row + i]) < half && !crosses(row + i)) continue;
      if (i < i0) i0 = i; if (i > i1) i1 = i;
      if (j < j0) j0 = j; if (j > j1) j1 = j;
    }
  }
  if (i1 < 0) return null;
  const w = i1 - i0 + 1, h = j1 - j0 + 1, n = w * h;
  const Q = new Int32Array(n);
  for (let y = 0; y < h; y++) {
    const src = (j0 + y) * N + i0, dst = y * w;
    for (let x = 0; x < w; x++) {
      const k = src + x, p = pristine[k], a = data[k];
      let v = Math.round((a - p) / q);
      if (wl != null) {
        const dec = (vv) => (vv ? p + vv * q : p);
        if (a < wl && dec(v) >= wl) { while (dec(v) >= wl) v--; }
        else if (a >= wl && dec(v) < wl) { while (dec(v) < wl) v++; }
      }
      Q[dst + x] = v;
    }
  }
  const planes = new Uint8Array(n * 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const k = y * w + x;
      const a = x > 0 ? Q[k - 1] : 0, b = y > 0 ? Q[k - w] : 0, c = x > 0 && y > 0 ? Q[k - w - 1] : 0;
      const pred = x > 0 && y > 0 ? a + b - c : x > 0 ? a : b;
      const r = Q[k] - pred;
      const z = ((r << 1) ^ (r >> 31)) & 0xffff;
      planes[k] = z & 0xff;
      planes[n + k] = z >> 8;
    }
  }
  const gz = await through(planes, new CompressionStream('gzip'));
  return { q, N, i0, j0, w, h, data: bytesToBase64(gz) };
}

/** Apply saved edits on top of the seed terrain. Returns the edited grid bounds, or null. */
export async function applyEdits(edits, data, pristine, N) {
  if (!edits || !edits.data) return null;
  if (edits.N !== N) throw new Error(`terrain edits are for a ${edits.N}² grid, this map is ${N}²`);
  const { q, i0, j0, w, h } = edits;
  const n = w * h;
  const planes = await through(base64ToBytes(edits.data), new DecompressionStream('gzip'));
  if (planes.length !== n * 2) throw new Error('terrain edits are damaged');
  const Q = new Int32Array(n);
  let minH = Infinity, maxH = -Infinity;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const k = y * w + x;
      const z = planes[k] | (planes[n + k] << 8);
      const r = (z >>> 1) ^ -(z & 1);
      const a = x > 0 ? Q[k - 1] : 0, b = y > 0 ? Q[k - w] : 0, c = x > 0 && y > 0 ? Q[k - w - 1] : 0;
      const pred = x > 0 && y > 0 ? a + b - c : x > 0 ? a : b;
      Q[k] = r + pred;
      const g = (j0 + y) * N + i0 + x;
      data[g] = Q[k] ? pristine[g] + Q[k] * q : pristine[g];
      if (data[g] < minH) minH = data[g];
      if (data[g] > maxH) maxH = data[g];
    }
  }
  return { i0, i1: i0 + w - 1, j0, j1: j0 + h - 1, minH, maxH };
}
