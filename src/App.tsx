import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Bluetooth, Check, ChevronDown, ChevronRight, ChevronUp, Clock, DoorOpen, Ellipsis, Headphones, Library, ListMusic, ListPlus, LoaderCircle, LogIn, LogOut, Moon, Pause, Play, Plus, Radio, Search, Settings2, Share2, Shuffle, SkipBack, SkipForward, SlidersHorizontal, Smartphone, Sun, Trash2, Upload, Users, Volume2, VolumeX, X } from 'lucide-react';
import type { Action, Listener, RoomSnapshot, Session, Track } from '../shared/protocol.js';
import { clamp } from '../shared/protocol.js';
import { RoomConnection } from './sync/network.js';
import { PlaybackEngine, type Diagnostics } from './sync/playback.js';
import { SYNC_TARGET_MS } from './sync/controller.js';
import { build, buildLabel } from './build.js';
import { Logo3D } from './Logo3D.js';
import { PrivateArtwork, clearArtwork } from './private-artwork.js';
import { readPreference as read, writePreference as write } from './preferences.js';
import { uploadSelection, UploadRequestError, retryAfter, type UploadResult } from './uploads.js';

const PRESETS = [
  { id: 'auto', label: 'Automatic output delay', icon: Settings2, latency: 0 },
  { id: 'speaker', label: 'Device speaker', icon: Smartphone, latency: 0 },
  { id: 'wired', label: 'Wired headphones · 100 ms', icon: Headphones, latency: 100 },
  { id: 'bt280', label: 'Bluetooth · 280 ms', icon: Bluetooth, latency: 280 },
  { id: 'bt400', label: 'Bluetooth · 400 ms', icon: Bluetooth, latency: 400 },
  { id: 'bt500', label: 'Bluetooth · 500 ms', icon: Bluetooth, latency: 500 },
  { id: 'earbuds', label: 'Bluetooth · 600 ms', icon: Bluetooth, latency: 600 },
  { id: 'headphones', label: 'Bluetooth · 700 ms', icon: Headphones, latency: 700 },
  { id: 'car', label: 'Car Bluetooth', icon: Radio, latency: 900 },
  { id: 'custom', label: 'Custom output', icon: Settings2, latency: 0 }
];
interface Output { preset: string; latencyMs: number }
function time(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds || 0)); return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}
const hueOf = (text: string) => text.split('').reduce((n, c) => n + c.charCodeAt(0), 0) % 360;
function Cover({ track, size = '' }: { track?: Track; size?: string }) {
  if (!track) return <div className={`cover logo ${size}`}><img src="/icon.svg" alt=""/></div>;
  return <div className={`cover ${size}`} style={{ '--h': hueOf(track.id) } as React.CSSProperties}>{track.artwork ? <PrivateArtwork path={track.artwork} alt="" loading="lazy"/> : track.title.trim().charAt(0).toUpperCase()}</div>;
}
function Eq({ playing }: { playing: boolean }) {
  return <span className={`eq ${playing ? '' : 'paused'}`} aria-hidden="true"><i/><i/><i/></span>;
}
function IconButton({ label, children, onClick, disabled = false, active = false, className = '' }: { label: string; children: ReactNode; onClick: () => void; disabled?: boolean; active?: boolean; className?: string }) {
  return <button type="button" title={label} aria-label={label} aria-pressed={active || undefined} disabled={disabled} onClick={onClick} className={`icon-button ${active ? 'active' : ''} ${className}`}>{children}</button>;
}
function Modal({ title, children, onClose, mandatory = false, className = '' }: { title: string; children: ReactNode; onClose: () => void; mandatory?: boolean; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current, previous = document.activeElement as HTMLElement | null;
    dialog?.showModal();
    return () => { dialog?.close(); if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  return <dialog ref={ref} className={`modal ${className}`} aria-labelledby="dialog-title" onCancel={event => { if (mandatory) event.preventDefault(); else onClose(); }} onClick={event => { if (!mandatory && event.target === event.currentTarget) onClose(); }}>
    <div className="modal-content"><header><h2 id="dialog-title">{title}</h2>{!mandatory && <IconButton label="Close dialog" onClick={onClose}><X size={20}/></IconButton>}</header>{children}</div>
  </dialog>;
}

export function App() {
  const [session, setSession] = useState<Session | null>(() => read<Session | null>('letitsync-session', null));
  const [room, setRoom] = useState<RoomSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [metrics, setMetrics] = useState<Diagnostics | null>(null);
  const [theme, setTheme] = useState(() => read('letitsync-theme', 'dark'));
  const [toast, setToast] = useState('');
  const [panel, setPanel] = useState<'settings' | 'player-settings' | 'people' | null>(null);
  const [view, setView] = useState<'queue' | 'library' | 'tune'>('queue');
  const [npOpen, setNpOpen] = useState(false);
  const [openSong, setOpenSong] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; text: string; ok: string; danger: boolean; resolve: (ok: boolean) => void } | null>(null);
  const [output, setOutput] = useState<Output | null>(() => read<Output | null>('letitsync-output', null));
  const [outputDraft, setOutputDraft] = useState<Output>(output || { preset: 'auto', latencyMs: 0 });
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [query, setQuery] = useState('');
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [volume, setVolume] = useState(() => read('letitsync-volume', .8));
  const [seekDraft, setSeekDraft] = useState<number | null>(null);
  const [removingTracks, setRemovingTracks] = useState<Set<string>>(new Set());
  const [deletingAll, setDeletingAll] = useState(false);
  const connection = useRef<RoomConnection | null>(null);
  const engine = useRef<PlaybackEngine | null>(null);
  const uploader = useRef<HTMLInputElement>(null);
  const player = useRef<HTMLDivElement>(null);
  const xhrs = useRef(new Set<XMLHttpRequest>());
  const uploadController = useRef<AbortController | null>(null);
  const currentSession = useRef(session);
  currentSession.current = session;
  useEffect(() => { document.documentElement.dataset.theme = theme; write('letitsync-theme', theme); }, [theme]);
  useEffect(() => { if (!toast) return; const id = setTimeout(() => setToast(''), 6500); return () => clearTimeout(id); }, [toast]);
  useEffect(() => {
    if (!session) return;
    write('letitsync-session', JSON.stringify(session));
    const conn = new RoomConnection(session); const player = new PlaybackEngine(conn);
    connection.current = conn; engine.current = player;
    if (output?.preset === 'auto') player.setAutomaticLatency(output.latencyMs);
    else if (output) player.setLatency(output.latencyMs);
    conn.onRoom = next => { setRoom(next); void player.apply(next); };
    conn.onListeners = listeners => setRoom(previous => previous ? { ...previous, listeners } : previous);
    conn.onConnection = value => { setConnected(value); player.setConnected(value); };
    conn.onError = setToast; player.onError = setToast; player.onChange = setMetrics;
    conn.onExpired = () => { clearArtwork(); write('letitsync-session', null); setSession(null); setRoom(null); };
    conn.connect();
    // Sound turns itself on: straight away where the browser allows it, otherwise on the first touch or key press anywhere.
    let waking = false;
    const wake = () => { if (player.enabled || waking) return; waking = true; void player.unlock().catch(() => {}).finally(() => { waking = false; }); };
    document.addEventListener('pointerdown', wake, true); document.addEventListener('keydown', wake, true);
    if (output) wake();
    if (!output) { setPanel('settings'); setOutputDraft({ preset: 'auto', latencyMs: 0 }); }
    return () => {
      document.removeEventListener('pointerdown', wake, true); document.removeEventListener('keydown', wake, true);
      uploadController.current?.abort(); uploadController.current = null;
      for (const xhr of xhrs.current) xhr.abort(); xhrs.current.clear();
      player.dispose(); conn.dispose(); connection.current = null; engine.current = null;
      setConnected(false); setMetrics(null); setRoom(null); setUploadProgress(null);
    };
  }, [session]);
  useEffect(() => {
    const conn = connection.current;
    conn?.setListenerUpdates(panel === 'people');
    if (panel === 'people') conn?.refreshClock();
    return () => conn?.setListenerUpdates(false);
  }, [panel, session]);
  useEffect(() => { setSeekDraft(null); }, [room?.timeline.version]);
  useEffect(() => {
    if (!npOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    player.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, [npOpen]);
  useEffect(() => {
    if (!npOpen || panel) return;
    const closePlayer = (event: KeyboardEvent) => { if (event.key === 'Escape') setNpOpen(false); };
    window.addEventListener('keydown', closePlayer);
    return () => window.removeEventListener('keydown', closePlayer);
  }, [npOpen, panel]);
  useEffect(() => {
    const cancelSeek = () => setSeekDraft(null);
    window.addEventListener('blur', cancelSeek); document.addEventListener('visibilitychange', cancelSeek);
    return () => { window.removeEventListener('blur', cancelSeek); document.removeEventListener('visibilitychange', cancelSeek); };
  }, []);
  const leave = () => {
    clearArtwork(); setSession(null); setPanel(null); setView('queue'); setNpOpen(false); write('letitsync-session', null); setRoom(null);
  };
  const ask = (message: string, ok: string, danger = false) => new Promise<boolean>(resolve => { const [title, ...rest] = message.split('\n\n'); setConfirm({ title, text: rest.join(' '), ok, danger, resolve }); });
  const action = (kind: Action, extra: { trackId?: string; position?: number; enabled?: boolean } = {}) => {
    if (kind === 'pause') engine.current?.pause();
    else connection.current?.action(kind, extra);
  };
  const markTrackPlayed = (track: Track) => {
    void ask(`Move “${track.title}” to Played for everyone?\n\nIt will leave the queue and stay in the library.`, 'Move to Played').then(ok => { if (ok) action('mark-played', { trackId: track.id }); });
  };
  const restoreQueue = () => {
    void ask('Add all library songs to the queue for everyone?\n\nThe current song keeps playing and will not be queued twice. Other songs leave Played; no songs are deleted.', 'Add all').then(ok => { if (ok) action('enqueue-all'); });
  };
  const queueTrack = (track: Track) => action('enqueue', { trackId: track.id });
  const queuePlayedSongs = () => {
    void ask('Add all Played songs back to the queue for everyone?\n\nThe current song keeps playing and will not be queued twice.', 'Add all').then(ok => { if (ok) action('enqueue-played'); });
  };
  const markAllPlayed = (queueOnly = false) => {
    void ask(`Move all ${queueOnly ? 'queued' : 'not-yet-played'} songs to Played for everyone?\n\nThey stay in the library. The current song will continue playing.`, 'Move to Played').then(ok => { if (ok) action(queueOnly ? 'mark-queue-played' : 'mark-all-played'); });
  };
  const removeLibraryTrack = async (track: Track) => {
    if (!session || deletingAll || removingTracks.has(track.id)) return;
    if (!await ask(`Remove “${track.title}” from the library and queue for everyone?\n\nThis deletes the uploaded song. If it is playing, playback will stop.`, 'Delete song', true)) return;
    const originSession = session;
    setRemovingTracks(previous => new Set(previous).add(track.id));
    try {
      const response = await fetch(`/api/rooms/${session.code}/tracks/${encodeURIComponent(track.id)}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${session.token}` }
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || 'Could not remove this song.');
      if (currentSession.current === originSession) setToast('Song removed from the library for everyone.');
    } catch (error) { if (currentSession.current === originSession) setToast((error as Error).message); }
    finally { setRemovingTracks(previous => { const next = new Set(previous); next.delete(track.id); return next; }); }
  };
  const deleteAllSongs = async () => {
    if (!session || !room?.tracks.length || deletingAll || removingTracks.size || uploadProgress !== null) return;
    const trackIds = room.tracks.map(track => track.id);
    if (!await ask(`Delete all ${trackIds.length} songs from this room's library and queue for everyone?\n\nPlayback will stop.`, 'Delete all', true)) return;
    if (!await ask('Final confirmation: permanently delete every song in this room?\n\nThe uploaded audio and artwork will be removed. This cannot be undone.', 'Delete everything', true)) return;
    const originSession = session;
    setDeletingAll(true);
    try {
      const response = await fetch(`/api/rooms/${session.code}/tracks`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackIds, confirmation: 'delete-all' })
      });
      const result = await response.json() as { removed?: number; error?: string };
      if (!response.ok) throw new Error(result.error || 'Could not delete all songs.');
      if (currentSession.current === originSession) setToast(`All ${result.removed || 0} songs removed from this room's library.`);
    } catch (error) { if (currentSession.current === originSession) setToast((error as Error).message); }
    finally { setDeletingAll(false); }
  };
  const enable = () => { void engine.current?.unlock().catch((e: Error) => setToast(e.message)); };
  const saveOutput = () => {
    const value = { preset: outputDraft.preset, latencyMs: clamp(outputDraft.latencyMs, 0, 2000) };
    setOutput(value); write('letitsync-output', JSON.stringify(value));
    if (value.preset === 'auto') engine.current?.setAutomaticLatency(value.latencyMs);
    else engine.current?.setLatency(value.latencyMs);
    enable();
    if (panel === 'settings') setPanel(null); else setToast('Output settings saved on this device.');
  };
  const openSettings = () => { setOutputDraft(output || { preset: 'auto', latencyMs: 0 }); setPanel(null); setNpOpen(false); setView('tune'); };
  const share = async () => {
    if (!room) return;
    const url = `${location.origin}/?room=${room.code}`;
    try {
      if (navigator.share) await navigator.share({ title: 'Listen with me on LetItSync', text: `Join room ${room.code}`, url });
      else { await navigator.clipboard.writeText(url); setToast('Room link copied. Send it to your friends.'); }
    } catch (e) { if ((e as Error).name !== 'AbortError') setToast(`Your room code is ${room.code}. Share it with a friend.`); }
  };
  const uploadFiles = async (files: FileList | null) => {
    if (!files?.length || !session || uploadProgress !== null || uploadController.current) return;
    const originSession = session, controller = new AbortController(); uploadController.current = controller;
    setUploadProgress(0);
    try {
      const result = await uploadSelection(Array.from(files), (batch, progress) => {
        const data = new FormData(); for (const file of batch) data.append('audio', file);
        return new Promise<UploadResult>((resolve, reject) => {
          const xhr = new XMLHttpRequest(); xhrs.current.add(xhr);
          xhr.open('POST', `/api/rooms/${originSession.code}/tracks`); xhr.setRequestHeader('Authorization', `Bearer ${originSession.token}`);
          xhr.upload.onprogress = event => { if (event.lengthComputable) progress(event.loaded / event.total); };
          xhr.onload = () => {
            xhrs.current.delete(xhr);
            let response: (UploadResult & { error?: string }) | undefined;
            try { response = JSON.parse(xhr.responseText); } catch { /* Proxies may return HTML for 413/429. */ }
            if (response && ((xhr.status >= 200 && xhr.status < 300) || (xhr.status === 400 && response.uploaded === 0 && Array.isArray(response.rejected)))) resolve(response);
            else reject(new UploadRequestError(response?.error || (xhr.status === 413 ? 'Upload request too large.' : `Upload failed (HTTP ${xhr.status}). Check the library before retrying.`), xhr.status, retryAfter(xhr.getResponseHeader('Retry-After'))));
          };
          xhr.onerror = () => { xhrs.current.delete(xhr); reject(new Error('Connection interrupted during upload. Check the library before retrying.')); };
          xhr.onabort = () => { xhrs.current.delete(xhr); reject(new DOMException('Cancelled', 'AbortError')); };
          xhr.send(data);
        });
      }, { signal: controller.signal, onProgress: value => { if (currentSession.current === originSession) setUploadProgress(value); } });
      if (currentSession.current === originSession) setToast(result.rejected.length
        ? `${result.uploaded} tracks added. ${result.rejected.length} could not be uploaded. ${result.rejected[0]}`
        : `${result.uploaded} ${result.uploaded === 1 ? 'track' : 'tracks'} added for everyone in the room.`);
    } catch (e) { if ((e as Error).name !== 'AbortError' && currentSession.current === originSession) setToast((e as Error).message); }
    finally {
      if (uploadController.current === controller) uploadController.current = null;
      if (currentSession.current === originSession) { setUploadProgress(null); if (uploader.current) uploader.current.value = ''; }
    }
  };
  const current = room?.tracks.find(t => t.id === room.timeline.trackId);
  const playing = room?.timeline.status === 'playing' || room?.timeline.status === 'preparing';
  const playedIds = new Set(room?.playedIds ?? room?.history ?? []);
  const matchesSearch = (track: Track) => `${track.title} ${track.artist} ${track.album}`.toLowerCase().includes(query.toLowerCase());
  const remaining = room?.tracks.filter(track => !playedIds.has(track.id)) || [];
  const played = room?.tracks.filter(track => playedIds.has(track.id)) || [];
  const tracks = remaining.filter(matchesSearch);
  const playedTracks = played.filter(matchesSearch);
  const libraryTracks = room?.tracks.filter(matchesSearch) || [];
  const queue = room?.queue.map(id => room.tracks.find(t => t.id === id)).filter((t): t is Track => Boolean(t)) || [];
  const queuedIds = new Set(room?.queue || []);
  const canQueuePlayed = played.some(track => !playing || track.id !== current?.id);
  const labels: Record<string, string> = { waiting: room?.timeline.status === 'paused' ? 'Paused together' : room?.timeline.status === 'preparing' ? 'Waiting for devices' : 'Ready when you are', loading: 'Loading track', starting: 'Starting together', synced: 'In sync (estimated)', 'minor correction': 'Aligning smoothly', 'major correction': 'Aligning smoothly', reconnecting: 'Reconnecting', 'enable audio': 'Enable audio on this device' };
  const status = !connected ? 'Connecting to your room' : labels[metrics?.state || 'waiting'];
  const togglePlay = () => {
    if (playing) action('pause');
    else if (!engine.current?.enabled) { void engine.current?.unlock().then(() => action('play')).catch(e => setToast(e.message)); }
    else action('play');
  };
  const displayedOutputDelay = outputDraft.preset === 'auto' && metrics?.latencySource === 'automatic' ? metrics.latencyMs : outputDraft.latencyMs;
  const tuneControls = <><div className="modal-intro"><span className="settings-symbol"><Headphones size={25}/></span><p>{!output ? 'Use Automatic to compensate output delay, or choose a manual Bluetooth or wired preset.' : 'Match what you hear to the room. Your settings stay on this device.'}</p></div><div className="preset-grid">{PRESETS.map(preset => <button key={preset.id} className={`preset ${outputDraft.preset === preset.id ? 'selected' : ''}`} onClick={() => setOutputDraft({ preset: preset.id, latencyMs: preset.id === 'auto' ? outputDraft.latencyMs : preset.latency })}><preset.icon size={21}/><span>{preset.label}<small>{preset.id === 'auto' ? 'Use browser timing' : preset.latency ? `${preset.latency} ms starting estimate` : 'Near-zero delay'}</small></span>{outputDraft.preset === preset.id && <Check size={17}/>}</button>)}</div>{output?.preset === 'auto' && <p className="small" role="status">{metrics?.latencySource === 'automatic' ? `Automatic delay: ${metrics.latencyMs} ms (browser estimate)` : 'No output timing reported. Choose a manual preset or enter a delay if Automatic cannot detect it.'}</p>}<p className="small automatic-compensation">Output compensation: {Math.min(2000, (metrics?.latencyMs || 0) + (metrics?.autoDelayMs || 0))} ms · Automatic timing adjustment: {metrics?.autoDelayMs || 0} ms. Updates on every 100 ms sync cycle while playing; alignment settles smoothly toward 0 ms.</p><div className="delay-control"><label htmlFor="delay">Manual output delay <span><input id="delay" type="number" inputMode="numeric" min="0" max="2000" step="1" value={displayedOutputDelay} onChange={e => setOutputDraft({ ...outputDraft, preset: 'custom', latencyMs: clamp(Number(e.target.value) || 0, 0, 2000) })}/> ms</span></label><input aria-label="Adjust output delay" type="range" min="0" max="2000" step="1" value={displayedOutputDelay} onChange={e => setOutputDraft({ ...outputDraft, preset: 'custom', latencyMs: Number(e.target.value) })}/><div className="range-labels"><span>0 ms</span><span>2,000 ms</span></div><p>Automatic uses browser-reported output timing where available. Choosing a preset or editing the delay overrides automatic timing. If this device sounds late, increase the manual delay; if early, decrease it. Changes settle smoothly without skipping audio. Browser estimates may need manual adjustment.</p></div><details className="settings-details"><summary>Phone listening tips</summary><p>Enable audio before locking your phone. Lock-screen controls follow the shared room. Screen-off playback depends on your browser and battery settings; browsers can suspend networking and scheduled actions. Return to the app to refresh sync. On iPhone, volume is controlled by the device buttons.</p></details><label className="checkbox-label"><input type="checkbox" checked={showDiagnostics} onChange={e => setShowDiagnostics(e.target.checked)}/> Show advanced diagnostics</label>{showDiagnostics && <DiagnosticsView metrics={metrics} connected={connected}/>}<button className="primary-button full-width" onClick={saveOutput}><Check size={18}/> Save & enable audio</button></>;
  const busyRoom = !connected || deletingAll;
  const position = seekDraft ?? metrics?.position ?? room?.timeline.position ?? 0;
  const duration = current?.duration || 0;
  const progress = duration ? Math.min(100, position / duration * 100) : 0;
  const listeners = room?.listeners || [];
  const listening = listeners.filter(listener => listener.active).length;
  const shownQueue = queue.filter(matchesSearch);
  const roomCode = room?.code || session?.code || '';
  const listenerState = (listener: Listener) => {
    if (!listener.active) return { tone: 'dim-t', text: 'Audio not enabled' };
    if (!listener.ready) return { tone: 'dim-t', text: 'Preparing audio' };
    if (!playing || listener.driftMs == null) return { tone: 'good-t', text: 'Ready to listen' };
    const ms = Math.round(Math.abs(listener.driftMs));
    return Math.abs(listener.driftMs) <= SYNC_TARGET_MS ? { tone: 'good-t', text: 'In sync (estimated)' } : ms < 40 ? { tone: 'ok-t', text: `${ms} ms out` } : { tone: 'bad-t', text: `Aligning smoothly · ${ms} ms` };
  };
  const volumeControls = <>
    <IconButton label={volume ? 'Mute this device' : 'Unmute this device'} className="sm" onClick={() => { const value = volume ? 0 : .8; setVolume(value); engine.current?.setVolume(value); }}>{volume ? <Volume2 size={17}/> : <VolumeX size={17}/>}</IconButton>
    <input className="vol-range" aria-label="Local device volume" title="Volume on this device only" type="range" min="0" max="1" step="0.01" value={volume} style={{ '--p': `${volume * 100}%` } as React.CSSProperties} onChange={e => { const value = Number(e.target.value); setVolume(value); engine.current?.setVolume(value); }}/>
    <span className="vol-val">{Math.round(volume * 100)}%</span>
  </>;
  const transport = (large: boolean) => <>
    <IconButton label="Previous track" className={large ? 'lg' : ''} disabled={!connected || !room || room.historyIndex <= 0} onClick={() => action('previous')}><SkipBack size={large ? 28 : 24} fill="currentColor"/></IconButton>
    <button type="button" className={`play-btn ${large ? 'xl' : ''}`} title={playing ? 'Pause' : 'Play'} aria-label={playing ? 'Pause' : 'Play'} disabled={!connected || !room?.tracks.length} onClick={togglePlay}>{playing ? <Pause key="pause" size={large ? 28 : 18} fill="currentColor"/> : <Play key="play" size={large ? 28 : 18} fill="currentColor"/>}</button>
    <IconButton label="Next track" className={large ? 'lg' : ''} disabled={!connected || !room?.nextTrackId} onClick={() => action('next')}><SkipForward size={large ? 28 : 24} fill="currentColor"/></IconButton>
  </>;
  return <>
    <small className="build-badge" title={build.commit ? `Git commit ${build.commit}${build.modified ? ' with local changes' : ''}` : 'Local build without Git metadata'} aria-label={buildLabel}>{buildLabel}</small>
    {!session ? <Welcome onJoin={setSession} notify={setToast} theme={theme} toggleTheme={() => setTheme(theme === 'dark' ? 'light' : 'dark')}/> : <>
      <div className="room" inert={npOpen}>
        <header className="room-bar">
          <IconButton label="Leave room" onClick={leave}><ArrowLeft size={20}/></IconButton>
          <button className="room-code" title="Share this room" onClick={() => void share()}><span className="label">Room</span><b>{roomCode}</b><Share2 size={14}/></button>
          <div className="room-bar-right">
            <IconButton label="Switch color theme" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <Sun size={20}/> : <Moon size={20}/>}</IconButton>
            <button className="status-btn" title={status} aria-label={`${listeners.length} in room, ${listening} listening`} onClick={() => setPanel('people')}><span className={`dot ${connected ? 'ok' : 'bad'}`}/><span>{listeners.length}</span><span className="status-sep"/><span className="listen-count"><Headphones size={13}/>{listening}</span></button>
          </div>
        </header>
        <div className="volume-row">{volumeControls}</div>
        <nav className="tabs" style={{ '--tab-i': view === 'queue' ? 0 : view === 'library' ? 1 : 2 } as React.CSSProperties}>
          <button className={`tab ${view === 'queue' ? 'active' : ''}`} onClick={() => setView('queue')}><ListMusic size={16}/>Queue</button>
          <button className={`tab ${view === 'library' ? 'active' : ''}`} onClick={() => setView('library')}><Library size={16}/>Library</button>
          <button className={`tab ${view === 'tune' ? 'active' : ''}`} onClick={openSettings}><SlidersHorizontal size={16}/>Tune</button>
        </nav>
        <main>
          <input ref={uploader} className="visually-hidden" type="file" multiple accept="audio/*,.mp3,.m4a,.wav,.flac,.ogg,.opus,.aac,.aiff" onChange={e => void uploadFiles(e.target.files)}/>
          {view === 'queue' && <section className="tab-page" key="queue">
            <label className="search queue-search"><Search size={17}/><input type="search" aria-label="Search the queue and played songs" placeholder="Search up next and played" autoComplete="off" value={query} onChange={e => setQuery(e.target.value)}/></label>
            <div className="now-card" role="button" tabIndex={0} onClick={() => setNpOpen(true)} onKeyDown={e => { if (e.key === 'Enter') setNpOpen(true); }}>{current ? <>
              <Cover track={current} size="md"/>
              <div className="info"><div className="label state-label"><Eq playing={playing}/> {playing ? 'Now playing' : 'Paused'}</div><div className="t">{current.title}</div><div className="a">{current.artist}</div><div className="by">{status}</div></div>
              <span className="open-hint" title="Open player"><ChevronUp size={18}/></span>
            </> : <div className="info now-empty"><b>Nothing playing</b>{queue.length ? 'Press play to start the queue.' : room?.tracks.length ? 'Pick a song in the Library, or add songs to the queue.' : 'Upload songs in the Library to get started.'}<div className="by">{status}</div></div>}</div>
            <div className="section-head"><h3>Up next <span className="count">{query ? `${shownQueue.length} of ${queue.length}` : queue.length || ''}</span></h3><div className="head-actions">
              <button className={`text-btn ${room?.shuffle ? 'on' : ''}`} aria-pressed={room?.shuffle || undefined} disabled={!connected || !room?.tracks.length} onClick={() => action('shuffle', { enabled: !room?.shuffle })}><Shuffle size={14}/> Shuffle</button>
              <button className="text-btn" disabled={busyRoom || !room?.tracks.length} onClick={restoreQueue}><ListPlus size={14}/> Add all</button>
              <button className="text-btn" disabled={busyRoom || !queue.length} onClick={() => markAllPlayed(true)}><Check size={14}/> Move to Played</button>
            </div></div>
            {shownQueue.length ? <ul className="list">{shownQueue.map((track, index) => <li className="row" key={`${track.id}-${index}`}>
              <Cover track={track}/>
              <button className="txt" title="Play now" disabled={!connected} onClick={() => action('select', { trackId: track.id })}><div className="t">{track.title}</div><div className="a">{track.artist}{track.uploadedBy ? ` · added by ${track.uploadedBy}` : ''}</div></button>
              <span className="dur">{time(track.duration)}</span>
              <div className="acts"><IconButton label={`Move ${track.title} to Played`} disabled={!connected} onClick={() => markTrackPlayed(track)}><Check size={17}/></IconButton></div>
            </li>)}</ul> : <p className="empty">{query ? 'No queued songs match that search.' : <>Nothing queued. Add songs from the <a href="#" onClick={e => { e.preventDefault(); setView('library'); }}>Library</a>.</>}</p>}
            <div className="section-head"><h3>Played <span className="count">{played.length || ''}</span></h3><div className="head-actions"><button className="text-btn" disabled={busyRoom || !canQueuePlayed} onClick={queuePlayedSongs}><ListPlus size={14}/> Add all to queue</button></div></div>
            {playedTracks.length ? <ul className="list history">{playedTracks.map(track => <li className={`row ${current?.id === track.id ? 'playing' : ''}`} key={track.id}>
              <Cover track={track}/>
              <button className="txt" title="Play again now" disabled={busyRoom} onClick={() => action('select', { trackId: track.id })}><div className="t">{track.title}</div><div className="a">{track.artist}</div></button>
              <div className="acts">
                <IconButton label={`Add ${track.title} to queue`} disabled={busyRoom || queuedIds.has(track.id) || (playing && current?.id === track.id)} onClick={() => queueTrack(track)}><Plus size={17}/></IconButton>
                <IconButton label={`Delete ${track.title} from library`} className="remove" disabled={busyRoom || removingTracks.has(track.id)} onClick={() => void removeLibraryTrack(track)}><Trash2 size={17}/></IconButton>
              </div>
            </li>)}</ul> : <p className="empty">{query && played.length ? 'No played songs match that search.' : 'Played songs show up here. They stay in the Library.'}</p>}
          </section>}
          {view === 'library' && <section className="tab-page" key="library">
            <div className="lib-top"><label className="search"><Search size={17}/><input type="search" aria-label="Search room library" placeholder="Search this room's songs" autoComplete="off" value={query} onChange={e => setQuery(e.target.value)}/></label><button className="primary-button upload-button" disabled={uploadProgress !== null || !connected} onClick={() => uploader.current?.click()}>{uploadProgress !== null ? <LoaderCircle className="spin" size={17}/> : <Upload size={17}/>}<span>Upload</span></button></div>
            <div className="lib-bar"><span className="lib-count">{query ? `${libraryTracks.length} of ${room?.tracks.length || 0} songs` : `${room?.tracks.length || 0} ${room?.tracks.length === 1 ? 'song' : 'songs'}`}</span><div className="head-actions">
              <button className="text-btn" disabled={busyRoom || !room?.tracks.length} onClick={restoreQueue}><ListPlus size={14}/> Add all to queue</button>
              <button className="text-btn" disabled={busyRoom || !remaining.length} onClick={() => markAllPlayed()}><Check size={14}/> Move all to Played</button>
              <button className="text-btn danger-text" disabled={busyRoom || !room?.tracks.length || removingTracks.size > 0 || uploadProgress !== null} onClick={() => void deleteAllSongs()}>{deletingAll ? <LoaderCircle className="spin" size={14}/> : <Trash2 size={14}/>} {deletingAll ? 'Deleting…' : 'Delete all'}</button>
            </div></div>
            {uploadProgress !== null && <div className="uploads"><div className="upload-item"><div>Uploading… {uploadProgress}%</div><div className="bar"><i style={{ width: `${uploadProgress}%` }}/></div></div></div>}
            {!room?.tracks.length ? <div className="empty-lib" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); void uploadFiles(e.dataTransfer.files); }}><h4>No songs yet</h4><p>Drop your audio files here, or upload a few favorites. Everyone in this room can play them. MP3, M4A, WAV, FLAC and more.</p><button className="primary-button upload-button" onClick={() => uploader.current?.click()} disabled={!connected || uploadProgress !== null}><Upload size={17}/> Upload songs</button></div>
              : libraryTracks.length ? <ul className="list lib">{libraryTracks.map(track => { const isCurrent = current?.id === track.id; const queued = queuedIds.has(track.id); const wasPlayed = playedIds.has(track.id); return <li className={`row ${openSong === track.id ? 'open' : ''} ${isCurrent ? 'playing' : ''}`} key={track.id}>
                <Cover track={track}/>
                <button className="txt" aria-expanded={openSong === track.id} onClick={() => setOpenSong(openSong === track.id ? null : track.id)}><div className="t">{isCurrent && <><Eq playing={playing}/> </>}{track.title}</div><div className="a">{track.artist}{track.album ? ` · ${track.album}` : ''}{queued && <span className="tag">Queued</span>}{wasPlayed && !queued && <span className="tag played">Played</span>}</div></button>
                <span className="dur">{time(track.duration)}</span>
                <div className="acts">
                  <IconButton label={queued ? `${track.title} is in the queue` : `Add ${track.title} to queue`} className={queued ? 'on' : ''} disabled={busyRoom || queued || (playing && isCurrent)} onClick={() => queueTrack(track)}>{queued ? <Check size={17}/> : <Plus size={17}/>}</IconButton>
                  <IconButton label="More actions" className="chev" onClick={() => setOpenSong(openSong === track.id ? null : track.id)}><ChevronDown size={17}/></IconButton>
                </div>
                {openSong === track.id && <div className="lib-actions">
                  <button className="act primary" disabled={busyRoom} onClick={() => action('select', { trackId: track.id })}><Play size={14} fill="currentColor"/> Play now</button>
                  <button className="act" disabled={busyRoom || queued || (playing && isCurrent)} onClick={() => queueTrack(track)}><ListPlus size={14}/> Add to queue</button>
                  {!wasPlayed && <button className="act" disabled={busyRoom} onClick={() => markTrackPlayed(track)}><Check size={14}/> Move to Played</button>}
                  <button className="act danger" disabled={busyRoom || removingTracks.has(track.id)} onClick={() => void removeLibraryTrack(track)}><Trash2 size={14}/> Delete song</button>
                </div>}
              </li>; })}</ul> : <p className="empty">No songs match that search.</p>}
          </section>}
          {view === 'tune' && <section className="tab-page tune-page" key="tune"><div className="page-heading"><div><span className="eyebrow"><span className="live-dot"/> TUNE</span><h1>Bluetooth Delay Counter</h1></div></div>{tuneControls}</section>}
        </main>
        <div className={`mini ${playing ? 'playing' : ''}`} role="button" tabIndex={0} aria-label="Open player" onClick={() => setNpOpen(true)} onKeyDown={e => { if (e.key === 'Enter' && e.target === e.currentTarget) setNpOpen(true); }}>
          <div className="mini-progress"><div className="mini-bar" style={{ width: `${progress}%` }}/></div>
          <div className="mini-row"><Cover track={current} key={current?.id || 'none'}/><div className="mini-text"><div className="mini-title">{current?.title || 'Nothing playing'}</div><div className="mini-artist">{current ? current.artist : queue.length ? `${queue.length} ${queue.length === 1 ? 'song' : 'songs'} queued. Press play.` : room?.tracks.length ? 'Pick a song in the Library' : 'Upload songs in the Library'}</div></div><div className="mini-controls" onClick={e => e.stopPropagation()}>{transport(false)}</div></div>
        </div>
      </div>
      <div ref={player} className={`np ${npOpen ? 'open' : ''} ${playing ? 'playing' : ''}`} role="dialog" aria-modal={npOpen || undefined} aria-label="Now playing" aria-hidden={!npOpen} inert={!npOpen} onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); setNpOpen(false); }
        if (event.key === 'Tab') {
          const items = player.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)');
          const first = items?.[0], last = items?.[items.length - 1];
          if (event.shiftKey && event.target === first) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && event.target === last) { event.preventDefault(); first?.focus(); }
        }
      }} style={{ '--np-color': current ? `hsl(${hueOf(current.id)} 30% 24%)` : undefined } as React.CSSProperties}>
        <div className="np-bg"/>
        <header className="np-top"><IconButton label="Close player" onClick={() => setNpOpen(false)}><ChevronDown size={26}/></IconButton><div className="np-ctx"><span className="label">Playing from room</span><b>{room?.title || roomCode}</b></div><IconButton label="Player settings" onClick={() => setPanel('player-settings')}><Ellipsis size={24}/></IconButton></header>
        <div className="np-body">
          <div className={`np-art ${current ? '' : 'logo'}`} style={{ '--h': hueOf(current?.id || 'x') } as React.CSSProperties}>{current?.artwork ? <PrivateArtwork path={current.artwork} alt=""/> : current ? current.title.trim().charAt(0).toUpperCase() : <img src="/icon.svg" alt=""/>}</div>
          <div className="np-info">
            <div className="np-meta"><h2>{current?.title || 'Nothing playing'}</h2><p>{current ? [current.artist, current.album].filter(Boolean).join(' · ') || 'Unknown artist' : queue.length ? 'Press play to start the queue' : 'Add songs from the Library'}</p></div>
            <div className="np-seek"><input className="seek-range" aria-label="Song position" type="range" min="0" max={current?.duration || 1} step="0.1" value={seekDraft ?? Math.min(current?.duration || 1, metrics?.position ?? 0)} style={{ '--p': `${progress}%` } as React.CSSProperties} disabled={!connected || !current} onChange={e => setSeekDraft(Number(e.target.value))} onPointerUp={e => { action('seek', { position: Number(e.currentTarget.value) }); setSeekDraft(null); }} onKeyUp={e => { if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) { action('seek', { position: Number(e.currentTarget.value) }); setSeekDraft(null); } }} onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)} onLostPointerCapture={() => setSeekDraft(null)} onBlur={() => setSeekDraft(null)} onPointerCancel={() => setSeekDraft(null)}/><div className="np-times"><span>{time(position)}</span><span>{time(duration)}</span></div></div>
            <div className="np-controls"><IconButton label="Shuffle" active={room?.shuffle} disabled={!connected || !room?.tracks.length} onClick={() => action('shuffle', { enabled: !room?.shuffle })}><Shuffle size={22}/></IconButton>{transport(true)}<IconButton label="Open queue" onClick={() => { setView('queue'); setNpOpen(false); }}><ListMusic size={22}/></IconButton></div>
            <footer className="np-footer"><button className="np-device" onClick={openSettings}><Headphones size={18} aria-hidden="true"/><span>Sound & sync</span></button><button className="np-listeners" onClick={() => setPanel('people')}><Users size={18} aria-hidden="true"/><span>{listening} listening</span></button></footer>
          </div>
        </div>
      </div>
      {panel === 'people' && <><div className="sheet-backdrop" onClick={() => setPanel(null)}/><div className="sheet" role="dialog" aria-label="In this room">
        <div className="sheet-grip" onClick={() => setPanel(null)}/>
        <div className="sheet-head"><h3>In this room</h3><span className="small">{listening} of {listeners.length} listening</span></div>
        <ul className="people">{listeners.map(listener => { const state = listenerState(listener); return <li key={listener.id}><div className="avatar" style={{ '--h': hueOf(listener.name) } as React.CSSProperties}>{listener.name.slice(0, 1).toUpperCase()}</div><div className="who"><b>{listener.name}{listener.id === session.listenerId ? ' (you)' : ''}</b><span className={state.tone}>{state.text}{(listener.latencyMs || listener.autoDelayMs) ? ` · Output compensation ${Math.min(2000, listener.latencyMs + (listener.autoDelayMs || 0))} ms` : ''}</span><span className="listener-telemetry dim-t">Ping: {!connected ? 'Reconnecting' : listener.pingMs == null ? 'Waiting…' : `${Math.round(listener.pingMs)} ms`} · Sync (est.): {listener.driftMs == null ? 'Waiting…' : `${listener.driftMs >= 0 ? '+' : ''}${listener.driftMs.toFixed(1)} ms`}</span></div><span className={`badge ${listener.active ? 'on' : ''}`}>{listener.active ? <><Headphones size={12}/> Listening</> : 'Sound off'}</span></li>; })}</ul>
        <button className="secondary-button full-width" onClick={() => void share()}><Users size={18}/> Invite your people</button>
      </div></>}
    </>}
    {session && panel === 'settings' && <Modal title="Output synchronization" onClose={() => setPanel(null)} mandatory={!output}>{tuneControls}</Modal>}
    {session && panel === 'player-settings' && <Modal title="Player settings" className="player-settings" onClose={() => setPanel(null)}>
      <section className="player-volume"><h3>Volume</h3><p>This device only</p><div className="volume-row">{volumeControls}</div></section>
      <button className="player-setting-row" aria-pressed={room?.shuffle || false} disabled={!connected || !room?.tracks.length} onClick={() => action('shuffle', { enabled: !room?.shuffle })}><Shuffle size={22} aria-hidden="true"/><span>Shuffle<small>For everyone in the room</small></span><b>{room?.shuffle ? 'On' : 'Off'}</b></button>
      <button className="player-setting-row" onClick={openSettings}><Headphones size={22} aria-hidden="true"/><span>Sound & sync<small>Output device and timing</small></span><ChevronRight size={20} aria-hidden="true"/></button>
    </Modal>}
    {confirm && <div className="confirm-backdrop" onClick={event => { if (event.target === event.currentTarget) { confirm.resolve(false); setConfirm(null); } }}><div className="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title"><h4 id="confirm-title">{confirm.title}</h4><p>{confirm.text}</p><div className="confirm-actions"><button className="secondary-button" autoFocus onClick={() => { confirm.resolve(false); setConfirm(null); }}>Cancel</button><button className={`secondary-button ${confirm.danger ? 'danger-button' : 'ok-button'}`} onClick={() => { confirm.resolve(true); setConfirm(null); }}>{confirm.ok}</button></div></div></div>}
    {toast && <div className="toast" role="status"><span>{toast}</span><IconButton label="Dismiss notification" onClick={() => setToast('')}><X size={17}/></IconButton></div>}
  </>;
}

