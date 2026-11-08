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

## Run it

You need [Node.js](https://nodejs.org) 22 or newer.

```bash
npm install
npm start
```

Then open http://localhost:3000. On Windows you can also double-click `start.bat`.

## Put it online for free (Render + Supabase)

This gives you one permanent `https://…onrender.com` link that works on every phone, anywhere, with your laptop off.

- **Render** (free) runs the app.
- **Supabase** (free) keeps your songs and rooms permanently. Render's free disk is wiped every time the server restarts, so songs can't live there. The app keeps a fast local copy on Render while it's awake.

### 1. Supabase: somewhere to keep the songs
1. Sign up at [supabase.com](https://supabase.com) and create a **New project** (any name and region; pick the region closest to you). Save the database password anywhere; the app doesn't use it.
2. When the project is ready, open **Project Settings → API**:
   - copy the **Project URL** (looks like `https://abcdefgh.supabase.co`)
   - copy the **secret** key (`sb_secret_…`), or on older projects the **service_role** key.
     Keep this key private: it can read and write everything in the project.

You don't need to create anything else. The app makes its storage bucket by itself on first start.

### 2. GitHub: where Render gets the code
1. Create a new **private** repository on [github.com/new](https://github.com/new) (for example `letitsync`) with no README.
2. Push this folder to it:
   ```bash
   git remote add origin https://github.com/YOUR-NAME/letitsync.git
   ```
   ```bash
   git push -u origin main
   ```

### 3. Render: run the app
1. Sign up at [render.com](https://render.com) with your GitHub account.
2. Click **New → Blueprint**, pick your `letitsync` repo, and Render reads `render.yaml`.
3. It asks for two values. Paste them from Supabase:
   - `SUPABASE_URL`: the Project URL
   - `SUPABASE_SERVICE_KEY`: the secret key
4. Click **Apply**. After a few minutes you get a link like `https://letitsync-xxxx.onrender.com`.

Open that link on every phone, then **Add to Home Screen** (iPhone: Share → Add to Home Screen; Android: ⋮ → Install app) so it opens like a normal app.

### Things to know about the free plans
- **Waking up:** if nobody has used it for 15 minutes, Render puts it to sleep. The first person to open it waits about a minute. Once you're all in a room, the phones keep it awake.
- **Space:** Supabase free gives 1 GB, roughly 150–250 songs. Songs must be under 50 MB each.
- **Updates:** to change the app later, commit and `git push`; Render redeploys by itself.

## Deploy on Voroa

Configure the service with Node.js 22, build command `npm ci --omit=dev && npm run build`, start command `npm start`, and health check path `/healthz`.

The app serves `public/` directly. `npm run build` checks JavaScript syntax; no compiled output directory is needed. If the build log reports Node 18 despite selecting Node 22, the build runtime still needs correcting in the hosting settings. Use the included Node 22 Dockerfile if the native runtime cannot be changed.

## Other ways to run it

- **Same Wi-Fi only:** run `npm start` on your PC; phones on the same Wi-Fi open `http://YOUR-PC-IP:3000`.
- **Your PC + a tunnel:** run `npm start`, then `cloudflared tunnel --url http://localhost:3000` for a temporary public https link.
- **Any host with a persistent disk** (Railway, Fly.io, a VPS): set `DATA_DIR` to the disk. A `Dockerfile` is included.

| Setting                | Default      | Meaning                                                   |
|------------------------|--------------|-----------------------------------------------------------|
| `PORT`                 | `3000`       | HTTP port                                                 |
| `DATA_DIR`             | `./data`     | Where rooms and songs are saved (a cache when using Supabase) |
| `SUPABASE_URL`         |              | Turns on Supabase storage                                 |
| `SUPABASE_SERVICE_KEY` |              | Supabase secret (or service_role) key                     |
| `SUPABASE_BUCKET`      | `letitsync`  | Storage bucket name (created automatically)               |
| `MAX_FILE_MB`          | 50 / 200     | Largest song upload (50 with Supabase, 200 on local disk) |

## How the sync works

1. **One clock.** Every device keeps pinging the server and estimates the server's clock from the fastest round trips. The error is usually 1–5 ms.
2. **One timeline per room.** When a song starts, the server says: "position 0:00 of this song plays at server time T." Pause, resume, seek and skip all just publish a new T.
3. **Phase lock.** Every 100 ms each device compares where its audio really is with where it should be.
   - Small errors are fixed by changing playback speed very slightly (at most 5%, with the pitch kept the same), so you don't hear a jump.
   - Big errors (over 120 ms) are fixed with a seek.
   - Each device learns its own start and seek delays, so jumps land on time.
4. **Auto-tune after every song** re-measures the clock and re-locks playback.
5. **Speaker delay.** Browsers that report their audio output delay get it compensated automatically. For everything else, such as Bluetooth speakers that add 100–300 ms, use the **manual tune** slider. It's saved per device.

In testing, two devices stayed within about 3 ms on average of each other. The worst moments were about 10 ms at the instant a song starts, versus the roughly 20–30 ms it takes for an echo to be noticeable.

## Tips

- The first time you open a room on a device, **tap once**. Browsers don't allow sound until you touch the page.
- If one phone sounds a little behind the others, open **Tune** and slide right until the echo disappears.
- Supported formats depend on the browser. MP3 and M4A/AAC work everywhere. FLAC, WAV and OGG work in most places, but iPhones can't play some OGG/Opus files.
- On a ride: Android keeps playing and moving to the next song with the screen off. iPhones keep playing the current song when locked, but may not start the next one until the screen is back on.
- Mobile data: each phone streams every song itself (about 3–8 MB per song), and the next song is downloaded ahead of time so gaps in signal don't interrupt it.
