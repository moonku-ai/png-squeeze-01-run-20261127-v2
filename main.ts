// png-squeeze v2 — compressor from scratch (Node 22 built-ins only).
// Reads /input/<id>/image.png (stored RGBA PNG), writes smallest lossless PNG to /output/<id>/.
// Deterministic: every choice is by measured size, never by clock.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

export function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG decode ----------
const BPP = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function decodePng(buf) {
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47) throw new Error('not a PNG');
  let pos = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') { palette = data; }
    else if (type === 'tRNS') { trns = data; }
    else if (type === 'IDAT') { idat.push(data); }
    else if (type === 'IEND') { break; }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (bitDepth/interlace)');
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = BPP[colorType];
  const stride = width * bpp;
  const pixels = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = unfilterRow(f, row, prev, bpp);
    prev = out;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4, s = x * bpp;
      if (colorType === 6) { pixels[o] = out[s]; pixels[o + 1] = out[s + 1]; pixels[o + 2] = out[s + 2]; pixels[o + 3] = out[s + 3]; }
      else if (colorType === 2) { pixels[o] = out[s]; pixels[o + 1] = out[s + 1]; pixels[o + 2] = out[s + 2]; pixels[o + 3] = 255; }
      else if (colorType === 0) { pixels[o] = pixels[o + 1] = pixels[o + 2] = out[s]; pixels[o + 3] = 255; }
      else if (colorType === 4) { pixels[o] = pixels[o + 1] = pixels[o + 2] = out[s]; pixels[o + 3] = out[s + 1]; }
      else if (colorType === 3) {
        const idx = out[s] * 3;
        pixels[o] = palette[idx]; pixels[o + 1] = palette[idx + 1]; pixels[o + 2] = palette[idx + 2];
        pixels[o + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
  }
  return { width, height, colorType, pixels };
}

// ---------- PNG filters ----------
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function filterRow(f, row, prev, bpp, out) {
  out = out || new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
    let v;
    if (f === 0) v = row[i];
    else if (f === 1) v = row[i] - a;
    else if (f === 2) v = row[i] - b;
    else if (f === 3) v = row[i] - ((a + b) >> 1);
    else v = row[i] - paeth(a, b, c);
    out[i] = v & 0xFF;
  }
  return out;
}

export function unfilterRow(f, row, prev, bpp) {
  const out = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
    let v;
    if (f === 0) v = row[i];
    else if (f === 1) v = row[i] + a;
    else if (f === 2) v = row[i] + b;
    else if (f === 3) v = row[i] + ((a + b) >> 1);
    else v = row[i] + paeth(a, b, c);
    out[i] = v & 0xFF;
  }
  return out;
}

// ---------- PNG write ----------
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function writePng(width, height, colorType, palette, trns, zlibData) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr)];
  if (palette) parts.push(chunk('PLTE', palette));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', zlibData));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// Filter sample data (per target colour type) into scanlines with filter bytes.
export function filterImage(data, width, height, bpp, filters) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  let prev = new Uint8Array(stride);
  const buf = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    const f = filters[y];
    out[y * (stride + 1)] = f;
    filterRow(f, row, prev, bpp, buf);
    out.set(buf, y * (stride + 1) + 1);
    prev = row;
  }
  return out;
}

// Encode sample data as a PNG (default deflater: zlib level 9).
export function encodePng(data, width, height, opts) {
  const bpp = BPP[opts.colorType];
  const filtered = filterImage(data, width, height, bpp, opts.filters);
  const deflater = opts.deflater || ((d) => deflateSync(d, { level: 9 }));
  const zlibData = deflater(filtered);
  return writePng(width, height, opts.colorType, opts.palette || null, opts.trns || null, zlibData);
}

// ---------- Scoring ----------
export function scoreInstance(bytes, scaleBytes) {
  const floor = 2 * scaleBytes, target = Math.floor(scaleBytes / 2);
  const pts = 1000 * (floor - bytes) / (floor - target);
  return Math.max(0, Math.min(1000, pts));
}

// ---------- Image analysis ----------
export function analyzeImage(pixels, width, height) {
  const counts = new Map();
  let isGrey = true, allOpaque = true, over256 = false;
  const n = width * height;
  for (let i = 0; i < n; i++) {
    const o = i * 4, r = pixels[o], g = pixels[o + 1], b = pixels[o + 2], a = pixels[o + 3];
    if (r !== g || g !== b) isGrey = false;
    if (a !== 255) allOpaque = false;
    if (!over256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      counts.set(key, (counts.get(key) || 0) + 1);
      if (counts.size > 256) { over256 = true; counts.clear(); }
    }
  }
  return { uniqueColors: over256 ? 257 : counts.size, counts: over256 ? null : counts, isGrey, allOpaque };
}

