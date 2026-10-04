# Second production review — LetItSync 1.7.1

Historical second-pass record. The current source is 1.7.2; see [third and final review](third-final-review.md) for corrected findings and final validation.

Reviewed project: the supplied `LetItSync-new.zip`, extracted into `production/`, with the first hardening pass retained. This second pass fixes additional application and deployment defects locally. No GitHub upload, hosting deployment, DNS change, production SQL execution, provider setting change or actual key rotation was performed. The surrounding older checkout was not modified by this pass.

## Additional findings and fixes

| Finding | Implemented fix |
| --- | --- |
| Production origin configuration was ambiguous; invalid URL errors could include supplied values. | `APP_ORIGIN` is the primary trusted root; `PUBLIC_URL` is a compatible alias and conflicting values fail startup. Validation errors name the setting without echoing its value. Production requires HTTPS. |
| Uploads had no per-IP concurrency budget or total request deadline; shutdown could race active uploads. | Add a default 1 upload/IP alongside the existing 2 global/1 room limits, a configurable 300-second deadline, abortable cloud uploads, accounting including artwork, and shutdown draining/cleanup before the final checkpoint. |
| Malformed/multipart Range requests could reach storage serving paths. | Validate a single byte range against the authorized track size; invalid requests receive 416 with `Content-Range`. Valid normal/suffix/open-ended ranges retain seeking. |
| A failed local single/bulk deletion could leave the in-memory library and active timeline changed. | Restore the library, queue, shuffle/history, timeline, barrier and readiness state before reporting failure. No failed-state snapshot is broadcast. |
| WebSocket send/upgrade/heartbeat/close errors could escape callbacks or persistence cleanup. | Guard these paths, terminate failed/slow peers, cap outgoing snapshots and serialize each broadcast once. Clock replies keep their existing timestamps and independent message budget. |
| Health probes mixed process liveness and persistence availability. | Cheap `/healthz` and compatible `/health` report liveness; `/readyz` reports checkpoint readiness and 503 during storage failures/shutdown. Probes reveal no room, credential or filesystem information. |
| Supabase staging could default to a read-only application directory; local persistence on ephemeral hosting was easy to misconfigure. | Cloud staging uses an explicit writable `DATA_DIR`, `TMP_DIR` or OS temp directory. Production local mode requires an absolute `DATA_DIR` and `LOCAL_STORAGE_PERSISTENT=true`. New data directories use mode 0700. |
| Express rejected authorized UUID media when the configured data directory had a hidden parent. | Permit dotfile parents only on authenticated UUID media `sendFile` calls. Public static serving still rejects dotfiles and cannot expose the repository/data root. Browser playback and a hidden-directory Range regression confirm the fix. |
| Artwork eviction could revoke a URL still displayed or held by Media Session; pending downloads were not bounded. | Reference-count active artwork leases, evict only unused entries, lazily release offscreen images, enforce a 15-second fetch deadline, and abort/revoke on leaving. The existing image elements and layout remain. |
| Malformed browser settings could introduce NaN/invalid output delay, volume or session data. | Validate preferences and migrated values before use; preserve valid saved calibration/theme/volume/session and safely fall back for invalid data. |
| Existing permissive database policies could outlive a migration. | Add a restrictive server-only table policy for anon/authenticated roles, complementing revoked grants and restrictive object policies. The service role remains server-side. No hosted schema was modified. |
| Private cloud objects had no explicit no-store upload policy. | New audio/artwork uploads set `Cache-Control: private, no-store, max-age=0`; the cloud regression asserts the actual streamed request header. Existing objects/CDN entries require manual review; token expiry alone is not a cache purge. |
| Plain `npm ci` under production mode could omit build tools; stale source maps/environment values could be published. | Include build dependencies through project `.npmrc`, clean only project `dist/`, disable client/server maps and automatic Vite environment exposure, and explicitly validate build provenance. Runtime remains independent of Vite/TypeScript. |
| Static fallback and asset caching needed explicit boundaries. | Unknown API/WS/media/assets and sensitive filenames remain 404; direct `/index.html` redirects to the trusted root; hashed assets are immutable while service worker/manifest revalidate. Private/query pages remain no-store/noindex with trusted canonical SEO. |

First-pass controls remain: per-room authorization for state/audio/artwork/upload/delete, expiring hashed sessions, bounded HTTP/WS inputs/rates/connections, safe UUID object names, media signature/MIME checks, metadata workers with time/heap bounds, artwork size/dimension limits, private bucket validation, bounded storage/quota reservations, deletion retry outbox, sanitised errors, CSP and safe SEO.

## Files changed in this second pass

- Server: `server/index.ts`, `server/security.ts`, `server/storage.ts`, `server/rooms.ts`.
- Frontend: `src/App.tsx`, `src/preferences.ts`, `src/private-artwork.tsx`, `src/sync/playback.ts`, `public/sw.js`.
- Build/deployment/schema: `package.json`, `package-lock.json`, `.npmrc`, `vite.config.ts`, `tsconfig.server.json`, `tools/clean-build.mjs`, `.env.example`, `.dockerignore`, `Dockerfile`, `render.yaml`, `supabase/schema.sql`.
- Tests: existing storage/security/room/production/preferences/output-sync/integration tests; new artwork and HTTPS proxy/shutdown tests with explicitly public localhost-only TLS fixtures.
- Documentation: `README.md`, this report and `browser-smoke.jpg`.

`render.yaml` is only a repository configuration file; no Render service was contacted or changed. The archive contains no `.env`, production secrets, databases, local test data, `node_modules` or generated `dist`.

## UI and synchronization

SHA-256 comparison against the supplied ZIP confirms byte-identical CSS, Logo3D, icon SVG, shared timeline math, server clock, client clock, drift controller, networking and audio loader. UI layout, colors and animations were preserved.

