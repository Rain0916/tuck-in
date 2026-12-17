'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// Minimal zero-dependency PNG + ICO encoder for crisp cross-platform icons
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & (-(c & 1)));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createCanvas(size) {
  const data = Buffer.alloc(size * size * 4);
  const blendPixel = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= size || y >= size || a <= 0) return;
    const idx = (y * size + x) * 4;
    const srcA = Math.min(1, Math.max(0, a));
    const dstA = data[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) return;
    data[idx] = Math.round((r * srcA + data[idx] * dstA * (1 - srcA)) / outA);
    data[idx + 1] = Math.round((g * srcA + data[idx + 1] * dstA * (1 - srcA)) / outA);
    data[idx + 2] = Math.round((b * srcA + data[idx + 2] * dstA * (1 - srcA)) / outA);
    data[idx + 3] = Math.round(outA * 255);
  };

  const fillRoundedRect = (x, y, w, h, rad, r, g, b, a = 1) => {
    const x0 = Math.max(0, Math.floor(x - 1));
    const y0 = Math.max(0, Math.floor(y - 1));
    const x1 = Math.min(size - 1, Math.ceil(x + w + 1));
    const y1 = Math.min(size - 1, Math.ceil(y + h + 1));
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const cx = px + 0.5;
        const cy = py + 0.5;
        const dx = Math.max(x + rad - cx, 0, cx - (x + w - rad));
        const dy = Math.max(y + rad - cy, 0, cy - (y + h - rad));
        const dist = Math.hypot(dx, dy) - rad;
        const cov = Math.max(0, Math.min(1, 0.5 - dist));
        if (cov > 0) blendPixel(px, py, r, g, b, a * cov);
      }
    }
  };

  const strokeRoundedRect = (x, y, w, h, rad, sw, r, g, b, a = 1) => {
    const x0 = Math.max(0, Math.floor(x - sw - 1));
    const y0 = Math.max(0, Math.floor(y - sw - 1));
    const x1 = Math.min(size - 1, Math.ceil(x + w + sw + 1));
    const y1 = Math.min(size - 1, Math.ceil(y + h + sw + 1));
    const half = sw / 2;
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const cx = px + 0.5;
        const cy = py + 0.5;
        const dx = Math.max(x + rad - cx, 0, cx - (x + w - rad));
        const dy = Math.max(y + rad - cy, 0, cy - (y + h - rad));
        const dist = Math.abs(Math.hypot(dx, dy) - rad) - half;
        const cov = Math.max(0, Math.min(1, 0.5 - dist));
        if (cov > 0) blendPixel(px, py, r, g, b, a * cov);
      }
    }
  };

  const fillCircle = (cx, cy, rad, r, g, b, a = 1) => {
    const x0 = Math.max(0, Math.floor(cx - rad - 1));
    const y0 = Math.max(0, Math.floor(cy - rad - 1));
    const x1 = Math.min(size - 1, Math.ceil(cx + rad + 1));
    const y1 = Math.min(size - 1, Math.ceil(cy + rad + 1));
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const dist = Math.hypot(px + 0.5 - cx, py + 0.5 - cy) - rad;
        const cov = Math.max(0, Math.min(1, 0.5 - dist));
        if (cov > 0) blendPixel(px, py, r, g, b, a * cov);
      }
    }
  };

  return { data, fillRoundedRect, strokeRoundedRect, fillCircle };
}

