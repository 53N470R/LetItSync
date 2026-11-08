// Renders the LetItSync "Tin Cans" icon: public/icons/icon.svg plus the PNG app icons,
// with no dependencies. Two orange tin-can phones joined by a string that is a sound wave.
// Run: npm run icons
import fs from 'node:fs';
import zlib from 'node:zlib';

const CREAM = [0xf6, 0xf5, 0xf2], INK = [0x16, 0x16, 0x1a], ORANGE = [0xff, 0x6a, 0x3d], ORANGE_DK = [0xd9, 0x48, 0x1f];
const hex = (c) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;

// Geometry in a 512 x 512 box.
const string = [];
for (let x = 166; x <= 346; x += 3) string.push([x, 256 - 34 * Math.sin(((x - 166) / 90) * 2 * Math.PI)]);
const STRING_W = 13;
const can = (mouth, dir) => {
  const back = mouth - dir * 86;
  return { quad: [[mouth, 188], [mouth, 324], [back, 298], [back, 214]], ellipse: { cx: mouth, cy: 256, rx: 15, ry: 68 } };
};
const cans = [can(150, 1), can(362, -1)];

// ------------------------------------------------------------------- SVG --
const r1 = (n) => Math.round(n * 10) / 10;
const svg = (rounded) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512"${rounded ? ' rx="112"' : ''} fill="${hex(CREAM)}"/>
  <path d="M${string.map(([x, y]) => `${x},${r1(y)}`).join('L')}" fill="none" stroke="${hex(INK)}" stroke-width="${STRING_W}" stroke-linecap="round" stroke-linejoin="round"/>
  ${cans.map((c) => `<polygon points="${c.quad.map((p) => p.join(',')).join(' ')}" fill="${hex(ORANGE)}"/>
  <ellipse cx="${c.ellipse.cx}" cy="${c.ellipse.cy}" rx="${c.ellipse.rx}" ry="${c.ellipse.ry}" fill="${hex(ORANGE_DK)}"/>`).join('\n  ')}
</svg>
`;

// ------------------------------------------------------------ rasterizer --
function inPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]; const [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function nearString(x, y) {
  if (x < 150 || x > 362 || Math.abs(y - 256) > 48) return false;
  const r2 = (STRING_W / 2) ** 2;
  for (let i = 0; i < string.length - 1; i++) {
    const [ax, ay] = string[i]; const [bx, by] = string[i + 1];
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    const px = ax + t * dx - x, py = ay + t * dy - y;
    if (px * px + py * py <= r2) return true;
  }
  return false;
}
function colorAt(x, y) {
  let c = CREAM; // later layers win, like the SVG
  if (nearString(x, y)) c = INK;
  for (const k of cans) {
    if (inPolygon(x, y, k.quad)) c = ORANGE;
    const { cx, cy, rx, ry } = k.ellipse;
    if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) c = ORANGE_DK;
  }
  return c;
}

// Full-bleed square: phones cut their own icon shape (and it doubles as a "maskable" icon;
// everything important sits well inside the safe circle).
function render(size) {
  const ss = 4; const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = colorAt(((x + (sx + 0.5) / ss) / size) * 512, ((y + (sy + 0.5) / ss) / size) * 512);
          r += c[0]; g += c[1]; b += c[2];
        }
      }
      const i = (y * size + x) * 4; const n = ss * ss;
      px[i] = Math.round(r / n); px[i + 1] = Math.round(g / n); px[i + 2] = Math.round(b / n); px[i + 3] = 255;
    }
  }
  return png(size, px);
}

function png(size, px) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const out = (f) => new URL(`../public/icons/${f}`, import.meta.url);
fs.writeFileSync(out('icon.svg'), svg(true));
fs.writeFileSync(out('icon-192.png'), render(192));
fs.writeFileSync(out('icon-512.png'), render(512));
console.log('Icons written: icon.svg, icon-192.png, icon-512.png');
