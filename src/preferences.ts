function valid(suffix: string, value: unknown): boolean {
  switch (suffix) {
    case 'output': return Boolean(value && typeof value === 'object' && !Array.isArray(value)
      && typeof (value as any).preset === 'string' && (value as any).preset.length <= 40
      && typeof (value as any).latencyMs === 'number' && Number.isFinite((value as any).latencyMs) && (value as any).latencyMs >= 0 && (value as any).latencyMs <= 2000);
    case 'volume': return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
    case 'theme': return value === 'light' || value === 'dark';
    case 'name': return typeof value === 'string' && value.length <= 32;
    case 'recent': return Array.isArray(value) && value.length <= 5 && value.every(code => typeof code === 'string' && /^[A-Z0-9]{3,8}$/.test(code));
    case 'session': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const session = value as Record<string, unknown>;
      return typeof session.code === 'string' && /^[A-Z0-9]{3,8}$/.test(session.code)
        && typeof session.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(session.token)
        && typeof session.listenerId === 'string' && /^[a-f0-9-]{36}$/.test(session.listenerId)
        && typeof session.name === 'string' && session.name.length <= 32;
    }
    default: return false;
  }
}
const transient = new Map<string, string | null>();
function browserStorage(key: string): Storage | undefined {
  try { return key.endsWith('-session') ? globalThis.sessionStorage : globalThis.localStorage; } catch { return undefined; }
}
export function writePreference(key: string, raw: string | null): void {
  transient.set(key, raw);
  try {
    const storage = browserStorage(key); if (!storage) return;
    if (raw === null) storage.removeItem(key); else storage.setItem(key, raw);
    transient.delete(key);
  } catch { /* Restricted/full storage uses only this tab's memory until it closes. */ }
}
export function readPreference<T>(key: string, fallback: T, storage?: Storage): T {
  try {
    const suffix = key.slice(key.lastIndexOf('-') + 1);
    let raw = transient.get(key) ?? null;
    if (!transient.has(key)) {
      try { raw = (storage ?? browserStorage(key))?.getItem(key) ?? null; } catch { /* Use the tab-local fallback. */ }
    }
    if (raw === null) return fallback;
    const value = ['theme', 'name'].includes(suffix) ? raw : JSON.parse(raw);
    return valid(suffix, value) ? value as T : fallback;
  } catch { return fallback; }
}
// Preserve valid settings from the previous brand without overwriting newer choices.
export function migratePreferences(local = browserStorage('theme'), session = browserStorage('saved-session')): void {
  const oldPrefix = ['blast', 'loop'].join('');
  for (const [storage, suffixes] of [[local, ['theme', 'output', 'volume', 'name', 'recent']], [session, ['session']]] as const) {
    if (!storage) continue;
    for (const suffix of suffixes) {
      try {
        const oldKey = `${oldPrefix}-${suffix}`, key = `letitsync-${suffix}`;
        const old = storage.getItem(oldKey);
        if (old !== null && storage.getItem(key) === null && readPreference(oldKey, undefined, storage) !== undefined) storage.setItem(key, old);
        if (storage.getItem(key) !== null) storage.removeItem(oldKey);
      } catch { /* Browsers can restrict storage. Keep legacy values if migration fails. */ }
    }
  }
}
