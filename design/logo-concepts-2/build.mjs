// Draws the five road-trip logo concepts (Convoy, Pulse, Rearview, Ripple, One Beat)
// as static SVG files plus an animated comparison page.
// Run: node design/logo-concepts-2/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const INK = '#16161a', CREAM = '#f6f5f2', ORANGE = '#ff6a3d', ASPHALT = '#26262c', GLASS = '#1d1d22';
const r1 = (n) => Math.round(n * 10) / 10;
const frame = (bg, body, defs = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${defs ? `<defs>${defs}</defs>` : ''}<rect width="512" height="512" rx="112" fill="${bg}"/>${body}</svg>`;
const line = (pts) => `M${pts.map(([x, y]) => `${r1(x)},${r1(y)}`).join('L')}`;
const range = (a, b, step) => { const out = []; for (let v = a; v <= b + 1e-9; v += step) out.push(v); return out; };

// 1. THE CONVOY: three cars on one road; the light between them draws a single waveform.
function convoy(id, animated) {
  // Cars sit level on the wave's peaks and valleys; the light between them is the wave itself.
  const y = (x) => 262 - 46 * Math.cos((Math.PI * (x - 100)) / 156); // peak, valley, peak under the cars
  const cars = [100, 256, 412];
  const half = 38; // half a car length at this scale
  // The light between two cars is a small sound wave riding the road's curve, calm at both ends.
  const beam = (from, to, fadeOut) => range(from, to, 1.5).map((x) => {
    const t = (x - from) / (to - from);
    const env = fadeOut ? Math.sin(Math.PI * Math.min(t, 0.5)) : Math.sin(Math.PI * t);
    return [x, y(x) - 15 * env * Math.sin((2 * Math.PI * (x - from)) / 17)];
  });
  const beams = [];
  cars.forEach((cx, i) => {
    const last = i === cars.length - 1;
    const from = cx + half; const to = last ? 492 : cars[i + 1] - half;
    beams.push({ d: line(beam(from, to, last)), last });
  });
  const car = (cx) => {
    return `<g transform="translate(${cx} ${r1(y(cx))}) scale(1.0)">
      <path d="M-38,-2 Q-38,-12 -28,-12 L-15,-12 L-5,-27 L15,-27 L27,-12 L32,-12 Q38,-12 38,-4 L38,8 Q38,12 34,12 L-34,12 Q-38,12 -38,8 Z" fill="${ORANGE}"/>
      <path d="M-11,-13 L-3,-23 L13,-23 L21,-13 Z" fill="${INK}"/>
      <circle cx="-22" cy="13" r="7" fill="${INK}" stroke="${ORANGE}" stroke-width="4"/>
      <circle cx="22" cy="13" r="7" fill="${INK}" stroke="${ORANGE}" stroke-width="4"/>
      <circle cx="36" cy="-3" r="3.5" fill="${CREAM}"/>
    </g>`;
  };
  const defs = `<linearGradient id="${id}-fade" x1="0" x2="1"><stop offset="0" stop-color="${CREAM}"/><stop offset="1" stop-color="${CREAM}" stop-opacity="0"/></linearGradient>`;
  const anim = animated ? `<animate attributeName="stroke-dashoffset" from="0" to="-36" dur="0.9s" repeatCount="indefinite"/>` : '';
  const beamSvg = beams.map((b) => `<path d="${b.d}" fill="none" stroke="${b.last ? `url(#${id}-fade)` : CREAM}" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"${animated ? ' stroke-dasharray="24 12"' : ''}>${anim}</path>`).join('');
  return frame(INK, beamSvg + cars.map(car).join(''), defs);
}

// 2. THE PULSE: a ring broken into pieces, one per phone. When everyone connects it closes.
function pulse(id, animated) {
  const r = 150; const C = 2 * Math.PI * r; const n = 6; const gap = 26;
  const dash = `${r1(C / n - gap)} ${gap}`;
  const closed = `${r1(C / n)} 0`;
  const anim = animated
    ? `<animate attributeName="stroke-dasharray" values="${dash};${dash};${closed};${closed};${dash}" keyTimes="0;0.25;0.55;0.85;1" dur="3.2s" repeatCount="indefinite"/>`
    : '';
  const core = animated
    ? `<animate attributeName="r" values="46;46;58;58;46" keyTimes="0;0.25;0.55;0.85;1" dur="3.2s" repeatCount="indefinite"/>`
    : '';
  return frame(ORANGE, `<circle cx="256" cy="256" r="${r}" fill="none" stroke="${CREAM}" stroke-width="44" stroke-dasharray="${dash}" transform="rotate(-90 256 256)" stroke-dashoffset="${r1(-gap / 2)}">${anim}</circle>
    <circle cx="256" cy="256" r="46" fill="${INK}">${core}</circle>`);
}

