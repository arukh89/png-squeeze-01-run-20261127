// png-squeeze entry: lossless PNG re-encode. For each screenshot, try every exact
// colour form (palette orderings, grey, RGB, RGBA, tRNS-keyed), screen filter
// choices by zlib size, brute-force per-row filters for the best forms, then
// write the winner with the smallest stream found (zlib configs vs an
// optimal-parsing deflate). Deterministic: fixed work budgets, no clock.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 ----------
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------- PNG decode (8-bit, non-interlaced, types 0/2/3/4/6) ----------
function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('bad png');
  let width = 0, height = 0, bitDepth = 0, colourType = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported png');
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (bpp === undefined) throw new Error('unsupported colour type');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const samples = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = y === 0 ? -1 : dst - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? samples[dst + x - bpp] : 0;
      const b = up >= 0 ? samples[up + x] : 0;
      const c = up >= 0 && x >= bpp ? samples[up + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      }
      samples[dst + x] = v;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  const n = width * height;
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    let kr = -1, kg = -1, kb = -1;
    if (trns && trns.length >= 6) { kr = trns[1]; kg = trns[3]; kb = trns[5]; }
    for (let i = 0; i < n; i++) {
      const r = samples[i * 3], g = samples[i * 3 + 1], b = samples[i * 3 + 2];
      rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = r === kr && g === kg && b === kb ? 0 : 255;
    }
  } else if (colourType === 0) {
    const k = trns && trns.length >= 2 ? trns[1] : -1;
    for (let i = 0; i < n; i++) {
      const v = samples[i];
      rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v;
      rgba[i * 4 + 3] = v === k ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0; i < n; i++) {
      const v = samples[i * 2];
      rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = samples[i * 2 + 1];
    }
  } else {
    for (let i = 0; i < n; i++) {
      const idx = samples[i];
      rgba[i * 4] = plte[idx * 3]; rgba[i * 4 + 1] = plte[idx * 3 + 1]; rgba[i * 4 + 2] = plte[idx * 3 + 2];
      rgba[i * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------- PNG encode ----------
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}
function pngOf(width, height, colourType, plte, trns, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colourType;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', Buffer.from(plte)));
  if (trns) parts.push(chunk('tRNS', Buffer.from(trns)));
  parts.push(chunk('IDAT', Buffer.from(idat)));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------- analysis & forms ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  const firstSeen = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else { counts.set(word, 1); firstSeen.set(word, i); }
      } else counts.set(word, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      colours.push({
        rgba: [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff],
        word, count, first: firstSeen.get(word),
      });
    }
  }
  return { opaque, grey, colours };
}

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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0; i < n; i++) {
    const d = i * 4, s = i * ch;
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    if (order === 'hue') {
      const hue = (c) => {
        const r = c.rgba[0], g = c.rgba[1], b = c.rgba[2];
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        if (mx === mn) return -1;
        const d = mx - mn;
        let h;
        if (mx === r) h = ((g - b) / d) % 6;
        else if (mx === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        return h < 0 ? h + 6 : h;
      };
      const hx = hue(x), hy = hue(y);
      const gx = hx < 0 ? 0 : 1, gy = hy < 0 ? 0 : 1;
      if (gx !== gy) return gx - gy;
      if (gx === 0) return lum(x) - lum(y) || x.word - y.word;
      return hx - hy || lum(x) - lum(y) || x.word - y.word;
    }
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    indices[i] = index.get((rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first', 'hue']) forms.push(paletteForm(rgba, colours, order));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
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

// ---------- filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const len = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let x = 0; x < len; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v = cur[x];
    if (type === 1) v = (v - a) & 0xff;
    else if (type === 2) v = (v - b) & 0xff;
    else if (type === 3) v = (v - ((a + b) >> 1)) & 0xff;
    else {
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      v = (v - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
    }
    out[x] = v;
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
const pairSeen = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(row) {
  pairStamp++;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (pairSeen[pair] !== pairStamp) { pairSeen[pair] = pairStamp; n++; }
  }
  return n;
}
const byteCounts = new Uint32Array(256);
function entropyOf(row) {
  byteCounts.fill(0);
  for (let i = 0; i < row.length; i++) byteCounts[row[i]]++;
  let e = 0;
  const n = row.length;
  for (let i = 0; i < 256; i++) {
    const c = byteCounts[i];
    if (c > 0) e += c * Math.log2(n / c);
  }
  return e;
}

const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1));
      else if (choice === 'entropy') cost = entropyOf(trial[t].subarray(1));
      else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- optimal-parsing deflate ----------
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint8Array(259);
const DIST_SYM = new Uint8Array(32769);
for (let len = 3; len <= 258; len++) { let s = 28; while (len < LENGTH_BASE[s]) s--; LEN_SYM[len] = s; }
for (let d = 1; d <= 32768; d++) { let s = 29; while (d < DIST_BASE[s]) s--; DIST_SYM[d] = s; }

function codeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const symbols = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) symbols.push(i);
  if (symbols.length === 0) return lengths;
  if (symbols.length === 1) { lengths[symbols[0]] = 1; return lengths; }
  const leaves = symbols.map((s) => ({ w: freq[s], syms: [s] })).sort((a, b) => a.w - b.w);
  let list = leaves;
  for (let level = 1; level < maxBits; level++) {
    const packages = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packages.push({ w: list[i].w + list[i + 1].w, syms: list[i].syms.concat(list[i + 1].syms) });
    }
    const merged = [];
    let a = 0, b = 0;
    while (a < leaves.length || b < packages.length) {
      if (b >= packages.length || (a < leaves.length && leaves[a].w <= packages[b].w)) merged.push(leaves[a++]);
      else merged.push(packages[b++]);
    }
    list = merged;
  }
  const take = 2 * symbols.length - 2;
  for (let i = 0; i < take && i < list.length; i++) {
    for (const s of list[i].syms) lengths[s]++;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const blCount = new Int32Array(16);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  return codes;
}