The only changed file under `src/sync/` is `playback.ts`, for validated saved volume and Media Session artwork lease cleanup. These changes do not wait on artwork to start playback. Room start/maximum-delay math, ping/pong timestamp precision, readiness deadlines, manual compensation, clock filters, drift equations, preload and scheduling remain unchanged. Security checks/persistence waits were not added to the clock/drift hot paths.

Sync regressions cover simulated wired/wired and wired/Bluetooth combinations, 0/100/280/400/500/600/700/900/1200 ms output delays, play/pause/resume, forward/back seek, next/previous/shuffle, delayed readiness, disconnect/reconnect, mid-song attachment, automatic next/loop, high/jittering RTT and smooth convergence without normal hard seeks. Synthetic output spread was approximately 0.02 ms. This is a logical scheduler measurement, not measured physical Bluetooth/wired acoustic arrival.

## Final verification

| Check | Result |
| --- | --- |
| `npm ci` with `NODE_ENV=production` | Passed; build dependencies included |
| `npm audit` | Zero known vulnerabilities |
| `npm audit --omit=dev --include=prod --json` | Zero known production vulnerabilities |
| `npm run typecheck` | Passed |
| `npm test` | 39 passed, zero failed/skipped |
| `npm run build` | Passed: clean React/Vite frontend and Node backend |
| Runtime-only dependency smoke | Compiled production server started, parsed a WAV upload, served an authenticated 206 Range and shut down with Vite/TypeScript removed; reads limited to the project |
| Browser smoke | Existing room UI joined, 100 ms preset survived reload, private artwork loaded, silent fixture audio advanced, diagnostics reported ready/synced and no CSP/console errors |
| Proxy/shutdown smoke | Local HTTPS/WSS proxy preserved auth, clock bursts, reconnect, spoof-resistant IP limits and shutdown cleanup during an upload |
| Client output scan | No credential patterns, private PC paths, injected environment sentinel or source maps |

The test suite exercises real HTTP/WS room isolation and hostile requests in addition to unit/simulation coverage. Supabase behavior is tested with controlled fetch fixtures, not a live account. On Windows the shutdown harness invokes the actual SIGTERM handler through IPC because native process termination bypasses POSIX handlers; no Linux container signal test is claimed. The local npm policy blocks esbuild's optional postinstall, but its platform binary was available and clean builds passed without changing global configuration.

![Existing UI during local browser smoke](browser-smoke.jpg)

## Manual Voroa Mumbai deployment settings

Use Node 24, one instance, and the project root containing `package.json`:

- Build: `npm ci && npm run build`
- Start: `npm start`
- Health: `/healthz`; optional readiness: `/readyz`
- Bind: `0.0.0.0`, using provider `PORT` (fallback 3000)

Required environment for the recommended Supabase deployment:

```dotenv
NODE_ENV=production
APP_ORIGIN=https://letitsync.strr.tech
STORAGE_BACKEND=supabase
SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
SUPABASE_SERVICE_ROLE_KEY=YOUR_FRESH_SERVER_SECRET
SUPABASE_BUCKET=letitsync-audio
```

`APP_ORIGIN` above is the requested example: use the actual public HTTPS origin. It is configuration, not a hardcoded domain. A fresh `sb_secret_` server key is preferred; a legacy service-role JWT is supported. Anon/publishable keys are rejected. Never use a frontend/VITE variable for this key.

Supabase requires writable temporary staging (optional `DATA_DIR=/tmp/letitsync`, or `TMP_DIR`/OS temp); room rows and audio persist in Supabase, so no persistent local disk is required. For production **local** storage instead, use a real mounted persistent absolute `DATA_DIR` plus `LOCAL_STORAGE_PERSISTENT=true`; the app cannot prove the host retains that volume. Default quotas are 25 MiB/file, 200 MiB/room and 800 MiB/library; align bucket and proxy limits before changing them.

## Remaining manual requirements and risks

1. Back up room rows and matching objects, then manually apply `supabase/schema.sql` before deployment. Verify the actual table, private bucket, MIME/file limits and restrictive policies; a custom existing bucket needs equivalent policies. The migration does not move old audio or merge conflicting old/new tables.
2. Manually replace/revoke the credentials previously exposed in chat/screenshots. No real credential was bundled or tested. Review existing object cache metadata. Supabase documents that [signed URL expiry does not purge CDN entries](https://supabase.com/docs/guides/storage/cdn/smart-cdn); [Auth key rotation does not revoke Storage signed URLs](https://supabase.com/docs/guides/storage/serving/downloads). Do not claim immediate download revocation solely from a 300-second token.
3. Configure the proxy to preserve public Host, support WSS upgrades, handle forwarding headers correctly and match body/time limits. Set `TRUST_PROXY` only to verified proxy source CIDRs and prevent direct backend access. With trust disabled, clients behind one proxy share rates/concurrency. No provider IP ranges were guessed.
4. Room codes intentionally grant invited users join/control rights. Leaving clears browser state but copied tokens remain usable until expiry. Accounts, moderation and changed permissions were not introduced.
5. Supabase outages retain coalesced checkpoints and deletion retries while the process is alive. A forced crash during an outage can lose unpersisted changes/outbox work; review orphan objects and provide backups/monitoring. Quotas do not count unrelated objects in a shared bucket.
6. Actual Voroa, live Supabase, Docker image execution, public DNS/TLS, provider cache behavior and physical headphone alignment were not tested. After manual deployment, check readiness/build label, private upload/play/delete, persistence after restart and measured acoustic compensation on both devices.

Dependency audits cover known advisories, not every possible application vulnerability. This report prepares the source for manual deployment and does not authorize or perform publication.