// 3. THE REARVIEW: a rearview mirror; the road behind you carries a waveform on the horizon.
function rearview(id, animated) {
  const x0 = 76, x1 = 436, top = 160, h = 200, horizon = 262;
  const env = (x) => Math.exp(-(((x - 256) / 105) ** 2));
  const phase = animated ? '' : '';
  const wave = line(range(x0 + 10, x1 - 10, 2).map((x) => [x, horizon - 58 * env(x) * Math.sin((2 * Math.PI * (x - 256)) / 64)]));
  const dashes = [[346, 16, 10], [318, 12, 8], [298, 9, 6], [283, 7, 4.5]]
    .map(([cy, hgt, w]) => `<rect x="${r1(256 - w / 2)}" y="${cy - hgt / 2}" width="${w}" height="${hgt}" rx="2" fill="${CREAM}" opacity=".8"/>`).join('');
  const clip = `<clipPath id="${id}-glass"><rect x="${x0}" y="${top}" width="${x1 - x0}" height="${h}" rx="${h / 2}"/></clipPath>`;
  const anim = animated ? `<animateTransform attributeName="transform" type="translate" values="0 0; -64 0" dur="1.2s" repeatCount="indefinite"/>` : '';
  const waveSvg = animated
    ? `<g>${anim}<path d="${line(range(x0 - 60, x1 + 70, 2).map((x) => [x, horizon - 58 * env(x) * Math.sin((2 * Math.PI * (x - 256)) / 64)]))}" fill="none" stroke="${ORANGE}" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/></g>`
    : `<path d="${wave}" fill="none" stroke="${ORANGE}" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>`;
  void phase;
  return frame(INK, `
    <rect x="236" y="92" width="40" height="78" rx="12" fill="${CREAM}"/>
    <g clip-path="url(#${id}-glass)">
      <rect x="${x0}" y="${top}" width="${x1 - x0}" height="${h}" fill="${GLASS}"/>
      <polygon points="150,${top + h} 362,${top + h} 262,${horizon} 250,${horizon}" fill="${ASPHALT}"/>
      ${dashes}
      ${waveSvg}
    </g>
    <rect x="${x0}" y="${top}" width="${x1 - x0}" height="${h}" rx="${h / 2}" fill="none" stroke="${CREAM}" stroke-width="20"/>`, clip);
}

// 4. THE RIPPLE: the host in the middle; each ring, made of sound waves, is another phone.
function ripple(id, animated) {
  const ring = (R, k, amp, w, op, delay) => {
    const pts = range(0, 360, 2).map((deg) => {
      const t = (deg * Math.PI) / 180;
      const rr = R + amp * Math.sin(k * t);
      return [256 + rr * Math.cos(t), 256 + rr * Math.sin(t)];
    });
    const anim = animated
      ? `<animateTransform attributeName="transform" type="scale" additive="sum" values="0.82;1.08" dur="2.4s" begin="${delay}s" repeatCount="indefinite"/><animate attributeName="opacity" values="0;${op};0" dur="2.4s" begin="${delay}s" repeatCount="indefinite"/>`
      : '';
    // Scale around the centre: move to origin, scale (animated), move back.
    return `<g transform="translate(256 256)"><g>${anim}<path transform="translate(-256 -256)" d="${line(pts)}Z" fill="none" stroke="${INK}" stroke-width="${w}" stroke-linejoin="round" opacity="${animated ? 1 : op}"/></g></g>`;
  };
  return frame(CREAM, `
    ${ring(108, 7, 4, 18, 1, 0)}
    ${ring(158, 9, 4, 13, 0.6, 0.8)}
    ${ring(206, 11, 4, 9, 0.3, 1.6)}
    <circle cx="256" cy="256" r="46" fill="${ORANGE}"/>`);
}

// 5. THE ONE BEAT: a heartbeat line whose spike is a road running to the horizon.
function oneBeat(id, animated) {
  const beat = 'M52,300 H168 L186,324 L256,108 L326,324 L344,300 H460';
  const dashes = [[296, 22, 11], [258, 18, 9], [226, 14, 7], [200, 10, 5.5], [180, 7, 4]]
    .map(([cy, hgt, w]) => `<rect x="${r1(256 - w / 2)}" y="${cy - hgt / 2}" width="${w}" height="${hgt}" rx="2" fill="${ORANGE}"/>`).join('');
  const draw = animated
    ? ` pathLength="1" stroke-dasharray="1 1"><animate attributeName="stroke-dashoffset" values="1;0;0;-1" keyTimes="0;0.45;0.75;1" dur="2.6s" repeatCount="indefinite"/></path>`
    : '/>';
  return frame(INK, `
    <polygon points="192,318 256,120 320,318" fill="${ASPHALT}"/>
    ${dashes}
    <path d="${beat}" fill="none" stroke="${CREAM}" stroke-width="24" stroke-linecap="round" stroke-linejoin="round"${draw}`);
}