class BitWriter {
  constructor() { this.bytes = []; this.bitBuf = 0; this.bitLen = 0; }
  bits(value, len) {
    this.bitBuf |= value << this.bitLen;
    this.bitLen += len;
    while (this.bitLen >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }
  huff(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >>> i) & 1);
    this.bits(rev, len);
  }
  finish() {
    if (this.bitLen > 0) { this.bytes.push(this.bitBuf & 0xff); this.bitBuf = 0; this.bitLen = 0; }
    return Uint8Array.from(this.bytes);
  }
}

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function rleLengths(lengths) {
  const out = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); out.push([18, take - 11, 7]); left -= take; }
      if (left >= 3) { out.push([17, left - 3, 3]); left = 0; }
      while (left-- > 0) out.push([0, 0, 0]);
    } else {
      out.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) { const take = Math.min(left, 6); out.push([16, take - 3, 2]); left -= take; }
      while (left-- > 0) out.push([v, 0, 0]);
    }
    i += run;
  }
  return out;
}

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function findMatches(data, maxChain) {
  const n = data.length;
  const candOff = new Int32Array(n + 1);
  let cap = Math.max(1024, n >> 1);
  let candLen = new Uint16Array(cap);
  let candDist = new Uint16Array(cap);
  let candCount = 0;
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const frontierLen = new Int32Array(64);
  const frontierDist = new Int32Array(64);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < n; i++) {
    candOff[i] = candCount;
    if (i + 2 >= n) continue;
    const h = ((((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 0x9e3779b1) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
    let cand = head[h];
    let bestLen = 0;
    let fCount = 0;
    let chain = maxChain;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && chain > 0) {
      chain--;
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen] && data[cand] === data[i]) {
        let len = 0;
        while (len + 4 <= maxLen && view.getUint32(cand + len, true) === view.getUint32(i + len, true)) len += 4;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len > bestLen && len >= 3) {
          bestLen = len;
          if (fCount < 64) { frontierLen[fCount] = len; frontierDist[fCount] = dist; fCount++; }
          if (len >= 258) break;
          if (len >= 64 && chain > 6) chain = 6;
          else if (len >= 32 && chain > 16) chain = 16;
          else if (len >= 16 && chain > 32) chain = 32;
        }
      }
      cand = prev[cand];
    }
    if (candCount + fCount > cap) {
      cap = Math.max(cap * 2, candCount + fCount);
      const nl = new Uint16Array(cap); nl.set(candLen); candLen = nl;
      const nd = new Uint16Array(cap); nd.set(candDist); candDist = nd;
    }
    for (let k = 0; k < fCount; k++) { candLen[candCount] = frontierLen[k]; candDist[candCount] = frontierDist[k]; candCount++; }
    prev[i] = head[h];
    head[h] = i;
  }
  candOff[n] = candCount;
  return { candOff, candLen, candDist };
}

