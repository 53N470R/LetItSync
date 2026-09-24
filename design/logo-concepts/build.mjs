// Generates the five LetItSync logo concepts as SVG files plus a comparison page.
// Run: node design/logo-concepts/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const INK = '#16161a', CREAM = '#f6f5f2', ORANGE = '#ff6a3d', ORANGE_DK = '#d9481f', DIM = '#2a2a30';
const frame = (bg, body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="${bg}"/>${body}</svg>`;
const r1 = (n) => Math.round(n * 10) / 10;

// 1. Interlock: two rows of equalizer bars that mesh like zipper teeth.
function interlock() {
  const top = [76, 156, 236, 316, 396].map((x, i) =>
    `<rect x="${x}" y="100" width="40" height="${[150, 215, 250, 195, 135][i]}" rx="20" fill="${CREAM}"/>`);
  const bot = [116, 196, 276, 356].map((x, i) => {
    const h = [165, 240, 205, 235][i];
    return `<rect x="${x}" y="${412 - h}" width="40" height="${h}" rx="20" fill="${ORANGE}"/>`;
  });
  return frame(INK, top.join('') + bot.join(''));
}

// 2. Shared Record: one vinyl cut into four slices (four devices); the grooves still line up.
function record(id) {
  const grooves = [178, 160, 142, 108, 92]
    .map((r) => `<circle cx="256" cy="256" r="${r}" fill="none" stroke="${DIM}" stroke-width="3"/>`).join('');
  const disc = `<g id="${id}-disc"><circle cx="256" cy="256" r="194" fill="${INK}"/>${grooves}`
    + `<circle cx="256" cy="256" r="125" fill="none" stroke="${ORANGE}" stroke-width="7"/>`
    + `<circle cx="256" cy="256" r="58" fill="${ORANGE}"/><circle cx="256" cy="256" r="11" fill="${CREAM}"/></g>`;
  // Three pie slices (not four, which reads as a crosshair), each nudged outward along its middle.
  const rad = (d) => (d * Math.PI) / 180;
  const pt = (deg, r) => `${r1(256 + r * Math.cos(rad(deg)))},${r1(256 + r * Math.sin(rad(deg)))}`;
  const wedges = [[-90, 30], [30, 150], [150, 270]];
  const clips = wedges.map(([a, b], i) =>
    `<clipPath id="${id}-q${i}"><polygon points="256,256 ${pt(a, 400)} ${pt((a + b) / 2, 400)} ${pt(b, 400)}"/></clipPath>`).join('');
  const slices = wedges.map(([a, b], i) => {
    const mid = rad((a + b) / 2);
    return `<g transform="translate(${r1(10 * Math.cos(mid))} ${r1(10 * Math.sin(mid))})"><use href="#${id}-disc" clip-path="url(#${id}-q${i})"/></g>`;
  }).join('');
  return frame(CREAM, `<defs>${disc}${clips}</defs>${slices}`);
}

// 3. Phase Lock: two waves start out of step and lock into one line.
function phase() {
  const wave = (lag) => {
    const pts = [];
    for (let x = 70; x <= 442; x += 3) {
      const t = Math.min(1, Math.max(0, (x - 70) / 250));
      const s = t * t * (3 - 2 * t); // smoothstep: the lag eases to zero
      pts.push(`${x},${r1(256 - 78 * Math.sin(((x - 70) / 124) * 2 * Math.PI + lag * (1 - s)))}`);
    }
    return `M${pts.join('L')}`;
  };
  const stroke = (d, c) => `<path d="${d}" fill="none" stroke="${c}" stroke-width="26" stroke-linecap="round" stroke-linejoin="round"/>`;
  return frame(INK, stroke(wave(Math.PI * 0.9), CREAM) + stroke(wave(0), ORANGE));
}

// 4. Crowd: every dot is a listener; together they draw one equalizer. The orange dot is you.
function crowd() {
  const heights = [2, 4, 6, 7, 5, 3, 2];
  let dots = '';
  for (let i = 0; i < 7; i++) {
    for (let j = 0; j < 7; j++) {
      const lit = 7 - j <= heights[i];
      const you = i === 3 && j === 0;
      dots += `<circle cx="${256 + (i - 3) * 54}" cy="${256 + (j - 3) * 54}" r="${lit ? 19 : 9}" fill="${you ? ORANGE : lit ? CREAM : DIM}"/>`;
    }
  }
  return frame(INK, dots);
}

// 5. Tin Cans: the childhood string phone, where the string is a sound wave.
function cans() {
  const can = (mouth, dir) => {
    const back = mouth - dir * 86;
    return `<polygon points="${mouth},188 ${mouth},324 ${back},298 ${back},214" fill="${ORANGE}"/>`
      + `<ellipse cx="${mouth}" cy="256" rx="15" ry="68" fill="${ORANGE_DK}"/>`;
  };
  const pts = [];
  for (let x = 166; x <= 346; x += 3) pts.push(`${x},${r1(256 - 34 * Math.sin(((x - 166) / 90) * 2 * Math.PI))}`);
  return frame(CREAM, `<path d="M${pts.join('L')}" fill="none" stroke="${INK}" stroke-width="13" stroke-linecap="round" stroke-linejoin="round"/>`
    + can(150, 1) + can(362, -1));
}

const concepts = [
  ['interlock', 'Interlock', interlock, 'Two rows of equalizer bars mesh like zipper teeth. Each phone is one side of the zip, and the music only works when they lock together.'],
  ['shared-record', 'Shared Record', record, 'One vinyl record cut into slices, one per device. The orange groove still runs straight across every cut: many pieces, one song.'],
  ['phase-lock', 'Phase Lock', phase, 'Two sound waves start out of step, then slide into each other until only one line is left. It is exactly what the app does.'],
  ['crowd', 'Crowd', crowd, 'Every dot is a listener. Lit up together they draw an equalizer. The single orange dot at the peak is you.'],
  ['tin-cans', 'Tin Cans', cans, 'The string phone every kid made with a friend, except the string is a sound wave. Warm, playful, and clearly about people connecting.'],
];

for (const [slug, , make] of concepts) fs.writeFileSync(path.join(here, `${slug}.svg`), make(slug));

// Each preview needs unique ids (the record uses <use>), so every instance gets its own suffix.
let n = 0;
const inst = (make, slug) => make(`${slug}-${n++}`);

const card = ([slug, name, make, idea], i) => `
<article class="card">
  <div class="hero">${inst(make, slug)}</div>
  <div class="meta">
    <div class="num">0${i + 1}</div>
    <h2>${name}</h2>
    <p>${idea}</p>
    <div class="sizes">
      <span class="sz"><i style="width:64px">${inst(make, slug)}</i>app icon</span>
      <span class="sz"><i style="width:32px">${inst(make, slug)}</i>tab</span>
      <span class="sz"><i style="width:18px">${inst(make, slug)}</i>favicon</span>
      <span class="sz on-light"><i style="width:40px">${inst(make, slug)}</i>on light</span>
    </div>
    <code>design/logo-concepts/${slug}.svg</code>
  </div>
</article>`;

fs.writeFileSync(path.join(here, 'index.html'), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>LetItSync logo concepts</title>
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
.hero svg{width:190px;height:190px;display:block}
.meta{padding:18px 20px 20px}
.num{font:600 12px ui-monospace,Menlo,Consolas,monospace;color:#ff6a3d;letter-spacing:.1em}
h2{margin:2px 0 6px;font-size:19px}
.meta p{margin:0 0 14px;color:var(--muted);font-size:14px}
.sizes{display:flex;align-items:flex-end;gap:16px;flex-wrap:wrap;margin-bottom:12px}
.sz{display:flex;flex-direction:column;align-items:center;gap:6px;font-size:11px;color:var(--muted)}
.sz i{display:block}
.sz svg{width:100%;height:auto;display:block}
.sz.on-light i{background:var(--light);padding:8px;border-radius:10px;box-sizing:content-box}
code{font:12px ui-monospace,Menlo,Consolas,monospace;color:var(--muted)}
</style></head><body>
<header><h1>LetItSync logo concepts</h1><p>Five directions, each shown large, at app-icon, tab and favicon size, and on a light background.</p></header>
<main class="grid">${concepts.map(card).join('')}</main>
</body></html>`);

console.log('Wrote', fs.readdirSync(here).join(', '));