// ---------- Filter choice ----------
// Two-pass model: pass 1 filters everything Paeth to build a byte-frequency
// table; pass 2 picks, per row, the filter minimising sum -log2(p) plus a
// small penalty for switching filters (switching breaks LZ runs slightly).
export function chooseFilters(data, width, height, bpp, switchPenaltyBits) {
  const stride = width * bpp;
  const pen = switchPenaltyBits === undefined ? 4 : switchPenaltyBits;
  // Pass 1: Paeth everywhere, count filtered bytes.
  const freq = new Float64Array(256);
  let prev = new Uint8Array(stride);
  const tmp = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    filterRow(4, row, prev, bpp, tmp);
    for (let i = 0; i < tmp.length; i++) freq[tmp[i]]++;
    prev = row;
  }
  const total = stride * height;
  const cost = new Float64Array(256);
  for (let b = 0; b < 256; b++) cost[b] = -Math.log2((freq[b] + 0.5) / (total + 128));
  // Pass 2: per-row best filter.
  const filters = new Uint8Array(height);
  prev = new Uint8Array(stride);
  let prevF = -1;
  const fr = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    let bestF = 0, bestC = Infinity;
    for (let f = 0; f <= 4; f++) {
      filterRow(f, row, prev, bpp, fr);
      let c = (f !== prevF ? pen : 0);
      for (let i = 0; i < fr.length; i++) c += cost[fr[i]];
      if (c < bestC) { bestC = c; bestF = f; }
    }
    filters[y] = bestF;
    prevF = bestF;
    prev = row;
  }
  return filters;
}

// Markov (1st-order) filter choice: cost of a filtered byte depends on the
// previous filtered byte, which rewards the run structure LZ77 likes.
export function chooseFiltersMarkov(data, width, height, bpp, switchPenaltyBits) {
  const stride = width * bpp;
  const pen = switchPenaltyBits === undefined ? 0 : switchPenaltyBits;
  const counts = new Float64Array(256 * 256);
  const totals = new Float64Array(256);
  let prev = new Uint8Array(stride);
  const tmp = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    filterRow(4, row, prev, bpp, tmp);
    let pb = 0;
    for (let i = 0; i < tmp.length; i++) { counts[pb * 256 + tmp[i]]++; totals[pb]++; pb = tmp[i]; }
    prev = row;
  }
  const cost = new Float64Array(256 * 256);
  for (let pp = 0; pp < 256; pp++) for (let b = 0; b < 256; b++)
    cost[pp * 256 + b] = -Math.log2((counts[pp * 256 + b] + 0.1) / (totals[pp] + 25.6));
  const filters = new Uint8Array(height);
  prev = new Uint8Array(stride);
  let prevF = -1;
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    let bestF = 0, bestC = Infinity;
    for (let f = 0; f <= 4; f++) {
      filterRow(f, row, prev, bpp, tmp);
      let c = (f !== prevF ? pen : 0), pb = 0;
      for (let i = 0; i < tmp.length; i++) { c += cost[pb * 256 + tmp[i]]; pb = tmp[i]; }
      if (c < bestC) { bestC = c; bestF = f; }
    }
    filters[y] = bestF;
    prevF = bestF;
    prev = row;
  }
  return filters;
}

function trialSize(filtered, level) {
  return deflateSync(filtered, { level }).length;
}

// ---------- Representation choice ----------
function paletteOrderings(counts) {
  const entries = [...counts.entries()]; // [rgbaKey, count]
  const byFirst = entries.map(([k]) => k);
  const bySorted = [...entries].sort((a, b) => (a[0] - b[0])).map(([k]) => k);
  const byFreq = [...entries].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const luma = (k) => 0.299 * ((k >>> 24) & 255) + 0.587 * ((k >>> 16) & 255) + 0.114 * ((k >>> 8) & 255);
  const byLuma = [...entries].sort((a, b) => (luma(a[0]) - luma(b[0])) || (a[0] - b[0])).map(([k]) => k);
  return { first: byFirst, sorted: bySorted, freq: byFreq, luma: byLuma };
}