function costsFromLengths(litLengths, distLengths) {
  const litCost = new Int32Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLengths[i] > 0 ? litLengths[i] : 20;
  const lenCost = new Int32Array(259);
  for (let len = 3; len <= 258; len++) {
    const s = LEN_SYM[len];
    const l = litLengths[257 + s];
    lenCost[len] = (l > 0 ? l : 20) + LENGTH_EXTRA[s];
  }
  const distCost = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM[d];
    const l = distLengths[s];
    distCost[d] = (l > 0 ? l : 20) + DIST_EXTRA[s];
  }
  return { litCost, lenCost, distCost };
}

// Lengths the DP evaluates: every small length plus each length-symbol
// boundary. Interior lengths of a symbol range share its cost, so skipping
// them loses almost nothing and cuts the DP inner loop several-fold.
const LEN_CANDIDATES = (() => {
  const s = new Set();
  for (let len = 3; len <= 64; len++) s.add(len);
  for (const len of [35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]) s.add(len);
  return [...s].sort((a, b) => a - b);
})();
const LEN_IS_CANDIDATE = new Uint8Array(259);
for (const len of LEN_CANDIDATES) LEN_IS_CANDIDATE[len] = 1;
const LEN_CAND_IDX = new Int32Array(259).fill(-1);
for (let len = 0; len <= 258; len++) {
  let idx = -1;
  for (let ci = 0; ci < LEN_CANDIDATES.length; ci++) if (LEN_CANDIDATES[ci] <= len) idx = ci;
  LEN_CAND_IDX[len] = idx;
}

// Symbols in typed arrays: kind 0 = literal (a = byte), kind 1 = match (a = len, b = dist).
function greedyParse(data, matches, start, end) {
  const { candOff, candLen, candDist } = matches;
  const span = end - start;
  const kind = new Uint8Array(span);
  const sa = new Uint16Array(span);
  const sb = new Uint16Array(span);
  let count = 0;
  let i = start;
  while (i < end) {
    const off = candOff[i];
    const cnt = candOff[i + 1] - off;
    let len = 0, dist = 0;
    if (cnt > 0) {
      len = Math.min(candLen[off + cnt - 1], end - i);
      dist = candDist[off + cnt - 1];
      // lazy: prefer a longer match starting one byte later
      if (len >= 3 && len < 258 && i + 1 < end) {
        const off2 = candOff[i + 1];
        const cnt2 = candOff[i + 2] - off2;
        if (cnt2 > 0 && candLen[off2 + cnt2 - 1] > len) len = 0;
      }
    }
    if (len >= 3) {
      kind[count] = 1; sa[count] = len; sb[count] = dist; count++;
      i += len;
    } else {
      kind[count] = 0; sa[count] = data[i]; count++;
      i++;
    }
  }
  return { kind, sa, sb, count };
}

