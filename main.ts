// png-squeeze entry: lossless PNG re-encoder.
// Reads /input/<id>/image.png (MAKEFUN_INPUT_DIR), writes the same pixels to
// /output/<id>/image.png (MAKEFUN_OUTPUT_DIR) in as few bytes as possible:
// picks the cheapest colour type (palette / grey / grey+alpha / RGB / RGBA),
// per-row filter selection, and zlib level 9. Deterministic output.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------- CRC32 ----------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf: Buffer): number {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

// ---------- PNG decode (8-bit, non-interlaced) ----------
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

interface Image { w: number; h: number; rgba: Buffer }

function decode(buf: Buffer): Image {
  let w = 0, h = 0, depth = 0, ctype = 0, interlace = 0;
  const idat: Buffer[] = [];
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  let off = 8;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; ctype = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'PLTE') plte = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    off += 12 + len;
  }
  if (depth !== 8 || interlace !== 0) throw new Error('unsupported png');
  const chans = ctype === 6 ? 4 : ctype === 2 ? 3 : ctype === 4 ? 2 : 1;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * chans;
  const out = Buffer.alloc(h * stride);
  let prev: Buffer | null = null;
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const dst = out.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= chans ? dst[i - chans] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= chans ? prev[i - chans] : 0;
      const v = row[i];
      dst[i] = (v + (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c))) & 0xff;
    }
    prev = dst;
  }
  // expand to RGBA
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0, n = w * h; i < n; i++) {
    const s = i * chans, d = i * 4;
    if (ctype === 6) { rgba[d] = out[s]; rgba[d + 1] = out[s + 1]; rgba[d + 2] = out[s + 2]; rgba[d + 3] = out[s + 3]; }
    else if (ctype === 2) { rgba[d] = out[s]; rgba[d + 1] = out[s + 1]; rgba[d + 2] = out[s + 2]; rgba[d + 3] = 255; }
    else if (ctype === 0) { rgba[d] = rgba[d + 1] = rgba[d + 2] = out[s]; rgba[d + 3] = 255; }
    else if (ctype === 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = out[s]; rgba[d + 3] = out[s + 1]; }
    else if (ctype === 3) {
      const idx = out[s];
      rgba[d] = plte![idx * 3]; rgba[d + 1] = plte![idx * 3 + 1]; rgba[d + 2] = plte![idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { w, h, rgba };
}

// ---------- filtering ----------
function filteredVariants(row: Buffer, prev: Buffer | null, bpp: number): Buffer[] {
  const n = row.length;
  const res: Buffer[] = [];
  // 0 none
  res.push(Buffer.from(row));
  // 1 sub
  const sub = Buffer.alloc(n);
  for (let i = 0; i < n; i++) sub[i] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 0xff;
  res.push(sub);
  // 2 up
  const up = Buffer.alloc(n);
  for (let i = 0; i < n; i++) up[i] = (row[i] - (prev ? prev[i] : 0)) & 0xff;
  res.push(up);
  // 3 average
  const avg = Buffer.alloc(n);
  for (let i = 0; i < n; i++) avg[i] = (row[i] - (((i >= bpp ? row[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1)) & 0xff;
  res.push(avg);
  // 4 paeth
  const pae = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    pae[i] = (row[i] - paeth(a, b, c)) & 0xff;
  }
  res.push(pae);
  return res;
}
function sad(buf: Buffer): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) { const v = buf[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function entropyScore(buf: Buffer, hist: Int32Array): number {
  hist.fill(0);
  for (let i = 0; i < buf.length; i++) hist[buf[i]]++;
  let s = 0;
  for (let i = 0; i < 256; i++) { const c = hist[i]; if (c) s += c * Math.log2(c); }
  return s; // lower (more negative spread) ~ higher entropy; we pick max of -s => use -s
}
function buildFiltered(rows: Buffer[], w: number, h: number, bpp: number, mode: number): Buffer {
  const stride = w * bpp;
  const out = Buffer.alloc(h * (stride + 1));
  const hist = new Int32Array(256);
  let prev: Buffer | null = null;
  for (let y = 0; y < h; y++) {
    const row = rows[y];
    const variants = filteredVariants(row, prev, bpp);
    let best = 0, bestScore = Infinity;
    if (mode === 4) best = 4;
    else {
      for (let f = 0; f < 5; f++) {
        const sc = mode === 0 ? sad(variants[f]) : -entropyScore(variants[f], hist);
        if (sc < bestScore) { bestScore = sc; best = f; }
      }
    }
    const o = y * (stride + 1);
    out[o] = best;
    variants[best].copy(out, o + 1);
    prev = row;
  }
  return out;
}

// ---------- PNG encode ----------
function encode(w: number, h: number, ctype: number, rowsData: Buffer[], bpp: number, plte: Buffer | null, trns: Buffer | null): Buffer {
  const rows: Buffer[] = rowsData;
  const tries: Buffer[] = [];
  const modes = rowsData.length && w * bpp >= 4096 ? [0, 1, 4] : [0, 4];
  for (const mode of modes) {
    const filt = buildFiltered(rows, w, h, bpp, mode);
    tries.push(deflateSync(filt, { level: 9, strategy: constants.Z_FILTERED, memLevel: 9 }));
    if (mode === 0) tries.push(deflateSync(filt, { level: 9, memLevel: 9 }));
  }
  let best = tries[0];
  for (const t of tries) if (t.length < best.length) best = t;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = ctype; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts: Buffer[] = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', best));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function rowsOf(img: Image, layout: (px: Buffer, i: number) => number[], bpp: number): Buffer[] {
  const { w, h, rgba } = img;
  const rows: Buffer[] = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(w * bpp);
    for (let x = 0; x < w; x++) {
      const vals = layout(rgba, (y * w + x) * 4);
      for (let k = 0; k < bpp; k++) row[x * bpp + k] = vals[k];
    }
    rows.push(row);
  }
  return rows;
}

function squeeze(img: Image): Buffer {
  const { w, h, rgba } = img;
  const n = w * h;
  const counts = new Map<number, number>();
  let opaque = true, grey = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    const key = (r << 24) | (g << 16) | (b << 8) | a;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (counts.size > 256 && !opaque && grey) { /* keep scanning cheaply */ }
  }
  const candidates: Buffer[] = [];
  if (counts.size <= 256) {
    const colors = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]);
    const index = new Map<number, number>();
    const plte = Buffer.alloc(colors.length * 3);
    const alphas: number[] = [];
    colors.forEach(([key], i) => {
      index.set(key, i);
      plte[i * 3] = (key >>> 24) & 0xff; plte[i * 3 + 1] = (key >>> 16) & 0xff; plte[i * 3 + 2] = (key >>> 8) & 0xff;
      alphas.push(key & 0xff);
    });
    let trns: Buffer | null = null;
    if (!opaque) {
      let last = alphas.length - 1;
      while (last >= 0 && alphas[last] === 255) last--;
      trns = Buffer.from(alphas.slice(0, last + 1));
    }
    const rows = rowsOf(img, (px, i) => [index.get((px[i] << 24) | (px[i + 1] << 16) | (px[i + 2] << 8) | px[i + 3])!], 1);
    candidates.push(encode(w, h, 3, rows, 1, plte, trns));
  }
  if (grey && opaque) candidates.push(encode(w, h, 0, rowsOf(img, (px, i) => [px[i]], 1), 1, null, null));
  if (grey && !opaque) candidates.push(encode(w, h, 4, rowsOf(img, (px, i) => [px[i], px[i + 3]], 2), 2, null, null));
  if (opaque) candidates.push(encode(w, h, 2, rowsOf(img, (px, i) => [px[i], px[i + 1], px[i + 2]], 3), 3, null, null));
  candidates.push(encode(w, h, 6, rowsOf(img, (px, i) => [px[i], px[i + 1], px[i + 2], px[i + 3]], 4), 4, null, null));
  let best = candidates[0];
  for (const c of candidates) if (c.length < best.length) best = c;
  return best;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const img = decode(readFileSync(join(I, id, 'image.png')));
  const out = squeeze(img);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