const concepts = [
  ['convoy', 'The Convoy', convoy, 'Three cars on one road. The light running between them is a single waveform: from far away it reads as a convoy, up close it is music. Many vehicles, one rhythm.'],
  ['pulse', 'The Pulse', pulse, 'One ring broken into pieces, one per phone. On the page it animates: the gaps close as everyone connects and the centre swells into sound.'],
  ['rearview', 'The Rearview', rearview, 'A rearview mirror. In the glass, the road runs behind you and a waveform rises on the horizon. Driving plus music, no music note needed.'],
  ['ripple', 'The Ripple', ripple, 'The orange host in the middle; every ring, drawn as a sound wave, is another phone. Animated, new ripples keep spreading out like people joining.'],
  ['one-beat', 'The One Beat', oneBeat, 'A heartbeat line whose spike is a road running to the horizon. Every phone shows the same pulse at the same moment: one beat, everyone.'],
];

for (const [slug, , make] of concepts) fs.writeFileSync(path.join(here, `${slug}.svg`), make(slug, false));

let n = 0;
const inst = (make, slug, animated = false) => make(`${slug}-${n++}`, animated);
const card = ([slug, name, make, idea], i) => `
<article class="card">
  <div class="hero">${inst(make, slug, true)}</div>
  <div class="meta">
    <div class="num">0${i + 1}</div>
    <h2>${name}</h2>
    <p>${idea}</p>
    <div class="sizes">
      <span class="sz"><i style="width:64px">${inst(make, slug)}</i>app icon</span>
      <span class="sz"><i style="width:32px">${inst(make, slug)}</i>tab</span>
      <span class="sz"><i style="width:18px">${inst(make, slug)}</i>favicon</span>
      <span class="sz on-light"><i style="width:40px">${inst(make, slug)}</i>on light</span>
      <span class="sz phone"><i>${inst(make, slug)}<b>LetItSync</b></i>home screen</span>
    </div>
    <code>design/logo-concepts-2/${slug}.svg</code>
  </div>
</article>`;

fs.writeFileSync(path.join(here, 'index.html'), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>LetItSync road-trip logos</title>
<style>
:root{--bg:#0e0e0f;--card:#161618;--line:#26262a;--text:#f2f2f3;--muted:#a3a3ab;--light:#f6f5f2}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:32px 16px 64px}
header{max-width:1100px;margin:0 auto 28px}
h1{margin:0 0 6px;font-size:26px;letter-spacing:-.01em}
header p{margin:0;color:var(--muted)}
.grid{max-width:1100px;margin:0 auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;display:flex;flex-direction:column}
.hero{padding:28px;display:grid;place-items:center;border-bottom:1px solid var(--line);background:#2e2e34}
.hero svg{width:200px;height:200px;display:block}
.meta{padding:18px 20px 20px}
.num{font:600 12px ui-monospace,Menlo,Consolas,monospace;color:#ff6a3d;letter-spacing:.1em}
h2{margin:2px 0 6px;font-size:19px}
.meta p{margin:0 0 14px;color:var(--muted);font-size:14px}
.sizes{display:flex;align-items:flex-end;gap:16px;flex-wrap:wrap;margin-bottom:12px}
.sz{display:flex;flex-direction:column;align-items:center;gap:6px;font-size:11px;color:var(--muted)}
.sz i{display:block}
.sz svg{width:100%;height:auto;display:block}
.sz.on-light i{background:var(--light);padding:8px;border-radius:10px;box-sizing:content-box}
.sz.phone i{width:74px;padding:10px 12px 6px;border-radius:12px;background:linear-gradient(160deg,#3a4a6b,#6b3a5a);font-style:normal;text-align:center}
.sz.phone i svg{width:50px;margin:0 auto 4px;filter:drop-shadow(0 2px 4px rgba(0,0,0,.35))}
.sz.phone b{display:block;font-size:10px;font-weight:500;color:#fff}
code{font:12px ui-monospace,Menlo,Consolas,monospace;color:var(--muted)}
</style></head><body>
<header><h1>LetItSync road-trip logos</h1><p>Your five ideas, drawn. The large versions are animated; the small ones show app-icon, tab and favicon sizes, a light background, and a phone home screen.</p></header>
<main class="grid">${concepts.map(card).join('')}</main>
</body></html>`);

console.log('Wrote', fs.readdirSync(here).join(', '));
