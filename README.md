# LetItSync

Listen to music with friends on different phones and computers, in sync.

- **Rooms** with 5-character codes (random or custom). Your name is remembered on each device.
- **Library** (one per room, kept permanently): upload songs, search them, then choose *Play now*, *Play next*, *Add to queue* / *Remove from queue* or *Delete song*. New uploads are added to the queue automatically.
- **Queue**: up next plus recently played. Drag the ≡ handle to reorder, shuffle, or drag played songs back in. The ✕ takes a song out of the queue but keeps it in the Library.
- **Tune**: live sync meter, a manual offset slider (±500 ms), and auto-tune after every song.
- **Mini player** on every tab. Tap it to open the full-screen player, which has big album art, a background tinted from the cover, a seek bar and volume. Play, pause, next, previous, seek and queue changes reach every device in the room right away.
- **Volume** slider above the tabs. It's per device and isn't shared with the room.
- **Light and dark mode**: follows your system setting, or switch it with the sun/moon button.
- **Status button** (top right) shows who is in the room and who is actually listening.
- Can be installed as an app: *Add to Home Screen* on a phone, or *Install app* in Chrome or Edge on a PC.

## How the sync works

1. **One clock.** Every device keeps pinging the server and estimates the server's clock from the fastest round trips. The error is usually 1–5 ms.
2. **One timeline per room.** When a song starts, the server says: "position 0:00 of this song plays at server time T." Pause, resume, seek and skip all just publish a new T.
3. **Phase lock.** Every 500 ms each device filters playback phase error and feeds a PI controller.
   - Rate correction is bounded to ±1.2% and slewed at 0.3 percentage points per second, with pitch preservation where supported.
   - Startup/output-route acquisition may use one guarded recovery above 120 ms; steady playback only seeks for sustained errors above 500 ms with a 15-second cooldown.
   - Each device learns its own start and seek delays, so jumps land on time.
4. **Auto-tune after every song** re-measures the clock and re-locks playback.
5. **Speaker delay.** Browsers that report their audio output delay get it compensated automatically. For everything else, such as Bluetooth speakers that add 100–300 ms, use the **manual tune** slider. It's saved per device.

Playback transitions carry generations and use a bounded readiness barrier before a future shared start. Late clients join the current timeline. Desktop audio uses an AudioContext gain gate; mobile retains media-element playback for background support. Debug telemetry is available through the existing room debug endpoint and `?syncDebug`.

Reported output latency is compensated separately from drift and manual presets. Browsers cannot discover every Bluetooth device's acoustic delay; unreported delay still requires the existing manual calibration. Physical alignment requires measurement on the connected devices.

## Tips

- The first time you open a room on a device, **tap once**. Browsers don't allow sound until you touch the page.
- If one phone sounds a little behind the others, open **Tune** and slide right until the echo disappears.
- Supported formats depend on the browser. MP3 and M4A/AAC work everywhere. FLAC, WAV and OGG work in most places, but iPhones can't play some OGG/Opus files.
- On a ride: Android keeps playing and moving to the next song with the screen off. iPhones keep playing the current song when locked, but may not start the next one until the screen is back on.
- Mobile data: each phone streams every song itself (about 3–8 MB per song), and the next song is downloaded ahead of time so gaps in signal don't interrupt it.

## Cloudflare Worker deployment

This repository includes a Worker proxy for the static frontend. Deploy the Node server first using the settings in `render.yaml`, then set the Worker secret `BACKEND_ORIGIN` to that server's public HTTPS origin. The Worker serves `public/` and forwards `/api/*`, `/healthz`, and `/ws` to the Node server.

```bash
npx wrangler login
npx wrangler secret put BACKEND_ORIGIN
npx wrangler deploy
```