function renderAppIcon(size) {
  const s = size / 256;
  const c = createCanvas(size);
  // Charcoal rounded square base
  c.fillRoundedRect(16 * s, 16 * s, 224 * s, 224 * s, 52 * s, 30, 30, 30, 1);
  c.strokeRoundedRect(18 * s, 18 * s, 220 * s, 220 * s, 50 * s, Math.max(1.5, 4 * s), 82, 82, 82, 1);
  // Left dock column
  c.fillRoundedRect(50 * s, 56 * s, 54 * s, 144 * s, 14 * s, 42, 42, 42, 1);
  c.strokeRoundedRect(50 * s, 56 * s, 54 * s, 144 * s, 14 * s, Math.max(1, 2.5 * s), 108, 108, 108, 0.8);
  // Color tag dots
  c.fillCircle(77 * s, 86 * s, 9.5 * s, 249, 115, 22, 1);
  c.fillCircle(77 * s, 114 * s, 9.5 * s, 239, 68, 68, 1);
  c.fillCircle(77 * s, 142 * s, 9.5 * s, 34, 197, 94, 1);
  c.fillCircle(77 * s, 170 * s, 9.5 * s, 14, 165, 233, 1);
  // Right floating bubble
  c.fillRoundedRect(120 * s, 70 * s, 88 * s, 116 * s, 16 * s, 52, 52, 52, 1);
  c.strokeRoundedRect(120 * s, 70 * s, 88 * s, 116 * s, 16 * s, Math.max(1, 2.5 * s), 132, 132, 132, 0.85);
  // Mini cards inside bubble
  c.fillRoundedRect(136 * s, 88 * s, 24 * s, 22 * s, 5 * s, 226, 226, 226, 0.92);
  c.fillRoundedRect(168 * s, 88 * s, 24 * s, 22 * s, 5 * s, 168, 168, 168, 0.8);
  c.fillRoundedRect(136 * s, 118 * s, 24 * s, 22 * s, 5 * s, 168, 168, 168, 0.8);
  c.fillRoundedRect(168 * s, 118 * s, 24 * s, 22 * s, 5 * s, 212, 212, 212, 0.72);
  c.fillRoundedRect(136 * s, 152 * s, 56 * s, 10 * s, 5 * s, 130, 130, 130, 0.75);
  return encodePng(size, size, c.data);
}

function renderTrayIcon(size, isMacTemplate) {
  const s = size / 32;
  const c = createCanvas(size);
  const fg = isMacTemplate ? [0, 0, 0] : [235, 235, 235];
  // Outer rounded frame
  c.strokeRoundedRect(3 * s, 4 * s, 26 * s, 24 * s, 6 * s, Math.max(1.5, 2.2 * s), fg[0], fg[1], fg[2], 0.95);
  // Left sidebar strip
  c.fillRoundedRect(6.5 * s, 7.5 * s, 6.5 * s, 17 * s, 2.2 * s, fg[0], fg[1], fg[2], 0.92);
  // Right floating cards
  c.fillRoundedRect(16 * s, 8.5 * s, 9.5 * s, 6.5 * s, 2 * s, fg[0], fg[1], fg[2], 0.85);
  c.fillRoundedRect(16 * s, 17 * s, 9.5 * s, 6.5 * s, 2 * s, fg[0], fg[1], fg[2], 0.55);
  return encodePng(size, size, c.data);
}

function renderDragIcon(size) {
  const s = size / 48;
  const c = createCanvas(size);
  c.fillRoundedRect(6 * s, 4 * s, 36 * s, 40 * s, 8 * s, 36, 36, 36, 0.95);
  c.strokeRoundedRect(6 * s, 4 * s, 36 * s, 40 * s, 8 * s, 2 * s, 210, 210, 210, 0.9);
  c.fillRoundedRect(13 * s, 14 * s, 22 * s, 3.5 * s, 1.5 * s, 230, 230, 230, 0.9);
  c.fillRoundedRect(13 * s, 22 * s, 16 * s, 3.5 * s, 1.5 * s, 180, 180, 180, 0.8);
  c.fillRoundedRect(13 * s, 30 * s, 19 * s, 3.5 * s, 1.5 * s, 150, 150, 150, 0.7);
  return encodePng(size, size, c.data);
}

function encodeIco(pngBuffers) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;
  for (const { size, buf } of pngBuffers) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += buf.length;
  }
  return Buffer.concat([header, ...dirEntries, ...pngBuffers.map(p => p.buf)]);
}

const outDir = __dirname;
const png256 = renderAppIcon(256);
const png64 = renderAppIcon(64);
const png32 = renderAppIcon(32);
const png16 = renderAppIcon(16);

fs.writeFileSync(path.join(outDir, 'app-icon.png'), png256);
fs.writeFileSync(
  path.join(outDir, 'app-icon.ico'),
  encodeIco([
    { size: 16, buf: png16 },
    { size: 32, buf: png32 },
    { size: 64, buf: png64 },
    { size: 256, buf: png256 },
  ])
);
fs.writeFileSync(path.join(outDir, 'tray-icon.png'), renderTrayIcon(32, false));
fs.writeFileSync(path.join(outDir, 'tray-iconTemplate.png'), renderTrayIcon(18, true));
fs.writeFileSync(path.join(outDir, 'tray-iconTemplate@2x.png'), renderTrayIcon(36, true));
fs.writeFileSync(path.join(outDir, 'drag-icon.png'), renderDragIcon(48));

console.log('Generated icons in', outDir);
