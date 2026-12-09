// Generates the PWA's PNG icons (a white check mark on a teal tile) without
// any image libraries: shapes are rasterized with 4x4 supersampling and
// written out with a minimal PNG encoder.
//
// Usage: node scripts/make-icons.js

import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
const BACKGROUND = [15, 118, 110];
const FOREGROUND = [255, 255, 255];
const CHECK = [[0.28, 0.52], [0.44, 0.68], [0.73, 0.36]];
const STROKE = 0.085;

function distanceToSegment(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function inRoundedSquare(x, y, radius) {
  const cx = Math.min(Math.max(x, radius), 1 - radius);
  const cy = Math.min(Math.max(y, radius), 1 - radius);
  return Math.hypot(x - cx, y - cy) <= radius;
}

function drawIcon(size, { fullBleed }) {
  const radius = fullBleed ? 0 : 0.22;
  const scale = fullBleed ? 0.8 : 1; // keep the mark inside the maskable safe zone
  const points = CHECK.map(([x, y]) => [0.5 + (x - 0.5) * scale, 0.5 + (y - 0.5) * scale]);
  const stroke = STROKE * scale;
  const ss = 4;
  const pixels = Buffer.alloc(size * size * 4);

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bg = 0, fg = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) / size;
          const y = (py + (sy + 0.5) / ss) / size;
          if (!inRoundedSquare(x, y, radius)) continue;
          bg++;
          const d = Math.min(distanceToSegment(x, y, points[0], points[1]), distanceToSegment(x, y, points[1], points[2]));
          if (d <= stroke / 2) fg++;
        }
      }
      const i = (py * size + px) * 4;
      const mix = bg ? fg / bg : 0;
      for (let c = 0; c < 3; c++) pixels[i + c] = Math.round(BACKGROUND[c] * (1 - mix) + FOREGROUND[c] * mix);
      pixels[i + 3] = Math.round((bg / (ss * ss)) * 255);
    }
  }
  return encodePng(size, size, pixels);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // no filter
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <rect width="100" height="100" rx="22" fill="rgb(${BACKGROUND})"/>
  <path d="M${CHECK.map(([x, y]) => `${x * 100} ${y * 100}`).join(' L')}" fill="none" stroke="#fff" stroke-width="${STROKE * 100}" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;

mkdirSync(OUT_DIR, { recursive: true });
const outputs = {
  'icon-192.png': drawIcon(192, { fullBleed: false }),
  'icon-512.png': drawIcon(512, { fullBleed: false }),
  'icon-maskable-512.png': drawIcon(512, { fullBleed: true }),
  'apple-touch-icon.png': drawIcon(180, { fullBleed: true }),
  'icon.svg': SVG,
};
for (const [name, content] of Object.entries(outputs)) {
  writeFileSync(path.join(OUT_DIR, name), content);
  console.log(`wrote public/icons/${name}`);
}