function buildPaletteRep(pixels, width, height, order) {
  const index = new Map();
  const pal = Buffer.alloc(order.length * 3);
  const trnsFull = Buffer.alloc(order.length);
  let hasAlpha = false;
  for (let i = 0; i < order.length; i++) {
    const k = order[i];
    index.set(k, i);
    pal[i * 3] = (k >>> 24) & 255; pal[i * 3 + 1] = (k >>> 16) & 255; pal[i * 3 + 2] = (k >>> 8) & 255;
    const a = k & 255;
    trnsFull[i] = a;
    if (a !== 255) hasAlpha = true;
  }
  let trns = null;
  if (hasAlpha) {
    let end = order.length;
    while (end > 0 && trnsFull[end - 1] === 255) end--;
    trns = trnsFull.subarray(0, end);
  }
  const n = width * height;
  const data = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const key = (pixels[o] << 24) | (pixels[o + 1] << 16) | (pixels[o + 2] << 8) | pixels[o + 3];
    data[i] = index.get(key);
  }
  return { colorType: 3, data, palette: pal, trns, filters: null };
}

export function chooseRepresentation(pixels, width, height) {
  const a = analyzeImage(pixels, width, height);
  const n = width * height;
  let best = null;
  const consider = (rep) => {
    rep.filters = chooseFilters(rep.data, width, height, BPP[rep.colorType]);
    // Level-6 trial: level 1 mis-ranks filter/representation choices badly,
    // level 6 ranks them like level 9 and still costs ~20 ms an image.
    const size = trialSize(filterImage(rep.data, width, height, BPP[rep.colorType], rep.filters), 6);
    if (!best || size < best.size) best = { rep, size };
    return size;
  };
  if (a.isGrey) {
    // Grey as its own type (no palette table to pay for) as well as palette.
    const data = new Uint8Array(a.allOpaque ? n : n * 2);
    for (let i = 0; i < n; i++) {
      if (a.allOpaque) { data[i] = pixels[i * 4]; }
      else { data[i * 2] = pixels[i * 4]; data[i * 2 + 1] = pixels[i * 4 + 3]; }
    }
    consider({ colorType: a.allOpaque ? 0 : 4, data, palette: null, trns: null, filters: null });
  }
  if (a.uniqueColors <= 256) {
    const orders = paletteOrderings(a.counts);
    for (const name of ['first', 'sorted', 'freq', 'luma']) {
      consider(buildPaletteRep(pixels, width, height, orders[name]));
    }
  } else if (!a.isGrey) {
    if (a.allOpaque) {
      const data = new Uint8Array(n * 3);
      for (let i = 0; i < n; i++) { data[i * 3] = pixels[i * 4]; data[i * 3 + 1] = pixels[i * 4 + 1]; data[i * 3 + 2] = pixels[i * 4 + 2]; }
      consider({ colorType: 2, data, palette: null, trns: null, filters: null });
    } else {
      consider({ colorType: 6, data: pixels, palette: null, trns: null, filters: null });
    }
  }
  // Also try all-Paeth filters on the winning representation.
  const rep = best.rep;
  const bpp = BPP[rep.colorType];
  const paethFilters = new Uint8Array(height).fill(4);
  const paethSize = trialSize(filterImage(rep.data, width, height, bpp, paethFilters), 6);
  if (paethSize < best.size) { rep.filters = paethFilters; best.size = paethSize; }
  return rep;
}

// ---------- Optimal-parsing deflate (zopfli-style, written from the algorithm) ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenSymbol(len) {
  let lo = 0, hi = LEN_BASE.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo; // symbol = 257 + lo
}
function distSymbol(dist) {
  let lo = 0, hi = DIST_BASE.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

// Huffman code lengths from frequencies, capped at maxBits by halving frequencies.
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  let f = freq.slice();
  for (let attempt = 0; attempt < 14; attempt++) {
    const lens = huffmanLengthsOnce(f);
    let mx = 0;
    for (let i = 0; i < n; i++) if (lens[i] > mx) mx = lens[i];
    if (mx <= maxBits) return lens;
    let changed = false;
    for (let i = 0; i < n; i++) if (f[i] > 1) { f[i] >>= 1; changed = true; }
    if (!changed) break;
  }
  return freq.map((x) => (x > 0 ? maxBits : 0));
}

