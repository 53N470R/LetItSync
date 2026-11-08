# LetItSync architecture

React/Vite retains the existing UI. One Express/WebSocket process owns live rooms. SQLite/disk is the local backend; Supabase PostgREST/private objects hold durable room checkpoints/audio in cloud mode. The local cloud directory holds temporary uploads only. Multiple authority replicas are unsupported.

The monotonic timeline contains track, status, position, anchorTime, pauseAt and version. Connected clients request clock samples every 100 ms, with RTT filtering and elapsed-time-bounded offset slew. Browsers may throttle background timers; rate correction remains enabled while hidden and output-delay updates preserve its ongoing convergence. Fresh tracks/resumes/seeks wait for the first ready active listener, then commit one audible timestamp accounting for that listener's output delay and RTT. Other listeners catch up without holding or restarting the room. Devices feed at T−L, estimating audible position as mediaTime−L×rate. Adaptive playbackRate changes catch up larger gaps within 0.985–1.015, tapering toward the 0.995–1.005 range near alignment. Ordinary updates do not hard-seek. Reconnects request current authority state; restart restores paused checkpoints.

Networking accepts fresh authoritative joins after a checkpoint rollback and ignores obsolete socket callbacks. Schema/auth/rate checks precede mutations. Hashing runs at HTTP authorization/initial WS join; sockets retain numeric expiry. Ping/pong/readiness never await cloud requests or media parsing. Duplicate readiness is ignored to avoid repeated broadcasts. Starts remain scheduled; pause is immediate. Automatic compensation uses browser output-latency estimates with a short median filter and manual override. Mobile playback stays on the native media element; a separate timing probe does not route its audio. Missing output timing is shown explicitly. Drift corrections use gradual rate changes without seeks or fades; physical audible alignment still requires device testing.

The controller uses proportional gain 0.7/s with an adaptive ±0.5–1.5% rate bound and a 0.4%/s slew limit, checking every 100 ms. It predicts phase accumulated while returning to normal speed to begin braking before zero. Continuous resampling (`preservesPitch=false`) lets tiny corrections reach the audio output. Pitch-preserving stretchers can treat rates close to one as normal playback, particularly at low sample rates, preventing convergence. Correction therefore permits a temporary speed/pitch glide, bounded by the same rate limit, instead of switching stretch modes or interrupting the track. Deterministic 130 ms and 40 ms start-error regressions must settle below 5 ms in fifteen and twelve seconds respectively, with bounded overshoot; these are model checks, not acoustic guarantees.

Automatic timing compensation evaluates fresh drift on every 100 ms playback-control cycle throughout the song, without a startup-only cutoff. It accounts for phase recovery already applied by rate control and bounds the learned lead to 0–500 ms. Two consecutive estimates within 3 ms agree quickly (200 ms at normal cadence); otherwise the last five estimates provide a median that rejects isolated spikes. Future starts feed earlier by that amount; the first-ready server deadline includes the lead. Current playback converges with the smooth rate controller, and compensation is never subtracted from the drift display. Browser hardware-output timing is sampled on the same control cycle with its existing median filter; manual calibration remains separate. Calibration changes rebase learning to avoid counting the same change twice. A stalled or outlying measurement is skipped and fresh measurements resume automatically. Route changes reset learning, which continues immediately if audio is playing. Live reports expose the compensation in the listener list and Tune.

Late next-track commits and joins prepare a future song position with a 150 ms initial seek budget. If seeking misses that deadline, the paused output retargets using the measured preparation duration plus 100 ms, for at most three attempts. Already prepared outputs retain their shared start deadline. No catch-up seek occurs after playback starts; this removes the persistent lag caused by calculating a position before a slow seek and playing it afterward.

Automatic hardware-delay changes travel in the existing compact 100 ms report/feed, without full room broadcasts or device-change commands. The connection still caches current output settings for reconnects. Explicit enable/disable and manual calibration changes keep their immediate device announcements. After a stale or outlying measurement, compensation rebases on fresh data so discarded phase history cannot inflate the next start lead. Filtering can retain a stable value across consecutive control cycles.

Live compensation may change quickly, while an increase carried into a new start is limited to 80 ms above the last applied start lead. This reserves timing headroom when a one-time startup stall does not recur on the next track. Learning uses the exact lead applied to that start rather than the previous displayed estimate. Reductions are immediate; all changes to a playing track still use gradual rate correction.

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
