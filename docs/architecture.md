# LetItSync architecture

React/Vite retains the existing UI. One Express/WebSocket process owns live rooms. SQLite/disk is the local backend; Supabase PostgREST/private objects hold durable room checkpoints/audio in cloud mode. The local cloud directory holds temporary uploads only. Multiple authority replicas are unsupported.

The monotonic timeline contains track, status, position, anchorTime, pauseAt and version. Connected clients request clock samples every 100 ms, with RTT filtering and elapsed-time-bounded offset slew. Browsers may throttle background timers; rate correction remains enabled while hidden and output-delay updates preserve its ongoing convergence. Fresh tracks/resumes/seeks wait for the first ready active listener, then commit one audible timestamp accounting for that listener's output delay and RTT. Other listeners catch up without holding or restarting the room. Devices feed at T−L, estimating audible position as mediaTime−L×rate. Normal drift uses gentle playbackRate changes within 0.995–1.005. Ordinary updates do not hard-seek. Reconnects request current authority state; restart restores paused checkpoints.

Networking accepts fresh authoritative joins after a checkpoint rollback and ignores obsolete socket callbacks. Schema/auth/rate checks precede mutations. Hashing runs at HTTP authorization/initial WS join; sockets retain numeric expiry. Ping/pong/readiness never await cloud requests or media parsing. Duplicate readiness is ignored to avoid repeated broadcasts. Starts remain scheduled; pause is immediate. Automatic compensation uses browser output-latency estimates with a short median filter and manual override. Mobile playback stays on the native media element; a separate timing probe does not route its audio. Missing output timing is shown explicitly. Drift corrections use gradual rate changes without seeks or fades; physical audible alignment still requires device testing.

The controller uses proportional gain 0.3/s with the existing ±0.5% rate bound and 0.2%/s slew limit, checking every 100 ms. Continuous resampling (`preservesPitch=false`) lets tiny corrections reach the audio output. Pitch-preserving stretchers can treat rates close to one as normal playback, particularly at low sample rates, preventing convergence. Correction therefore permits a small pitch shift, bounded by the same speed limit, instead of switching stretch modes or interrupting the track. A deterministic 40 ms start-error regression must settle below 5 ms in twelve seconds; this is a model check, not an acoustic guarantee.

Automatic startup compensation learns up to 500 ms of extra startup lag from the first two seconds of playback. It subtracts phase recovery already applied by rate control from that measurement, uses a five-sample median, and retains the result after drift settles. Future starts feed earlier by the learned amount; the first-ready server deadline includes that lead. This compensation is separate from manual/browser hardware-output calibration and is never subtracted from the drift display. Live reports expose it in the listener list and Tune. Route changes reset learning, calibration changes stop the current measurement, and suspended or invalid timing samples are rejected. Ordinary playback remains uninterrupted while its existing rate controller converges.

Late next-track commits and joins prepare a future song position with a 150 ms initial seek budget. If seeking misses that deadline, the paused output retargets using the measured preparation duration plus 100 ms, for at most three attempts. Already prepared outputs retain their shared start deadline. No catch-up seek occurs after playback starts; this removes the persistent lag caused by calculating a position before a slow seek and playing it afterward.

Shuffle maintains unplayed pool, played IDs and bounded history. Requeues persist. The supplied ZIP automatically refills completed queues from played tracks. Preview does not consume history; ordinary library actions do not restart active playback. Bulk deletion checks confirmed IDs. A durable deletion outbox checkpoints removed metadata before deleting bytes and retries after failures.

Cloud writes are ordered/coalesced background snapshots; HTTP creation/join/upload wait for durability. Failures retain the newest dirty snapshot and report unhealthy storage. Native media playback is independent of constantly fetched streaming chunks. OS suspension and physical output latency remain device constraints.

## Security boundaries

`security.ts` owns env bounds, Host/Origin rules, explicit proxy trust, bounded rate maps, safe UUID names and WS validation. `index.ts` applies room auth, headers, upload/concurrency budgets, WS handshake/flood/connection controls, health and shutdown.

Generated upload paths never use original filenames. Container/MIME/signature checks precede worker metadata parsing with heap/time/abort limits. File token reads/peeks reject declared lengths outside the actual upload before allocating buffers; upload slots remain held until worker termination completes. Artwork is bounded JPEG/PNG/WebP. Reservations count both bytes and individual audio/artwork/pending objects; room locks prevent upload/delete races. Aborted/rejected objects are removed or queued for cleanup. Failed local upload persistence rolls back accepted tracks before broadcast.

`storage.ts` restricts hosted Supabase endpoints/redirects, validates private buckets and signed paths, checks saved room data/shared objects before hydration, and keeps keys server-only. SQL enforces RLS/revoked browser privileges and restrictive object policies. Invalid saved state fails startup instead of selecting arbitrary filesystem paths.

Artwork is room-authenticated and lazily fetched into bounded memory blob URLs. Media Session metadata updates asynchronously without delaying audio. Existing image elements/CSS remain. Browser key migration preserves calibration/session values. The service worker uses network-only navigation with a public offline fallback; it does not cache room, API or media responses. SEO uses the validated public origin, never forwarded Host; private URLs are noindex/no-store. Secret-like VITE names fail build.

Each authenticated socket receives a native WebSocket ping and a lightweight sync tick every 100 ms. Matching native pongs measure each device's RTT on the server, independent of page reports and client versions. Ping freshness and audio-report freshness are tracked separately: a responsive socket may have a current ping while its audio telemetry is unavailable. Probes expire after two seconds; pending probes and timers are cleared when the socket closes. Native frame limits allow the normal probe cadence while remaining bounded.

Server sync ticks prompt the existing four-timestamp clock exchange; local intervals provide a fallback for older servers. A fresh clock reply can drive the playback controller, with local callbacks coalesced to avoid duplicate correction/report ticks. RTT filters and smooth rate limits remain in place; raw RTT is not added to song position a second time. This reduces dependence on background page timers but cannot execute JavaScript in a browser-frozen or OS-suspended page.

Opening the listener list subscribes to a compact 100 ms WebSocket diagnostics feed; it never includes tracks or re-applies playback snapshots. Audio reports remain join-gated, validated and scoped to the current room; old timeline versions are ignored. OS media-session position updates remain limited separately.

## Modules

| Path | Responsibility |
| --- | --- |
| `shared/protocol.ts`, `server/clock.ts` | Timeline math and clock |
| `server/rooms.ts`, `server/shuffle.ts` | Membership, barriers, control, queue/history |
| `server/storage.ts`, `supabase/schema.sql` | Persistence, objects, migration/RLS |
| `server/index.ts`, `server/security.ts` | HTTP/WS boundaries, lifecycle/limits |
| `server/media-validation.ts`, `server/metadata*.ts` | Hostile-media handling |
| `src/sync/*` | Clock, networking, cache, scheduling, drift |
| `src/App.tsx`, `src/styles.css`, `src/Logo3D.tsx` | Preserved UI |
| `src/preferences.ts`, `src/private-artwork.tsx` | Migration/authenticated images |
| `tests/*` | Security and synchronization regressions |