function huffmanLengthsOnce(freq) {
  const n = freq.length;
  const lens = new Array(n).fill(0);
  // Nodes as {w, syms}. Small n (<=288): simple array-based heap is fine.
  const heap = [];
  const push = (node) => { heap.push(node); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p].w <= heap[i].w) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1; let m = i;
        if (l < heap.length && heap[l].w < heap[m].w) m = l;
        if (r < heap.length && heap[r].w < heap[m].w) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
      }
    }
    return top;
  };
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { push({ w: freq[i], syms: [i] }); used++; }
  if (used === 0) return lens;
  if (used === 1) { lens[heap[0].syms[0]] = 1; return lens; }
  while (heap.length > 1) {
    const a = pop(), b = pop();
    for (const s of a.syms) lens[s]++;
    for (const s of b.syms) lens[s]++;
    push({ w: a.w + b.w, syms: a.syms.concat(b.syms) });
  }
  return lens;
}

function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
  const codes = new Array(lengths.length).fill(0);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) { codes[i] = nextCode[lengths[i]]; nextCode[lengths[i]]++; }
  }
  return codes;
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  writeBits(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xFF); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeCode(code, len) {
    // DEFLATE Huffman codes are emitted most-significant bit first;
    // reverse the bits so the LSB-first accumulator writes them in order.
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.writeBits(rev, len);
  }
  finish() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xFF); this.acc = 0; this.nbits = 0; }
    return Buffer.from(this.bytes);
  }
}

