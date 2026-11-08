import { useEffect, useState, useRef } from 'react';
import type { Session } from '../shared/protocol.js';
import { readPreference } from './preferences.js';
interface ImageEntry { promise: Promise<string>; users: number; abort: AbortController; revoked: boolean; timer?: ReturnType<typeof setTimeout> }
const images = new Map<string, ImageEntry>();
let activeToken = '';
function revoke(image: ImageEntry): void {
  if (image.revoked) return; image.revoked = true; clearTimeout(image.timer); image.abort.abort();
  void image.promise.then(url => URL.revokeObjectURL(url)).catch(() => {});
}
function trim(): void {
  // Displayed images/Media Session keep their URL; only unused cache entries are evicted.
  while (images.size > 64) {
    const unused = [...images].find(([, image]) => image.users === 0);
    if (!unused) break;
    images.delete(unused[0]); revoke(unused[1]);
  }
}
export function clearArtwork(): void {
  for (const image of images.values()) revoke(image);
  images.clear(); activeToken = '';
}
export function acquireArtwork(path: string, session: Session): { url: Promise<string>; release: () => void } {
  if (activeToken !== session.token) { clearArtwork(); activeToken = session.token; }
  const expected = `/media/${session.code}/artwork/`;
  if (!path.startsWith(expected) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(path.slice(expected.length))) throw new Error('Invalid artwork path.');
  let image = images.get(path);
  if (!image) {
  image = { users: 0, revoked: false, abort: new AbortController(), promise: Promise.resolve('') };
  const entry = image;
  entry.timer = setTimeout(() => entry.abort.abort(), 15_000);
  image.promise = fetch(path, { headers: { Authorization: `Bearer ${session.token}` }, cache: 'no-store', referrerPolicy: 'no-referrer', signal: entry.abort.signal }).then(async response => {
    if (!response.ok) throw new Error('Artwork unavailable.');
    const blob = await response.blob();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(blob.type.split(';')[0]) || blob.size > 5_000_000) throw new Error('Invalid artwork.');
    if (entry.revoked) throw new Error('Artwork released.');
    return URL.createObjectURL(blob);
  }).finally(() => clearTimeout(entry.timer));
  void image.promise.catch(() => { if (images.get(path) === entry) images.delete(path); });
  }
  images.delete(path); images.set(path, image); image.users++; trim();
  let released = false;
  return { url: image.promise, release() { if (released) return; released = true; image!.users--; trim(); } };
}
export function PrivateArtwork({ path, ...props }: { path: string } & Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'>) {
  const [url, setUrl] = useState('');
  const [visible, setVisible] = useState(props.loading !== 'lazy');
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (props.loading !== 'lazy') return;
    if (!('IntersectionObserver' in window)) { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)), { rootMargin: '200px' });
    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, [props.loading]);
  useEffect(() => {
    let cancelled = false; setUrl('');
    if (!visible) return;
    let release: (() => void) | undefined;
    try {
      const session = readPreference<Session | null>('letitsync-session', null);
      if (session) { const image = acquireArtwork(path, session); release = image.release; void image.url.then(value => { if (!cancelled) setUrl(value); }).catch(() => {}); }
    } catch { /* Expired or unavailable session. */ }
    return () => { cancelled = true; release?.(); };
  }, [path, visible]);
  return <img {...props} ref={ref} src={url || undefined}/>;
}
