// png-squeeze-01: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Strategy, per image:
//   1. Decode the input PNG to RGBA (general decoder: colour types 0/2/3/4/6, bit depth 8).
//   2. Analyse the pixels: all-opaque? all-grey? at most 256 distinct colours?
//      A single fully-transparent colour value that no opaque pixel shares?
//   3. Build every lossless form that can hold the image:
//        - palette (colour type 3, 1 byte/px) when <= 256 colours, in two entry
//          orders (by count, by luminance), transparent entries first so tRNS is short;
//        - grey (type 0) / grey+alpha (type 4) when every pixel is grey;
//        - RGB (type 2) / RGBA (type 6) otherwise;
//        - grey/RGB with a tRNS key instead of an alpha channel when the image
//          has exactly one fully-transparent value.
//   4. For each form, try filter assignments per row: each fixed filter (0..4),
//      the minimum-signed-sum heuristic, the fewest-distinct-byte-pairs
//      heuristic, and brute force (each row's filter picked by actually
//      deflating that row at level 4 against the previous 32 KiB of output).
//      Screen every candidate with zlib level 6 and keep the smallest total
//      (IDAT stream + PLTE/tRNS chunk overhead).
//   5. Re-compress the best few at zlib level 9 (default and filtered
//      strategies, keep the smallest) and write the PNG: IHDR, PLTE?, tRNS?,
//      IDAT, IEND only. No other chunks, bit depth 8, no interlace.
//
// The program is deterministic: fixed work per image, no clock, no environment
// reads beyond the input/output directory env vars the kit defines. Any image
// it fails to improve falls back to copying the input file, so the instance
// stays answered. Output files are written mode 0644.
//
// Run: node main.ts   (reads $MAKEFUN_INPUT_DIR or /input, writes
// $MAKEFUN_OUTPUT_DIR or /output)

