# LetItSync

Different devices. One shared soundtrack.

React/Vite music rooms with an Express/WebSocket authority, manual output compensation, readiness barriers and smooth playback-rate correction. Version 1.7.4 adds automatic bulk uploads in batches bounded by bytes and file count, preserving the existing UI, synchronization and 1.7.3 security hardening.

## Local development

Use Node 22.13+ (tested on 22.23.3; Node 24 also supported). Create a local `.env`:

```dotenv
NODE_ENV=development
STORAGE_BACKEND=local
DATA_DIR=./data
APP_ORIGIN=http://localhost:3000
PORT=3000
```

Run `npm ci --include=dev`, then `npm run dev` and open `http://localhost:3000`. For a compiled run, use `npm run build` then `npm start`. A LAN address must match `APP_ORIGIN` when other devices connect. Never commit `.env`.

## Voroa production deployment

Create a **Web Service**, use Node 22 and one instance, and set:

| Setting | Value |
| --- | --- |
| Build | `npm run build` |
| Start | `npm start` |
| Health check | `/healthz` |
| Port | Provider `PORT`; fallback 3000 |
| Working directory | Project root containing `package.json` |

Voroa installs dependencies before running the build command. Do not repeat `npm ci` in that command: it conflicts with Voroa's dependency cache. Locally, or on hosts without automatic installation, install with `npm ci --include=dev` before `npm run build`.

See Voroa's [Node deployment](https://getvoroa.com/docs/deploy-nodejs/), [environment](https://getvoroa.com/docs/environment-variables/), [WebSocket](https://getvoroa.com/docs/websockets/) and optional [Docker](https://getvoroa.com/docs/docker/) documentation. The server binds `0.0.0.0`; set the final public domain before setting `APP_ORIGIN`. The included Dockerfile runs as a non-root user.

Run [`supabase/schema.sql`](supabase/schema.sql) in Supabase SQL Editor first. It creates `letitsync_rooms` and a **private** `letitsync-audio` bucket, with no browser database/storage access. Set these **server** environment variables:

```dotenv
NODE_ENV=production
APP_ORIGIN=https://YOUR_PUBLIC_DOMAIN
STORAGE_BACKEND=supabase
DATA_DIR=/tmp/letitsync
SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
SUPABASE_SERVICE_ROLE_KEY=YOUR_NEW_SERVER_SECRET
SUPABASE_BUCKET=letitsync-audio
MAX_UPLOAD_MB=25
MAX_ROOM_MB=200
MAX_LIBRARY_MB=800
```

Use a fresh Supabase `sb_secret_` key. The historical variable name also accepts a legacy `service_role` JWT; anon/publishable keys are rejected. Replace server keys previously exposed in chat/screenshots and revoke old credentials after switching dependent services. Never put a secret in a `VITE_` variable; the build rejects secret-like VITE names.

`DATA_DIR` must be writable and is only staging in Supabase mode; if omitted, `TMP_DIR` or the OS temp directory supplies staging. `APP_ORIGIN` has a compatible `PUBLIC_URL` alias, but both cannot differ. Authenticated audio/artwork requests receive signed downloads with a 300-second token lifetime. New audio/artwork objects explicitly use `Cache-Control: private, no-store, max-age=0`. Missing origin/credentials/schema, unsupported settings or a public bucket fail startup. `/healthz` reports process liveness; `/readyz` reports persistence readiness (503 during storage outages/shutdown) without any external request per probe.

`.env.example` lists optional limits: 2 uploads globally/1 per room/1 per IP, 200 MiB per batch, 1,000 rooms, 300 WebSockets, 5,000 combined audio/artwork/pending objects, 10,000 saved participants, 7-day sessions. The upload deadline defaults to 300 seconds and is configurable from 60–900 via `UPLOAD_TIMEOUT_SECONDS`; small JSON requests have a separate 10-second deadline. Keep limits within host/provider capacity. `MAX_UPLOAD_MB` is an integer, at most 50 in Supabase mode. The SQL bucket defaults to 25 MiB; adjust it if changing the app limit.

Select the entire music collection once: the browser sends sequential requests of at most 20 files and about 32 MiB, with one progress indicator. Oversized requests are split automatically, rate limits are respected, and leaving the room cancels queued uploads. Connection/server failures are not replayed automatically because the songs may already have been saved. Rejected files and partial success are reported.

Bulk selections still respect storage quotas. `MAX_ROOM_MB=200` holds at most 200 MiB of audio and artwork in that room regardless of batch size. For a larger 90-song library, set `MAX_ROOM_MB=700` in the host's runtime environment if the collection fits that size, while retaining `MAX_UPLOAD_MB=25` and `MAX_LIBRARY_MB=800`. The 800 MiB limit covers all rooms, artwork and pending deletions; do not raise it without checking provider capacity. The app allows at most 500 tracks per room.

Leave `TRUST_PROXY` empty unless the proxy's source IPs/CIDRs and forwarding-header behavior are verified. Only explicit addresses/ranges are accepted; never `true`, hop counts or universal ranges. Otherwise forwarded IPs are ignored and clients behind one proxy share the rate budget. [Express explains this trust boundary](https://expressjs.com/en/guide/behind-proxies/). Do not invent provider ranges.

Set `VITE_BUILD_COMMIT` to the deployed SHA if the provider lacks `GITHUB_SHA`/`RENDER_GIT_COMMIT`. The corner shows version and commit, or `local` without project Git metadata. Render can use the same commands/environment or `render.yaml`. Keep one instance. Local mode needs a persistent disk; Supabase needs no persistent staging disk. `docker compose up --build -d` starts a local development service with a named volume.