function dpParse(data, matches, start, end, litCost, lenCost, distCost) {
  const { candOff, candLen, candDist } = matches;
  const span = end - start;
  const costs = new Int32Array(span + 1);
  const choiceLen = new Uint16Array(span);
  const choiceDist = new Uint16Array(span);
  costs[span] = 0;
  for (let i = end - 1; i >= start; i--) {
    const ri = i - start;
    let best = litCost[data[i]] + costs[ri + 1];
    let bl = 0, bd = 0;
    const off = candOff[i];
    const cnt = candOff[i + 1] - off;
    if (cnt > 0) {
      const maxL = Math.min(candLen[off + cnt - 1], end - i);
      let bestDc = 0x7fffffff;
      let bestD = 0;
      let k = cnt - 1;
      for (let ci = LEN_CAND_IDX[maxL]; ci >= 0; ci--) {
        const len = LEN_CANDIDATES[ci];
        while (k >= 0 && candLen[off + k] >= len) {
          const dc = distCost[candDist[off + k]];
          if (dc < bestDc) { bestDc = dc; bestD = candDist[off + k]; }
          k--;
        }
        if (bestDc === 0x7fffffff) continue;
        const c = lenCost[len] + bestDc + costs[ri + len];
        if (c < best) { best = c; bl = len; bd = bestD; }
      }
      if (maxL >= 3 && !LEN_IS_CANDIDATE[maxL]) {
        let dc2 = 0x7fffffff, d2 = 0;
        for (let kk = 0; kk < cnt; kk++) {
          if (candLen[off + kk] >= maxL) {
            const dc = distCost[candDist[off + kk]];
            if (dc < dc2) { dc2 = dc; d2 = candDist[off + kk]; }
          }
        }
        const c = lenCost[maxL] + dc2 + costs[ri + maxL];
        if (c < best) { best = c; bl = maxL; bd = d2; }
      }
    }
    costs[ri] = best;
    choiceLen[ri] = bl;
    choiceDist[ri] = bd;
  }
  const kind = new Uint8Array(span);
  const sa = new Uint16Array(span);
  const sb = new Uint16Array(span);
  let count = 0;
  let i = start;
  while (i < end) {
    const ri = i - start;
    if (choiceLen[ri] >= 3) {
      kind[count] = 1; sa[count] = choiceLen[ri]; sb[count] = choiceDist[ri]; count++;
      i += choiceLen[ri];
    } else {
      kind[count] = 0; sa[count] = data[i]; count++;
      i++;
    }
  }
  return { kind, sa, sb, count };
}

