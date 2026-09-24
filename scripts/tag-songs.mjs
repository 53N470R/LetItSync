// Tidies song files for LetItSync: "Song Name (max 4 words) - Main Singer.mp3", with the same
// title/artist written into the tags and the cover art embedded, so the app shows it right away.
//
// Usage: node scripts/tag-songs.mjs <out-folder> <file or folder> [...more]
// Needs ffmpeg on PATH. Covers come from the file itself, or from the iTunes catalogue.
import { parseFile } from 'music-metadata';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AUDIO = /\.(mp3|m4a|aac|mp4|wav|ogg|opus|flac|webm|weba)$/i;
const JUNK = /\b(from|official|video|audio|lyric|lyrics|lyrical|full song|hd|4k|remaster(ed)?|feat\.?|ft\.?|prod\.?|song|movie|film)\b/i;

const [out, ...inputs] = process.argv.slice(2);
if (!out || !inputs.length) { console.log('Usage: node scripts/tag-songs.mjs <out-folder> <files or folders...>'); process.exit(1); }
fs.mkdirSync(out, { recursive: true });

// An input can be "file::Song Name::Singer" to set the name by hand (for messy YouTube file names).
const given = new Map();
const files = inputs.flatMap((arg) => {
  const [p, t, a] = arg.split('::');
  if (t) given.set(p, { title: t, artist: a || '' });
  return fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter((f) => AUDIO.test(f)).map((f) => path.join(p, f)) : [p];
});

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const safe = (s) => s.replace(/[<>:"/\\|?*]/g, '').replace(/\s+/g, ' ').trim();
const titleCase = (s) => (s === s.toLowerCase() || s === s.toUpperCase()
  ? s.toLowerCase().replace(/(^|[\s(-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()) : s);

function cleanTitle(t) {
  t = t.replace(/_/g, ' ').split(/\s[|｜]\s?/)[0];                   // "Song | Movie | Singer"
  t = t.replace(/\s*[([{][^)\]}]*[)\]}]/g, (m) => (JUNK.test(m) ? '' : m)); // "(From ...)", "(Official Video)"
  t = t.replace(/\s+(feat|ft)\.?\s.*$/i, '');
  t = t.replace(/\s+/g, ' ').trim();
  if (t.split(' ').length > 4) t = t.replace(/\s*[([{][^)\]}]*[)\]}]/g, '').trim(); // drop "(Live Lounge)" etc. if too long
  if (t.split(' ').length > 4) { const head = t.split(/\s*[,:–-]\s/)[0].trim(); if (head) t = head; } // 'Ride Or Die, Pt. 2' -> 'Ride Or Die'
  t = t.split(' ').slice(0, 4).join(' ').replace(/[\s,.:;&–-]+$/, '');
  return titleCase(t);
}

// "Arijit Singh, Shreya Ghoshal" -> "Arijit Singh". Keeps bands like "She & Him" intact.
const mainSinger = (a) => titleCase(String(a || '').split(/\s*(?:[,;/]|\s(?:feat\.?|ft\.?|x|and|with)\s)\s*/i)[0].trim());

async function findCover(title, artist) {
  const nt = norm(title); const na = norm(artist);
  const titleOk = (x) => { const tn = norm(x.trackName); return tn === nt || tn.startsWith(nt + ' ') || nt.startsWith(tn + ' '); };
  const artistOk = (x) => !na || norm(x.artistName).includes(na.split(' ')[0]);
  const hits = [];
  // Songs and albums from both stores: some film soundtracks are only listed in one of them.
  for (const country of ['IN', 'US']) {
    for (const [entity, term] of [['song', `${title} ${artist}`], ['album', title]]) {
      try {
        const r = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(term.trim())}&entity=${entity}&limit=20&country=${country}`);
        const { results = [] } = await r.json();
        for (const x of results) {
          if (entity === 'song' && titleOk(x) && artistOk(x)) hits.push(x);
          // A film album named after the song ("Tum Mile (Original Motion Picture Soundtrack)").
          if (entity === 'album' && norm(x.collectionName).startsWith(nt + ' ') && /soundtrack|motion picture/i.test(x.collectionName)) hits.push({ ...x, trackName: title });
        }
      } catch { /* try the next one */ }
    }
  }
  // Prefer the original film/album cover over compilations, lofi versions and remixes.
  const score = (x) => (norm(x.trackName) === nt ? 2 : 0)
    + (/soundtrack|motion picture/i.test(x.collectionName) ? 2 : 0)
    - (/collection|best of|hits|love songs|special|dose|groove|essentials|top \d+|take \d|bollywood/i.test(x.collectionName) ? 3 : 0)
    - (/lo-?fi|remix|\bmix\b|flip|unplugged|reprise|cover|version|slowed|reverb/i.test(x.trackName + ' ' + x.collectionName) ? 5 : 0);
  for (const hit of hits.sort((a, b) => score(b) - score(a))) {
    try {
      const img = await fetch(hit.artworkUrl100.replace('100x100bb', '600x600bb'));
      if (img.ok) return Buffer.from(await img.arrayBuffer());
    } catch { /* next candidate */ }
  }
  return null;
}

let ok = 0;
for (const f of files) {
  let meta = null;
  try { meta = await parseFile(f); } catch { /* no tags */ }
  const base = path.basename(f, path.extname(f));
  let title = given.get(f)?.title || meta?.common?.title;
  let artist = given.get(f)?.artist || meta?.common?.artist || meta?.common?.albumartist;
  if (!title) { // file names like "Song - Singer" (or just "Song")
    const parts = base.split(' - ');
    title = parts[0];
    if (!artist && parts[1]) artist = parts.slice(1).join(' - ');
  }
  title = cleanTitle(title);
  artist = mainSinger(artist);
  if (!title) { console.log(`SKIP  ${base}: no song name found`); continue; }

  const pic = meta?.common?.picture?.[0];
  let cover = pic?.data?.length ? Buffer.from(pic.data) : null;
  let coverFrom = cover ? 'file' : '';
  if (!cover) { cover = await findCover(title, artist); coverFrom = cover ? 'online' : 'NONE'; }

  const name = safe(artist ? `${title} - ${artist}` : title) + '.mp3';
  const dest = path.join(out, name);
  if (fs.existsSync(dest)) { console.log(`SKIP  ${name}: already in the folder, left untouched`); continue; }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-'));
  const tmpOut = path.join(tmpDir, 'out.mp3');
  const args = ['-y', '-loglevel', 'error', '-i', f];
  if (cover) { const c = path.join(tmpDir, 'cover.jpg'); fs.writeFileSync(c, cover); args.push('-i', c); }
  args.push('-map', '0:a:0');
  if (cover) args.push('-map', '1:0', '-c:v', 'mjpeg', '-vf', 'scale=600:600:force_original_aspect_ratio=decrease', '-disposition:v', 'attached_pic',
    '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)');
  args.push(...(/\.mp3$/i.test(f) ? ['-c:a', 'copy'] : ['-c:a', 'libmp3lame', '-b:a', '256k']));
  args.push('-map_metadata', '-1', '-id3v2_version', '3', '-metadata', `title=${title}`, '-metadata', `artist=${artist}`);
  if (meta?.common?.album) args.push('-metadata', `album=${meta.common.album}`);
  args.push(tmpOut);
  try {
    execFileSync('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    fs.copyFileSync(tmpOut, dest);
    ok++;
    console.log(`OK    ${name}   (cover: ${coverFrom})`);
  } catch (e) {
    console.log(`FAIL  ${base}: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
}
console.log(`\n${ok}/${files.length} saved to ${out}`);
