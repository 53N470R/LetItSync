// Where rooms and songs are kept permanently.
//
// - Local disk (default): everything lives under DATA_DIR. Good for running on your own PC.
// - Supabase Storage: used when SUPABASE_URL and SUPABASE_SERVICE_KEY are set. Supabase is
//   the permanent copy; DATA_DIR is only a fast local cache. This is what makes free hosts
//   like Render work, because their disk is wiped every time the server restarts or sleeps.
//
// Keys look like "rooms/ABCDE/room.json" or "rooms/ABCDE/files/1a2b3c4d5e6f.mp3".
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export function createStorage({ dataDir }) {
  let url = (process.env.SUPABASE_URL || '').trim();
  // Keep only "https://<project>.supabase.co": people often paste the "/rest/v1/" API URL instead.
  try { if (url) url = new URL(url).origin; } catch { /* leave it; the first request will explain */ }
  const key = (process.env.SUPABASE_SERVICE_KEY || '').trim();
  const local = (k) => path.join(dataDir, ...k.split('/'));
  if (url && key) return supabase({ url, key, bucket: process.env.SUPABASE_BUCKET || 'letitsync', local });
  return disk(local);
}

async function writeAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

async function moveInto(src, dest) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try { await fsp.rename(src, dest); } catch { await fsp.copyFile(src, dest); await fsp.rm(src, { force: true }); }
}

// ------------------------------------------------------------------ disk --
function disk(local) {
  return {
    kind: 'local disk',
    async init() {},
    async getJSON(k) {
      try { return JSON.parse(await fsp.readFile(local(k), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    async putJSON(k, obj) { await writeAtomic(local(k), JSON.stringify(obj)); },
    async putFile(k, src) { await moveInto(src, local(k)); },
    async putBuffer(k, buf) { await writeAtomic(local(k), buf); },
    async localFile(k) { return fs.existsSync(local(k)) ? local(k) : null; },
    async remove(keys) { await Promise.all(keys.map((k) => fsp.rm(local(k), { force: true }))); },
    async removeRoom(prefix) { await fsp.rm(local(prefix), { recursive: true, force: true }); },
  };
}

// -------------------------------------------------------------- supabase --
function supabase({ url, key, bucket, local }) {
  // Legacy service_role keys are JWTs and go in both headers; new "sb_secret_" keys only in apikey.
  const auth = key.startsWith('eyJ') ? { apikey: key, Authorization: `Bearer ${key}` } : { apikey: key };
  const api = (p, init = {}) => fetch(`${url}/storage/v1/${p}`, { ...init, headers: { ...auth, ...init.headers } });
  const INIT_TIMEOUT_MS = Math.max(1000, Number(process.env.SUPABASE_INIT_TIMEOUT_MS) || 10000);
  const initApi = async (p, init = {}) => {
    try {
      return await api(p, { ...init, signal: init.signal || AbortSignal.timeout(INIT_TIMEOUT_MS) });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new Error(`Supabase startup request timed out after ${INIT_TIMEOUT_MS} ms (${url}/storage/v1/${p})`);
      }
      throw error;
    }
  };
  const objectPath = (k) => `object/${bucket}/${k.split('/').map(encodeURIComponent).join('/')}`;
  const downloads = new Map(); // key -> in-flight download, so parallel requests share one

  async function fail(what, res) {
    const body = await res.text().catch(() => '');
    throw new Error(`Supabase ${what} failed (${res.status}): ${body.slice(0, 300)}`);
  }
  const isMissing = async (res) => {
    if (res.status === 404) return true;
    if (res.status !== 400) return false;
    const body = await res.clone().text().catch(() => '');
    return /not.?found|does not exist/i.test(body);
  };

  async function upload(k, body, contentType, cacheControl = 'max-age=31536000') {
    const res = await api(objectPath(k), {
      method: 'POST', body,
      headers: { 'Content-Type': contentType, 'x-upsert': 'true', 'cache-control': cacheControl },
    });
    if (!res.ok) await fail(`upload of ${k}`, res);
  }

  async function download(k) {
    const res = await api(objectPath(k), { headers: { 'cache-control': 'no-cache' } });
    if (await isMissing(res)) return null;
    if (!res.ok) await fail(`download of ${k}`, res);
    return Buffer.from(await res.arrayBuffer());
  }

  return {
    kind: `Supabase Storage (bucket "${bucket}")`,

    async init() {
      const res = await initApi(`bucket/${bucket}`);
      if (res.ok) return;
      if (res.status === 401 || res.status === 403) await fail('sign-in (check SUPABASE_SERVICE_KEY)', res);
      if (!(await isMissing(res))) await fail('bucket check', res);
      const made = await initApi('bucket', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: bucket, name: bucket, public: false }),
      });
      if (!made.ok && made.status !== 409) await fail('bucket creation', made);
      console.log(`Created Supabase bucket "${bucket}"`);
    },

    async getJSON(k) {
      const buf = await download(k);
      return buf ? JSON.parse(buf.toString('utf8')) : null;
    },
    async putJSON(k, obj) { await upload(k, JSON.stringify(obj), 'application/json', 'no-cache'); },

    // Upload, then keep the file in the local cache so it plays instantly.
    async putFile(k, src, contentType) {
      await upload(k, await fsp.readFile(src), contentType);
      await moveInto(src, local(k));
    },
    async putBuffer(k, buf, contentType) {
      await upload(k, buf, contentType);
      await writeAtomic(local(k), buf);
    },

    // Path to a local copy, downloading it from Supabase the first time after a restart.
    async localFile(k) {
      const p = local(k);
      if (fs.existsSync(p)) return p;
      if (!downloads.has(k)) {
        downloads.set(k, (async () => {
          const buf = await download(k);
          if (!buf) return null;
          await writeAtomic(p, buf);
          return p;
        })().finally(() => downloads.delete(k)));
      }
      return downloads.get(k);
    },

    async remove(keys) {
      if (!keys.length) return;
      await Promise.all(keys.map((k) => fsp.rm(local(k), { force: true })));
      for (let i = 0; i < keys.length; i += 100) {
        const res = await api(`object/${bucket}`, {
          method: 'DELETE', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prefixes: keys.slice(i, i + 100) }),
        });
        if (!res.ok) await fail('delete', res);
      }
    },
    async removeRoom(prefix, keys) {
      await this.remove(keys);
      await fsp.rm(local(prefix), { recursive: true, force: true });
    },
  };
}