import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, the one PNG uses)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG writing: signature + chunks, each with length, type, data, CRC.
// ---------------------------------------------------------------------------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (bit depth 8, non-interlaced; colour types 0/2/3/4/6).
// ---------------------------------------------------------------------------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) return null;
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let bitDepth = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  let seenIhdr = false;
  let seenIend = false;
  while (at + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (at + 12 + len > bytes.length) return null;
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (view.getUint32(at + 8 + len) !== crc32(bytes, at + 4, at + 8 + len)) return null;
    if (type === 'IHDR') {
      if (seenIhdr || len !== 13) return null;
      seenIhdr = true;
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      bitDepth = data[8];
      colourType = data[9];
      if (data[10] !== 0 || data[11] !== 0) return null;
      interlace = data[12];
      if (bitDepth !== 8 || interlace !== 0) return null;
      if (!(colourType in CHANNELS)) return null;
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    } else {
      return null; // unknown chunk: the contest's checker would reject it too
    }
    at += 12 + len;
  }
  if (!seenIhdr || !seenIend || idat.length === 0) return null;
  const idatLen = idat.reduce((s, d) => s + d.length, 0);
  const z = new Uint8Array(idatLen);
  let off = 0;
  for (const d of idat) { z.set(d, off); off += d.length; }
  let raw;
  try {
    raw = inflateSync(z);
  } catch {
    return null;
  }
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  if (raw.length !== height * (stride + 1)) return null;
  // Unfilter into samples.
  const samples = new Uint8Array(height * stride);
  const bpp = colourType === 3 ? 1 : ch;
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    if (f > 4) return null;
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) pred = paeth(a, b, c);
      out[i] = (row[i] + pred) & 0xff;
    }
  }
  // Expand samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      rgba[d] = samples[i * 3];
      rgba[d + 1] = samples[i * 3 + 1];
      rgba[d + 2] = samples[i * 3 + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const v = samples[i];
      rgba[d] = v; rgba[d + 1] = v; rgba[d + 2] = v;
      rgba[d + 3] = 255;
    }
    if (trns && trns.length >= 2) {
      const key = trns[1];
      for (let i = 0, d = 0; i < width * height; i++, d += 4) {
        if (rgba[d] === key) rgba[d + 3] = 0;
      }
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const v = samples[i * 2];
      rgba[d] = v; rgba[d + 1] = v; rgba[d + 2] = v;
      rgba[d + 3] = samples[i * 2 + 1];
    }
  } else if (colourType === 3) {
    if (plte === null || plte.length % 3 !== 0) return null;
    const n = plte.length / 3;
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const idx = samples[i];
      if (idx >= n) return null;
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  // A tRNS key on RGB: pixels of exactly that value are transparent.
  if (colourType === 2 && trns && trns.length >= 6) {
    const kr = trns[1], kg = trns[3], kb = trns[5];
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) rgba[d + 3] = 0;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([key, count]) => ({
      r: (key >>> 24) & 0xff,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
      word: key,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The one fully-transparent value (grey sample or RGB triple) the image may
 * key by tRNS instead of an alpha channel: every non-opaque pixel is that
 * exact value at alpha 0, and no opaque pixel shares the value. Null otherwise.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Forms: samples + PLTE/tRNS for one colour type.
// ---------------------------------------------------------------------------
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      forms.push(paletteForm(rgba, colours, order));
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const SCREEN = { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 6;

// Filter `samples` into `raw` by `choice`: a fixed filter 0..4, or 'minsum',
// 'pairs' or 'brute' (per-row choice). Returns raw.
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t]);
    let type = 0;
    if (choice === 'minsum') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const s = signedSum(trial[t]);
        if (s < best) { best = s; type = t; }
      }
    } else if (choice === 'pairs') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const s = pairsOf(trial[t], seen, ++stamp);
        if (s < best) { best = s; type = t; }
      }
    } else {
      // brute: deflate this row (with its filter byte) at level 4 against the
      // previous 32 KiB of filtered output, keep the smallest.
      const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      const rowBuf = new Uint8Array(stride + 1);
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        rowBuf[0] = t;
        rowBuf.set(trial[t], 1);
        const len = deflateSync(rowBuf, before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
        if (len < best) { best = len; type = t; }
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

const FILTER_CHOICES_CHANNELS = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
const FILTER_CHOICES_PALETTE = [0, 'minsum', 'brute'];

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length)
    + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------------------
// Encode one image: screen every form/filter at zlib level 6, keep the best
// few, re-compress those at level 9 under several strategies, and write the
// smallest as the PNG. (Level 6 and level 9 can rank candidates differently,
// so the final pick is always made at level 9.)
function encodeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  const ranked = [];
  let spare = null;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const overhead = chunkBytes(form);
    const choices = form.colourType === 3 ? FILTER_CHOICES_PALETTE : FILTER_CHOICES_CHANNELS;
    for (const choice of choices) {
      const raw = filtered(form.samples, width, height, form.bpp, choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(raw, SCREEN);
      const bytes = zlib.length + overhead;
      ranked.push({ form, data: raw, bytes });
      ranked.sort((a, b) => a.bytes - b.bytes);
      while (ranked.length > 3) spare = ranked.pop().data;
    }
  }
  // Final: level 9 under several strategies, keep the smallest stream.
  let best = null;
  for (const cand of ranked) {
    const overhead = chunkBytes(cand.form);
    for (const strategy of [zlibConstants.Z_DEFAULT_STRATEGY, zlibConstants.Z_FILTERED]) {
      const s = deflateSync(cand.data, { level: 9, memLevel: 9, strategy });
      const bytes = s.length + overhead;
      if (best === null || bytes < best.bytes) best = { form: cand.form, idat: s, bytes };
    }
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(best.idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Main: one run over /input/<id>/image.png -> /output/<id>/image.png.
// ---------------------------------------------------------------------------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const image = decodePng(new Uint8Array(readFileSync(inPath)));
    if (image === null) throw new Error('unreadable input');
    const png = encodeImage(image.rgba, image.width, image.height);
    writeFileSync(outPath, png, { mode: 0o644 });
    chmodSync(outPath, 0o644);
  } catch {
    // Never leave an instance unanswered: fall back to the stored input PNG,
    // which is a valid answer at 0 points.
    copyFileSync(inPath, outPath);
    chmodSync(outPath, 0o644);
  }
}