function DiagnosticsView({ metrics, connected }: { metrics: Diagnostics | null; connected: boolean }) {
  const values = [ ['Connection', connected ? 'Connected' : 'Reconnecting'], ['Sync state', metrics?.state || 'waiting'], ['Round-trip time', `${(metrics?.rtt || 0).toFixed(1)} ms`], ['Clock offset', `${(metrics?.offset || 0).toFixed(1)} ms`], ['Output timing', metrics?.latencySource === 'automatic' ? 'Automatic (browser estimate)' : metrics?.latencySource === 'manual' ? 'Manual override' : 'Unavailable - manual fallback'], ['Output delay', `${metrics?.latencyMs || 0} ms`], ['Estimated audible drift', metrics?.driftMs == null ? 'Not measured' : `${metrics.driftMs.toFixed(1)} ms`], ['Playback rate', `${(metrics?.rate || 1).toFixed(5)}×`], ['Readiness', metrics?.ready ? 'Ready' : 'Waiting'], ['Timeline version', `${metrics?.version || 0}`] ];
  return <dl className="diagnostics">{values.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}
function Welcome({ onJoin, notify, theme, toggleTheme }: { onJoin: (session: Session) => void; notify: (message: string) => void; theme: string; toggleTheme: () => void }) {
  const [name, setName] = useState(() => read('letitsync-name', ''));
  const [mode, setMode] = useState<'create' | 'join'>(() => new URLSearchParams(location.search).has('room') ? 'join' : 'create');
  const [code, setCode] = useState(() => (new URLSearchParams(location.search).get('room') || '').toUpperCase().slice(0, 8));
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const [recent, setRecent] = useState(() => read<string[]>('letitsync-recent', []));
  const [openRecent, setOpenRecent] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; text: string; ok: string; run: () => void } | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const forgetRoom = (roomCode: string) => {
    const next = read<string[]>('letitsync-recent', []).filter(r => r !== roomCode);
    write('letitsync-recent', JSON.stringify(next)); setRecent(next);
  };
  const enter = async (as: 'create' | 'join', roomCode: string) => {
    if (busy) return;
    if (!name.trim()) { setError('Enter your name first.'); nameInput.current?.focus(); return; }
    setBusy(true); setError('');
    try {
      const response = await fetch(as === 'create' ? '/api/rooms' : `/api/rooms/${encodeURIComponent(roomCode)}/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, code: roomCode, title }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.error || 'Could not join your room.');
      write('letitsync-name', name.trim()); write('letitsync-recent', JSON.stringify([body.code, ...recent.filter(r => r !== body.code)].slice(0, 5)));
      onJoin(body);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const leaveRecent = (roomCode: string) => setConfirm({
    title: `Leave room ${roomCode}?`, ok: 'Leave room',
    text: 'It will be removed from your recent rooms. The room and its songs stay for everyone else, and you can rejoin any time with the code.',
    run: () => { forgetRoom(roomCode); notify(`Left room ${roomCode}`); }
  });
  // The server has no "delete room" call, so this empties the room with the existing delete-all-songs call.
  const deleteRecent = (roomCode: string) => setConfirm({
    title: `Delete room ${roomCode} for everyone?`, ok: 'Delete room',
    text: "This permanently deletes every song in the room, and its queue, for everyone. This can't be undone.",
    run: async () => {
      try {
        const joined = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name.trim() || 'Guest' }) });
        if (joined.status === 404) { forgetRoom(roomCode); notify(`Room ${roomCode} no longer exists`); return; }
        const session = await joined.json() as Session & { error?: string }; if (!joined.ok) throw new Error(session.error);
        const headers = { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' };
        const snapshot = await fetch(`/api/rooms/${session.code}`, { headers }); const room = await snapshot.json() as RoomSnapshot & { error?: string };
        if (!snapshot.ok) throw new Error(room.error);
        if (room.tracks.length) {
          const removed = await fetch(`/api/rooms/${session.code}/tracks`, { method: 'DELETE', headers, body: JSON.stringify({ trackIds: room.tracks.map(track => track.id), confirmation: 'delete-all' }) });
          if (!removed.ok) throw new Error((await removed.json() as { error?: string }).error);
        }
        forgetRoom(roomCode); notify(`Room ${roomCode} deleted`);
      } catch (e) { notify((e as Error).message || "Couldn't delete the room. Check your connection."); }
    }
  });
  return <div className="home">
    <div className="home-top"><IconButton label="Switch color theme" onClick={toggleTheme}>{theme === 'dark' ? <Sun size={20}/> : <Moon size={20}/>}</IconButton></div>
    <div className="home-wrap">
      <div className="home-brand"><Logo3D size={84}/><span className="home-brand-name">LetItSync</span></div>
      <section className="join-card">
        <form onSubmit={event => { event.preventDefault(); void enter(mode, code); }}>
          <div className="mode-switch"><button type="button" aria-pressed={mode === 'join'} className={mode === 'join' ? 'selected' : ''} onClick={() => { setMode('join'); setCode(''); setError(''); }}>Join room</button><button type="button" aria-pressed={mode === 'create'} className={mode === 'create' ? 'selected' : ''} onClick={() => { setMode('create'); setCode(''); setError(''); }}>Create room</button></div>
          <label className="form-field">Name<input ref={nameInput} required maxLength={32} autoComplete="nickname" placeholder="Enter your name" value={name} onChange={e => setName(e.target.value)} autoFocus/></label>
          {mode === 'create' && <label className="form-field">Room name <small>optional</small><input maxLength={60} placeholder="Late night listening" value={title} onChange={e => setTitle(e.target.value)}/></label>}
          <label className="form-field">Code {mode === 'create' && <small>optional</small>}<input required={mode === 'join'} pattern="[A-Za-z0-9]{3,8}" maxLength={8} autoCapitalize="characters" autoComplete="off" spellCheck={false} className="code-input" placeholder={mode === 'create' ? 'PARTY' : 'A7K9Q'} value={code} onChange={e => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}/></label>
          {error && <div className="form-error" role="alert">{error}</div>}
          <button className={`primary-button full-width enter-button ${mode === 'create' ? 'create-button' : ''}`} disabled={busy}>{busy ? <LoaderCircle className="spin" size={18}/> : mode === 'create' ? <><Plus size={17}/> Create</> : <><LogIn size={17}/> Join</>}</button>
        </form>
        <div className="join-note"><DoorOpen size={14}/><span>{mode === 'create' ? 'Codes are 3 to 8 letters or numbers. Leave it empty for a random code.' : "Codes are 3 to 8 letters or numbers, and aren't case-sensitive."}</span></div>
      </section>
      {recent.length > 0 && <section className="recent-card"><div className="recent-head"><Clock size={13}/> Recent rooms</div><ul className="recent-list">{recent.map(roomCode => <li key={roomCode} className={`recent-row ${openRecent === roomCode ? 'open' : ''}`}>
        <button className="recent-main" title={`Join ${roomCode}`} disabled={busy} onClick={() => void enter('join', roomCode)}><b className="recent-code">{roomCode}</b><span className="recent-meta">Tap to join</span><ChevronRight size={16}/></button>
        <IconButton label={`More options for ${roomCode}`} className="recent-more" onClick={() => setOpenRecent(openRecent === roomCode ? null : roomCode)}><Ellipsis size={17}/></IconButton>
        {openRecent === roomCode && <div className="recent-actions"><button className="act" onClick={() => leaveRecent(roomCode)}><LogOut size={14}/> Leave room</button><button className="act danger" onClick={() => deleteRecent(roomCode)}><Trash2 size={14}/> Delete room</button></div>}
      </li>)}</ul></section>}
    </div>
    {confirm && <div className="confirm-backdrop" onClick={event => { if (event.target === event.currentTarget) setConfirm(null); }}><div className="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title"><h4 id="confirm-title">{confirm.title}</h4><p>{confirm.text}</p><div className="confirm-actions"><button className="secondary-button" autoFocus onClick={() => setConfirm(null)}>Cancel</button><button className="secondary-button danger-button" onClick={() => { const { run } = confirm; setConfirm(null); run(); }}>{confirm.ok}</button></div></div></div>}
  </div>;
}