// Emit one dynamic-Huffman block for the parsed sequence.
function emitDynamicBlock(bw, isFinal, seq, litLens, distLens) {
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  // RLE-encode the code lengths.
  const allLens = litLens.slice(0, hlit).concat(distLens.slice(0, hdist));
  const rle = [];
  let i = 0;
  while (i < allLens.length) {
    const v = allLens[i];
    let run = 1;
    while (i + run < allLens.length && allLens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); rle.push([18, take - 11]); r -= take; }
      if (r >= 3) { rle.push([17, r - 3]); r = 0; }
      while (r > 0) { rle.push([0, 0]); r--; }
    } else {
      rle.push([v, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); rle.push([16, take - 3]); r -= take; }
      while (r > 0) { rle.push([v, 0]); r--; }
    }
    i += run;
  }
  const clFreq = new Array(19).fill(0);
  for (const [s] of rle) clFreq[s]++;
  const clLens = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(2, 2); // BTYPE dynamic
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLens[CL_ORDER[k]], 3);
  for (const [s, extra] of rle) {
    bw.writeCode(clCodes[s], clLens[s]);
    if (s === 16) bw.writeBits(extra, 2);
    else if (s === 17) bw.writeBits(extra, 3);
    else if (s === 18) bw.writeBits(extra, 7);
  }
  for (const item of seq) {
    if (item.len === 0) {
      bw.writeCode(litCodes[item.lit], litLens[item.lit]);
    } else {
      const ls = lenSymbol(item.len);
      bw.writeCode(litCodes[257 + ls], litLens[257 + ls]);
      if (LEN_EXTRA[ls]) bw.writeBits(item.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(item.dist);
      bw.writeCode(distCodes[ds], distLens[ds]);
      if (DIST_EXTRA[ds]) bw.writeBits(item.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeCode(litCodes[256], litLens[256]);
}

// Fixed-Huffman costs for iteration 0.
function fixedCosts() {
  const lit = new Float64Array(288);
  for (let i = 0; i < 288; i++) lit[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const len = new Float64Array(259);
  for (let l = 3; l <= 258; l++) { const s = lenSymbol(l); len[l] = lit[257 + s] + LEN_EXTRA[s]; }
  const dist = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) dist[d] = 5 + DIST_EXTRA[distSymbol(d)];
  return { lit, len, dist };
}

const MAX_CHAIN = 32;
const NICE_LEN = 64;
const BLOCK = 1 << 17; // 131072 bytes of input per dynamic block

export function deflateOptimal(data) {
  const n = data.length;
  const bw = new BitWriter();
  // zlib header 0x78 0x9C
  const header = Buffer.from([0x78, 0x9C]);
  // Hash chains. They are reset for every DP iteration and seeded with the
  // 32 KiB window before the block, then filled lazily as the parse advances:
  // at any match search only positions < pos are in the table, so a chain
  // walk can never return the position itself (distance 0) or a later one.
  // (A global table kept across iterations did exactly that: iteration 2
  // saw positions inserted by iteration 1 and emitted distance-0 matches.)
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(Math.max(0, n - 2)).fill(-1);
  const hashAt = (p) => ((Math.imul(((data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2]), 2654435761) >>> 17) & 0x7FFF);
  let insertedUpTo = 0;
  const ensureInserted = (upto) => {
    while (insertedUpTo < upto && insertedUpTo + 2 < n) {
      const p = insertedUpTo++;
      const h = hashAt(p);
      prev[p] = head[h];
      head[h] = p;
    }
  };
  const resetChains = (blockStart) => {
    head.fill(-1);
    insertedUpTo = Math.max(0, blockStart - 32768);
    ensureInserted(blockStart);
  };
  const longestMatch = (pos, limit) => {
    let bestLen = 0, bestDist = 0;
    if (pos + 2 >= n) return { len: 0, dist: 0 };
    ensureInserted(pos);
    const h = hashAt(pos);
    let cand = head[h];
    let steps = 0;
    const maxLen = Math.min(258, limit, n - pos);
    while (cand !== -1 && steps < MAX_CHAIN) {
      steps++;
      const dist = pos - cand;
      if (dist > 32768) break;
      let l = 0;
      while (l < maxLen && data[cand + l] === data[pos + l]) l++;
      if (l > bestLen) {
        bestLen = l; bestDist = dist;
        if (l >= NICE_LEN || l >= maxLen) break;
      }
      cand = prev[cand];
    }
    return { len: bestLen, dist: bestDist };
  };

  for (let bs = 0; bs < n || n === 0; bs += BLOCK) {
    const be = Math.min(n, bs + BLOCK);
    const m = be - bs;
    const isFinal = be >= n;
    if (m === 0) { // empty input: one final empty fixed block
      bw.writeBits(1, 1); bw.writeBits(1, 2);
      bw.writeCode(0, 7); // end-of-block in fixed codes
      break;
    }
    let costs = fixedCosts();
    let bestSeq = null, bestBits = Infinity, bestLitLens = null, bestDistLens = null;
    for (let iter = 0; iter < 2; iter++) {
      resetChains(bs);
      // Optimal parse (shortest path) over this block.
      const cost = new Float64Array(m + 1).fill(Infinity);
      const prevPos = new Int32Array(m + 1).fill(-1);
      const choiceLen = new Int16Array(m + 1);
      const choiceDist = new Int32Array(m + 1);
      cost[0] = 0;
      for (let i = 0; i < m; i++) {
        const ci = cost[i];
        if (ci === Infinity) continue;
        const p = bs + i;
        // Literal.
        const lc = ci + costs.lit[data[p]];
        if (lc < cost[i + 1]) { cost[i + 1] = lc; prevPos[i + 1] = i; choiceLen[i + 1] = 0; choiceDist[i + 1] = 0; }
        // Match.
        if (i + 3 <= m) {
          const { len: L, dist: D } = longestMatch(p, m - i);
          if (L >= 3) {
            const dc = costs.dist[D];
            // Candidate lengths only: short ones (fine parsing), every
            // length-code boundary (within one code longer dominates), and
            // the longest. A full 3..L scan costs ~7x more for no measured
            // gain on these images.
            const up = L < 64 ? L : 64;
            for (let l = 3; l <= up; l++) {
              const c = ci + costs.len[l] + dc;
              if (c < cost[i + l]) { cost[i + l] = c; prevPos[i + l] = i; choiceLen[i + l] = l; choiceDist[i + l] = D; }
            }
            for (let k = 0; k < LEN_BASE.length; k++) {
              const l = LEN_BASE[k];
              if (l <= up || l >= L) continue;
              const c = ci + costs.len[l] + dc;
              if (c < cost[i + l]) { cost[i + l] = c; prevPos[i + l] = i; choiceLen[i + l] = l; choiceDist[i + l] = D; }
            }
            if (L > up) {
              const c = ci + costs.len[L] + dc;
              if (c < cost[i + L]) { cost[i + L] = c; prevPos[i + L] = i; choiceLen[i + L] = L; choiceDist[i + L] = D; }
            }
          }
        }
      }
      // Backtrack.
      const seq = [];
      let j = m;
      while (j > 0) {
        const i = prevPos[j];
        const l = choiceLen[j];
        if (l === 0) seq.push({ lit: data[bs + i], len: 0, dist: 0 });
        else seq.push({ lit: 0, len: l, dist: choiceDist[j] });
        j = i;
      }
      seq.reverse();
      // Frequencies from this sequence.
      const litFreq = new Array(286).fill(0);
      const distFreq = new Array(30).fill(0);
      for (const item of seq) {
        if (item.len === 0) litFreq[item.lit]++;
        else { litFreq[257 + lenSymbol(item.len)]++; distFreq[distSymbol(item.dist)]++; }
      }
      litFreq[256] = 1;
      if (distFreq.every((x) => x === 0)) distFreq[0] = 1;
      let litNonZero = 0;
      for (let s = 0; s < 286; s++) if (litFreq[s] > 0) litNonZero++;
      if (litNonZero < 2) litFreq[0] = Math.max(litFreq[0], 1);
      const litLens = huffmanLengths(litFreq, 15);
      const distLens = huffmanLengths(distFreq, 15);
      // Rebuild costs from these lengths.
      // Floor every symbol at 1 bit: a byte that only ever occurred inside
      // a match has no Huffman code yet, but the DP may still emit it as a
      // literal — pricing it at 0 would make literals spuriously free.
      const lit = new Float64Array(288);
      for (let s = 0; s < 286; s++) lit[s] = litLens[s] > 0 ? litLens[s] : 1;
      const len = new Float64Array(259);
      for (let l = 3; l <= 258; l++) { const s = lenSymbol(l); len[l] = lit[257 + s] + LEN_EXTRA[s]; }
      const dist = new Float64Array(32769);
      for (let d = 1; d <= 32768; d++) { const dl = distLens[distSymbol(d)]; dist[d] = (dl > 0 ? dl : 1) + DIST_EXTRA[distSymbol(d)]; }
      costs = { lit, len, dist };
      // True bit cost of this sequence under its own Huffman tables
      // (DP costs from different iterations are not comparable: each uses
      // its own cost model, so the later one always looks cheaper).
      let trueBits = 600; // rough dynamic-header cost
      for (let sym = 0; sym < 286; sym++) trueBits += (litFreq[sym] || 0) * (litLens[sym] || 0);
      for (let sym = 0; sym < 30; sym++) trueBits += (distFreq[sym] || 0) * (distLens[sym] || 0);
      for (const item of seq) {
        if (item.len !== 0) {
          trueBits += LEN_EXTRA[lenSymbol(item.len)] + DIST_EXTRA[distSymbol(item.dist)];
        }
      }
      if (trueBits < bestBits) { bestBits = trueBits; bestSeq = seq; bestLitLens = litLens; bestDistLens = distLens; }
    }
    emitDynamicBlock(bw, isFinal, bestSeq, bestLitLens, bestDistLens);
    if (n === 0) break;
  }
  const body = bw.finish();
  const ad = adler32(data);
  const out = Buffer.alloc(2 + body.length + 4);
  header.copy(out, 0);
  body.copy(out, 2);
  out.writeUInt32BE(ad, 2 + body.length);
  return out;
}

// ---------- Compress one image ----------
// Filter vectors are tried by REAL compressed size (zlib level 1, fast):
// entropy models mislead — on some screenshots filter None wins by far,
// because it preserves the exact repeats LZ77 feeds on.
function compressImage(pixels, width, height) {
  const rep = chooseRepresentation(pixels, width, height);
  const bpp = BPP[rep.colorType];
  const vectors = [rep.filters];
  for (const f of [0, 1, 2, 3, 4]) vectors.push(new Uint8Array(height).fill(f));
  let bestFiltered = null, bestTrial = Infinity, bestVec = null;
  for (const vec of vectors) {
    const filtered = filterImage(rep.data, width, height, bpp, vec);
    const size = trialSize(filtered, 6);
    if (size < bestTrial) { bestTrial = size; bestFiltered = filtered; bestVec = vec; }
  }
  // Measured on all 8 practice images: on an all-None filtered image zlib
  // level 9 always beats the optimal parser (by 260-3250 bytes), and on a
  // filtered image (model/up/...) the optimal parser always wins (by
  // 2400-3000). The filtered-strategy variant never wins. Skipping the
  // losing deflater keeps the whole run far inside the 60 s wall.
  const allNone = bestVec.every((f) => f === 0);
  const candidates = [];
  if (!allNone) candidates.push(deflateOptimal(bestFiltered));
  candidates.push(deflateSync(bestFiltered, { level: 9 }));
  let best = candidates[0];
  for (const c of candidates) if (c.length < best.length) best = c;
  return writePng(width, height, rep.colorType, rep.palette, rep.trns, best);
}

// ---------- Main ----------
import { pathToFileURL } from 'node:url';
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function main() {
  for (const id of readdirSync(I).sort()) {
    const img = decodePng(readFileSync(join(I, id, 'image.png')));
    const png = compressImage(img.pixels, img.width, img.height);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), png, { mode: 0o644 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
