import { useEffect, useRef } from 'react';

// The LetItSync app icon, built from stacked layers so it can move in 3D: the tile at the
// back (with a few layers behind it for thickness), the two tin cans floating above it, and
// the string in front. It drifts on its own, leans toward the pointer, and the string's wave
// keeps travelling between the cans. Taken from the logo on the STRR site.

const VB = '0 0 512 512';
// The string, as drawn in the original icon (two full waves between the cans).
const X0 = 166, X1 = 346, AMP = 33.8, PERIOD = 90;
function wavePath(phase: number): string {
  let d = '';
  for (let x = X0; x <= X1; x += 3) {
    const u = (x - X0) / (X1 - X0);
    const tie = Math.min(1, Math.sin(Math.PI * u) * 2.2); // pinned at both cans
    const y = 256 - AMP * tie * Math.sin((2 * Math.PI * (x - X0)) / PERIOD - phase);
    d += (x === X0 ? 'M' : 'L') + x + ',' + y.toFixed(1);
  }
  return d;
}

export function Logo3D({ size = 84 }: { size?: number }) {
  const tile = useRef<HTMLSpanElement>(null);
  const wave = useRef<SVGPathElement>(null);
  useEffect(() => {
    const el = tile.current; const path = wave.current;
    if (!el || !path || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    // Keep the wave travelling, one full wavelength every 1.3 s, while the page is visible.
    let frame = 0; const start = performance.now();
    const tick = (now: number) => {
      path.setAttribute('d', wavePath(((now - start) / 1300) * Math.PI * 2));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    // Lean toward the pointer, wherever it is on the page.
    const lean = (x: number, y: number) => { el.style.setProperty('--ry', `${x * 52}deg`); el.style.setProperty('--rx', `${y * -44}deg`); };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const r = el.getBoundingClientRect();
      const clip = (value: number) => Math.max(-.5, Math.min(.5, value));
      lean(clip((e.clientX - (r.left + r.width / 2)) / 900), clip((e.clientY - (r.top + r.height / 2)) / 600));
    };
    const reset = () => lean(0, 0);
    window.addEventListener('pointermove', onMove); document.documentElement.addEventListener('pointerleave', reset);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('pointermove', onMove); document.documentElement.removeEventListener('pointerleave', reset); };
  }, []);
  return <span className="lt3d-scene" style={{ width: size, height: size }} aria-hidden="true">
    <span ref={tile} className="lt3d">
      {/* thickness: darker copies of the tile, stepped back */}
      {[3, 2, 1].map(k => <svg key={k} className="lt3d-layer" viewBox={VB} style={{ transform: `translateZ(${-k * 2.2}px)`, opacity: 1 - k * .12 }}><rect width="512" height="512" rx="112" fill="#cfc9bd"/></svg>)}
      <svg className="lt3d-layer" viewBox={VB} style={{ transform: 'translateZ(0px)' }}><rect width="512" height="512" rx="112" fill="#f6f5f2"/></svg>
      <svg className="lt3d-layer lt3d-cans" viewBox={VB} style={{ transform: 'translateZ(14px)' }}>
        <polygon points="150,188 150,324 64,298 64,214" fill="#ff6a3d"/><ellipse cx="150" cy="256" rx="15" ry="68" fill="#d9481f"/>
        <polygon points="362,188 362,324 448,298 448,214" fill="#ff6a3d"/><ellipse cx="362" cy="256" rx="15" ry="68" fill="#d9481f"/>
      </svg>
      <svg className="lt3d-layer" viewBox={VB} style={{ transform: 'translateZ(22px)' }}><path ref={wave} d={wavePath(0)} fill="none" stroke="#16161a" strokeWidth="13" strokeLinecap="round" strokeLinejoin="round"/></svg>
    </span>
  </span>;
}
