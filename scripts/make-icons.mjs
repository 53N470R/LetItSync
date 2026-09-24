// Renders the PNG app icons (same design as public/icons/icon.svg) without any dependencies.
import fs from 'node:fs';
import zlib from 'node:zlib';

const bars = [[118, 206, 44, 100], [190, 146, 44, 220], [262, 106, 44, 300], [334, 176, 44, 160]];
const inRoundRect = (x, y, rx, ry, w, h, r) => {
  if (x < rx || y < ry || x > rx + w || y > ry + h) return false;
  const cx = Math.min(Math.max(x, rx + r), rx + w - r);
  const cy = Math.min(Math.max(y, ry + r), ry + h - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};

function render(size, maskable) {
  const ss = 3; const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
      const u = ((x + (sx + 0.5) / ss) / size) * 512;
      const v = ((y + (sy + 0.5) / ss) / size) * 512;
      if (!maskable && !inRoundRect(u, v, 0, 0, 512, 512, 120)) continue;
      let c = [0xff, 0x6a, 0x3d];
      const k = maskable ? 0.8 : 1; const uu = 256 + (u - 256) / k; const vv = 256 + (v - 256) / k;
      if (bars.some(([bx, by, bw, bh]) => inRoundRect(uu, vv, bx, by, bw, bh, 22))) c = [255, 255, 255];
      r += c[0]; g += c[1]; b += c[2]; a += 255;
    }
    const n = ss * ss; const i = (y * size + x) * 4;
    const cov = a / n;
    px[i] = cov ? r / (a / 255) : 0; px[i + 1] = cov ? g / (a / 255) : 0; px[i + 2] = cov ? b / (a / 255) : 0; px[i + 3] = cov;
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

fs.writeFileSync(new URL('../public/icons/icon-192.png', import.meta.url), render(192, true));
fs.writeFileSync(new URL('../public/icons/icon-512.png', import.meta.url), render(512, true));
console.log('Icons written.');