function symbolFreqs(symbols) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(32);
  const { kind, sa, sb, count } = symbols;
  for (let i = 0; i < count; i++) {
    if (kind[i] === 0) litFreq[sa[i]]++;
    else {
      litFreq[257 + LEN_SYM[sa[i]]]++;
      distFreq[DIST_SYM[sb[i]]]++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

function emitBlock(bw, symbols, litLengths, distLengths, isFinal) {
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const allLengths = [];
  for (let i = 0; i < hlit; i++) allLengths.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) allLengths.push(distLengths[i]);
  const rle = rleLengths(allLengths);
  const clenFreq = new Float64Array(19);
  for (const [s] of rle) clenFreq[s]++;
  const clenLengths = codeLengths(clenFreq, 7);
  const clenCodes = canonicalCodes(clenLengths);
  let hclen = 19;
  while (hclen > 4 && clenLengths[CLEN_ORDER[hclen - 1]] === 0) hclen--;

  bw.bits(isFinal ? 1 : 0, 1);
  bw.bits(2, 2);
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  bw.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.bits(clenLengths[CLEN_ORDER[i]], 3);
  for (const [s, ev, eb] of rle) {
    bw.huff(clenCodes[s], clenLengths[s]);
    if (eb > 0) bw.bits(ev, eb);
  }
  const { kind, sa, sb, count } = symbols;
  for (let i = 0; i < count; i++) {
    if (kind[i] === 0) {
      bw.huff(litCodes[sa[i]], litLengths[sa[i]]);
    } else {
      const ls = LEN_SYM[sa[i]];
      bw.huff(litCodes[257 + ls], litLengths[257 + ls]);
      if (LENGTH_EXTRA[ls] > 0) bw.bits(sa[i] - LENGTH_BASE[ls], LENGTH_EXTRA[ls]);
      const ds = DIST_SYM[sb[i]];
      bw.huff(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds] > 0) bw.bits(sb[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.huff(litCodes[256], litLengths[256]);
}

function deflateOptimal(data, maxChain) {
  const matches = findMatches(data, maxChain);
  const bw = new BitWriter();
  const n = data.length;
  const blockSize = 262144;
  const blocks = [];
  for (let s = 0; s < n; s += blockSize) blocks.push([s, Math.min(n, s + blockSize)]);
  if (blocks.length === 0) blocks.push([0, 0]);
  blocks.forEach(([start, end], bi) => {
    // Initial Huffman lengths from a greedy parse, then one optimal DP pass
    // (two for small inputs, where the second pass is cheap).
    let symbols = greedyParse(data, matches, start, end);
    let { litFreq, distFreq } = symbolFreqs(symbols);
    let litLengths = codeLengths(litFreq, 15);
    let distLengths = codeLengths(distFreq, 15);
    const passes = 2;
    for (let it = 0; it < passes; it++) {
      const { litCost, lenCost, distCost } = costsFromLengths(litLengths, distLengths);
      symbols = dpParse(data, matches, start, end, litCost, lenCost, distCost);
      ({ litFreq, distFreq } = symbolFreqs(symbols));
      litLengths = codeLengths(litFreq, 15);
      distLengths = codeLengths(distFreq, 15);
    }
    emitBlock(bw, symbols, litLengths, distLengths, bi === blocks.length - 1);
  });
  const block = bw.finish();
  const adler = adler32(data);
  const out = new Uint8Array(2 + block.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(block, 2);
  out[out.length - 4] = (adler >>> 24) & 0xff;
  out[out.length - 3] = (adler >>> 16) & 0xff;
  out[out.length - 2] = (adler >>> 8) & 0xff;
  out[out.length - 1] = adler & 0xff;
  return out;
}

// ---------- screen & squeeze ----------
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  const cheapChoices = [0, 4, 'minsum', 'pairs', 'entropy'];
  const candidates = [];
  for (const form of forms) {
    const chunks = chunkBytes(form);
    let bestForForm = null;
    let secondForForm = null;
    for (const choice of cheapChoices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunks;
      const cand = { form, choice, data, bytes };
      if (bestForForm === null || bytes < bestForForm.bytes) {
        secondForForm = bestForForm;
        bestForForm = cand;
      } else if (secondForForm === null || bytes < secondForForm.bytes) {
        secondForForm = cand;
      }
    }
    candidates.push(bestForForm);
    if (secondForForm !== null && secondForForm.bytes <= bestForForm.bytes * 1.015) candidates.push(secondForForm);
  }
  candidates.sort((a, b) => a.bytes - b.bytes);
  const bruteTargets = candidates.filter((c, idx) => idx === 0 || c.bytes <= candidates[0].bytes * 1.005);
  for (const cand of bruteTargets) {
    const data = filtered(cand.form.samples, width, height, cand.form.bpp, 'brute');
    const bytes = deflateSync(data, SCREEN).length + chunkBytes(cand.form);
    if (bytes < cand.bytes) { cand.choice = 'brute'; cand.data = data; cand.bytes = bytes; }
  }
  candidates.sort((a, b) => a.bytes - b.bytes);
  const configs = [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_RLE },
    { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  ];
  const finalists = candidates.filter((c, idx) => idx === 0 || (c.bytes <= candidates[0].bytes * 1.015 && c.data.length <= 1100000)).slice(0, 2);
  let bestPng = null;
  for (const cand of finalists) {
    let bestIdat = null;
    for (const cfg of configs) {
      const stream = deflateSync(cand.data, cfg);
      if (bestIdat === null || stream.length < bestIdat.length) bestIdat = stream;
    }
    const maxChain = cand.data.length <= 1000000 ? 160 : cand.data.length <= 2800000 ? 80 : 64;
    const optimal = deflateOptimal(cand.data, maxChain);
    if (optimal.length < bestIdat.length) bestIdat = optimal;
    const png = pngOf(width, height, cand.form.colourType, cand.form.plte, cand.form.trns, bestIdat);
    if (bestPng === null || png.length < bestPng.length) bestPng = png;
  }
  return bestPng;
}

for (const id of readdirSync(I).sort()) {
  const image = decodePng(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