## Existing installation migration

Back up room rows and matching audio together. SQL safely renames the earlier room table if the new one is absent. It makes the earlier bucket private but **does not copy/move objects**. Set `SUPABASE_BUCKET` to your existing private bucket to keep old tracks; a new `letitsync-audio` bucket starts empty. Verify its MIME/file limits. If both old/new tables exist, reconcile them deliberately; the script does not merge conflicting rooms.

Local mode imports the earlier SQLite database when the new database is empty, keeps the old file and uses the existing audio folder. Production local storage requires `LOCAL_STORAGE_PERSISTENT=true` and an absolute `DATA_DIR` on a persistent mounted volume; the app cannot verify the host actually retains that volume. Ephemeral hosting should use Supabase. Browser keys migrate valid compensation/theme/volume/name/recent/session values; malformed settings fall back safely. Old shell caches are replaced. Existing credentials receive bounded expiry on first migration.

## Playback and library

Any invited participant can upload, control playback, move songs between queue/Played and delete library items. Single deletion and double-confirmed delete-all retain the existing UI. Bulk deletion also checks the exact confirmed track IDs and rejects a changed library.

Played tracks stay in the library and are excluded from the current queue. Single/all enqueue works without restarting current audio. The supplied ZIP's automatic loop is retained: a completed queue refills from played tracks. Previous/manual selection can replay a song. Requeues/shuffle/history persist; restart restores paused playback. Up to 30 connected devices, 500 tracks/room, 20 files/upload. MP3/AAC/M4A/WAV are generally portable; other decoders depend on the browser.

Output presets remain 0/100/280/400/500/600/700/900 ms and custom 0–2,000 ms. These are estimates, not hardware measurements. Devices feed at the shared audible timestamp minus their output delay. Clock filtering, readiness, future starts/pauses, compensation, drift-rate correction, preload and reconnect behavior are preserved. Actual acoustic alignment requires correct compensation for each route. Browser/OS suspension can delay synchronization; automated simulations cannot establish physical Bluetooth alignment.

## Security and checks

Room codes are invitation credentials: anyone learning a code can join/control the room. Prefer random codes and private links. Leaving clears the local session but does not revoke an already copied token before expiry. Signed downloads are bearer capabilities; token expiry alone does not purge a provider/CDN cache. Review existing objects' cache metadata manually before deployment; this source change does not update old objects. Supabase documents [signed URL cache behavior](https://supabase.com/docs/guides/storage/cdn/smart-cdn) and notes that [Auth signing-key rotation does not revoke Storage signed URLs](https://supabase.com/docs/guides/storage/serving/downloads). A compromised server secret bypasses application boundaries.

Root SEO uses `APP_ORIGIN`, canonical/OG/Twitter/JSON-LD, robots, sitemap, manifest and social card. Query/invite pages, APIs and media are noindex/noarchive; private responses are no-store. Robots is discovery guidance, not access control.

```sh
npm ci
npm audit
npm run typecheck
npm test
npm run build
npm start
```

See [adversarial security follow-up](docs/security-follow-up.md), [third and final review](docs/third-final-review.md), [previous hardening report](docs/production-hardening.md) and [architecture](docs/architecture.md). No GitHub upload is performed without the owner's approval.

`.npmrc` includes build dependencies so plain `npm ci` also works when the host sets `NODE_ENV=production`. After compilation, a native runtime-only installation can use `npm ci --omit=dev --include=prod` followed by `npm start`; the Docker runtime stage already installs production dependencies only. No compiler/Vite is used by the production server. Production client/server source maps are disabled; clean builds remove obsolete map files. Vite automatically exposes no environment variables in this app (`envPrefix: []`); commit metadata is explicitly validated and embedded.

The SQL protects default and previous branded audio buckets. For another custom bucket, manually apply equivalent restrictive object policies and confirm no anonymous/authenticated policy grants access. A private bucket flag alone does not override a permissive storage policy. Configure the reverse proxy to preserve the public Host, support upgrades, overwrite/append forwarding headers correctly, and expose the backend only through that proxy before trusting its verified CIDRs. Match proxy body/time limits to the configured upload limit/deadline.

## Turso and Backblaze B2 migration

Use a dedicated Turso database and a private Backblaze B2 bucket with public access disabled. Configure the server variables in `.env.example`. Give the B2 application key object read/write access only to this bucket. Configure B2 S3 CORS to allow `GET` and `HEAD` for the LetItSync web origin, allow the `Range` request header and expose `Content-Range` and `Accept-Ranges`. Set the bucket lifecycle to Keep only the last version so hidden and older versions are removed. Keep signing keys and backup data out of Git.

With writes stopped on the old instance, export `letitsync_rooms` as a JSON array of room records or rows containing `code` and `data`. Save it as `rooms.json` in a private backup directory. Download every referenced audio and artwork object into the backup's `audio/` subdirectory, using the exact stored filenames.

Build the app, then validate the backup:

```sh
node dist/server/import-library.js /absolute/path/to/backup
```

After validation, run with server-only target credentials and add `--apply`. The importer uploads to a dedicated bucket, verifies object contents via SHA-256, and writes room records only after every object verifies. A retry can reuse objects that match exactly. For recovery after launch, stop writes to the target and take a target backup first. The importer aborts if an old room code is already in use and never overwrites an existing room. Keep the source backup until the live service has passed room, playlist, artwork and synchronized playback checks.

Set `STORAGE_BACKEND=turso-b2` on Voroa after the import passes, or use a new empty database and bucket to launch without the old library. The default library limit in this mode is 4 GiB. Keep any configured increase below the account's available B2 allowance.
