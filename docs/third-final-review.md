# Third and final production review — LetItSync 1.7.2

Reviewed on 2026-10-04. The supplied source and both earlier hardening passes were reviewed independently. The original ZIP and the 1.7.1 source archive were used for comparisons; the enclosing older checkout is not this project's Git history. No deployment, GitHub upload, infrastructure change, production SQL execution or real credential rotation occurred.

## 1. Third-pass issues found

No critical or high-severity vulnerability was reproduced in this pass. This does not establish that none exist. The following issues were reproduced or established from reachable code:

| Severity | Issue and condition | Resolution/evidence |
| --- | --- | --- |
| Medium | Invalid uploads attempted cloud deletion despite never reaching object storage. During a Storage API outage this could accumulate unnecessary deletion entries, evade reservation accounting and eventually invalidate a saved room on restart. Artwork also consumed an uncounted second object. | Track attempted object writes; remove purely staged rejects locally. Reserve audio plus artwork object slots, and retain reservations until cleanup/outbox checkpointing. Real HTTP/provider fixture proves malformed uploads cause zero cloud PUT/DELETE calls and failed attempted writes retain exactly one cleanup entry. |
| Medium | A failed membership checkpoint left the new member in memory; new rooms were published/persisted before their first member was saved. | Restore members on failed local persistence; publish new rooms only after first membership succeeds. Failure-injection regressions prove no empty durable room or leaked member. |
| Medium | Diagnostic `ready:false` reports could defeat duplicate-readiness suppression and amplify broadcasts. | Keep a separate server acknowledgement version. Repeated ready messages and identical device settings no longer broadcast or change the anchor. |
| Medium, correctness | Thirty legitimate device changes competed with a 24/s room control budget and could disconnect valid listeners. | Independent bounded 60/s device budget; controls remain 24/s and socket budgets remain in place. Thirty real clients all update, receive clock replies and retain the same timeline. |
| Medium, correctness | Reconnecting after a checkpoint rollback rejected the fresh authority's lower version. Old socket callbacks could also affect the replacement connection. | Fresh joined messages establish a new version scope; obsolete socket callbacks are ignored. Regression accepts versions 40, then fresh 32 and 33, while rejecting obsolete/stale messages. |
| Low | Restricted browser storage getters could throw before validation; writes/removals were also unguarded. A readable but unwritable store could override new tab-local settings or restore a removed session. | Guard storage acquisition, reads and writes. Tab-local overrides/removal markers take precedence until successfully stored. Getter, quota and removal failure tests pass. |
| Low/hardening | WS schemas accepted ignored extra/nested properties. Raw invitation codes were normalized before validation, and room-title input could be silently coerced/truncated. | Exact allowed fields per message/action; validate ASCII code input and title type/length/control characters before mutation. |
| Low/hardening | Encoded dotfile URLs fell through to SPA HTML rather than 404. No file contents were exposed in the reproduction. | Decode the public static path before checking hidden segments, including backslashes. Real HTTP tests reject `/%2eenv` and `/%5c.env`. |
| Hardening | Provider JSON response bodies had a timeout but no byte limit. | Stream-count bounded JSON: 32 MiB per 25-room page, 64 KiB for bucket/signing responses. Invalid room response shapes fail clearly. Oversized response regression passes. |
| Compatibility | SVG-only install icons lacked portable PNG fallbacks; the earlier deployment guide recommended Node 24 despite Voroa's documented native Node 22 support. | Rasterize the existing icon into 192/512/180 PNG assets, preserve the SVG, add `.node-version=22`, and validate on Node 22.23.3. No visible application design change. |

## 2. Fixes made

All issues in the table are fixed in the delivered source. No new production dependency was added. New PNG files were generated from the unchanged icon using a bundled authoring tool; that tool is not needed to build or deploy. Version/build identification and the service-worker version are 1.7.2.

## 3. Previous fixes corrected

The earlier readiness suppression trusted client diagnostic state; reservation accounting omitted artwork object slots and released capacity before cleanup; rejected staging files could enter the cloud outbox; preference validation began after a potentially throwing storage getter; encoded sensitive paths received shell HTML; and SVG-only PWA coverage and the native runtime recommendation were incomplete. These were corrected rather than layered with unrelated authentication middleware or sync rewrites. The service-worker documentation was also corrected: navigation uses the network and a public offline fallback, with no response caching.

## 4. Sync engine

Every changed sync-related implementation file in this third pass:

- `server/rooms.ts`: authoritative readiness deduplication, no-op duplicate device updates, membership rollback and safe new-room publication. Barrier participants/deadlines, future start/pause calculations, seek and control equations are unchanged.
- `server/index.ts`: device events use a separate bounded rate budget so a supported room can update together. Ping timestamps and the reply path are unchanged. Other changes concern HTTP input, uploads and public static serving.
- `server/security.ts`: exact WS field validation before dispatch. Static field-set lookups do not add I/O or cryptographic work to clock messages.
- `src/sync/network.ts`: accept a fresh authority checkpoint after reconnect and ignore old socket callbacks. Existing clock sampling, RTT/offset estimation, ping cadence and retry timing are unchanged.
- `src/sync/playback.ts`: route saved-volume writes through guarded preferences. No playback/scheduling/drift/compensation equation changed.

SHA-256 comparison against the original supplied ZIP confirms byte-identical `server/clock.ts`, `shared/protocol.ts`, `src/sync/clock.ts`, `src/sync/controller.ts` and `src/sync/loader.ts`. No database work, filesystem operations, network waits, extra crypto or heavy logging were added to ping/drift paths. Cloud response limits and quota work run during startup/media operations.

## 5. UI

No layout, colors, spacing, typography, animation, navigation, player design or visible interaction was redesigned. CSS, Logo3D and the original SVG are byte-identical to the supplied ZIP. All 343 JSX elements in `App.tsx` match 1.7.1 exactly. The existing build badge now identifies 1.7.2; added install icons are metadata assets. Existing confirmation flows and output controls remain.

![Existing library during third-pass browser verification](browser-smoke-third.jpg)

## 6. Security test results

Passed real HTTP/WS tests for wrong-room state/audio/artwork/upload/single/bulk deletion, rejected wrong-room WS attachment, malformed/oversized Bearer headers (including HTTP 431), origin/Host rejection, spoofed proxy headers, malformed/binary/oversized WS input, unauthenticated events, floods, handshake expiry, invalid Range, sensitive/static paths, wrong media/container/MIME/extension, upload size/concurrency/abort cleanup, persistence rollback, slow peers and safe callbacks.

Passed mocked-provider tests for server-only credentials, new secret-key headers, private bucket enforcement, safe signing paths, no redirects, no-store object uploads, bounded response bodies, quota reservations, coalesced checkpoint retry and rejected-upload cleanup. These do not contact a real Supabase project. Credentials were neither reused nor rotated.

## 7. Sync regression results

Passed production-code scheduler/authority tests with simulated speaker, wired and Bluetooth paths at 0/100/280/400/500/600/700/900/1200 ms, including two wired outputs and multiple different delayed outputs. Coverage includes play/pause/resume, seek/rapid controls, next/previous/shuffle, stale timeline actions, late readiness, attachment mid-track, disconnect/reconnect, checkpoint rollback, automatic next/loop, queue persistence and deletion rollback. High/jittering RTT samples are filtered, and normal drift converges through rate correction without hard seeks. Latest simulated output spread: 0.05 ms. This is a logical simulation, not an acoustic Bluetooth measurement.

Thirty real WebSockets updated together without disconnecting, retained their timeline and received clock replies. A local HTTPS/WSS reverse proxy preserved auth, reconnect and a 30-ping burst. Both SIGTERM and SIGINT handlers, including duplicate signals and an incomplete multipart upload, completed cleanly.

## 8–11. Clean final validation

| Command/check | Final result |
| --- | --- |
| `npm ci` with `NODE_ENV=production` | Passed; 171 packages installed, build dependencies included. Initial full install used Node 24.19.0. |
| `npm audit` | Zero known vulnerabilities across all dependency severities. |
| `npm audit --omit=dev --include=prod` | Zero known production dependency vulnerabilities. |
| `npm run typecheck` | Passed on Node 22.23.3. |
| `npm test` | 52 passed; zero failed, skipped or cancelled, on Node 22.23.3. |
| `npm run build` | Passed on Node 22.23.3; clean client/backend outputs, no source maps. |
| Isolated `npm ci --omit=dev --include=prod` | Passed on Node 22.23.3; 93 packages installed, no Vite/TypeScript. |
| Compiled production-only runtime | Startup, real WAV worker parsing/upload, authenticated 206 Range and actual shutdown handler passed with filesystem reads restricted to the isolated test project. |
| Final source/build scan | No real credential/JWT patterns, private PC paths in build output, environment files or source maps found. Backend identifiers/placeholders and the explicitly public localhost TLS test key were reviewed as intentional. |
| Final diff/UI comparison | Scoped to the reviewed source; unchanged clocks/controller/loader/math/CSS/logo verified. Package and lock versions/direct dependencies match. |

The first broad run caught the encoded-dotfile fallback; its targeted regression then passed and the final complete suite passed. Storage test fixtures also now declare their temporary persistent volume explicitly so tests work under `NODE_ENV=production`. The local installation policy blocked esbuild's optional postinstall; the platform binary was present and clean builds succeeded without changing global policy.

## 12. SEO validation

Production HTTP tests parsed JSON-LD and checked canonical/OG URLs against the configured trusted HTTPS origin, checked sitemap/root URLs and correct asset MIME types, and verified query/invite pages are noindex. Root metadata, robots, sitemap, manifest and social card remain present. Private APIs/media are authenticated and no-store/noindex; unknown API/media/assets do not become public room HTML. Robots is discovery guidance, not authorization. There is no intentional old branding in served application sources; legacy references remain only for migration/cache cleanup.

## 13. PWA/service-worker validation

Manifest JSON, standalone scope/start URL, real PNG signatures/dimensions and Apple touch-icon references pass. Worker tests verify old owned caches are removed while unrelated caches remain; API/audio/artwork/assets are never intercepted or cached; offline navigation returns only fixed public text with no room code/token. Production tests serve the manifest, worker and PNG icons correctly and revalidate worker/manifest caching. Browser create/join/upload/play/pause/reload and authenticated blob artwork worked with no captured console/CSP errors. The browser smoke uses the compiled build on local HTTP development configuration; separate automated tests exercise production HTTPS-origin rules. Installation on physical Safari/iOS/Android was not performed.

PNG fallbacks follow [Chromium manifest guidance](https://web.dev/articles/add-manifest) and [Apple home-screen icon guidance](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariWebContent/ConfiguringWebApplications/ConfiguringWebApplications.html). Full offline music playback is not promised; the fallback asks listeners to reconnect.

## 14. Supabase review

Secrets remain exclusively on the server. Requests target a configured hosted HTTPS Supabase root, disallow redirects and have a 20-second deadline; JSON reads are now byte-bounded. Startup validates the private bucket, saved room/object names, table response and configured limits. Audio/artwork signing is room-authorized and returns a checked provider path with a 300-second token. New uploads explicitly request private/no-store caching. The SQL retains table RLS/revoked browser grants plus restrictive policies for default and legacy buckets. No hosted policy, bucket, key or schema was changed or live-tested.

Before deployment, manually apply/verify `supabase/schema.sql`, back up matching rows/objects and confirm custom-bucket restrictive policies. The migration does not copy existing audio or merge competing old/new tables. Review old object cache metadata: [signed expiry is not a CDN purge](https://supabase.com/docs/guides/storage/cdn/smart-cdn), and [Auth signing-key rotation does not revoke Storage signed URLs](https://supabase.com/docs/guides/storage/serving/downloads).

## 15. Voroa Mumbai readiness

Use one Web Service instance, with the project directory containing `package.json`. `.node-version` selects Node 22; minimum supported version is 22.13 and the tested patch is 22.23.3. The optional Dockerfile still selects Node 24 explicitly. Current [Voroa Node guidance](https://getvoroa.com/docs/deploy-nodejs/) lists native Node 22 support; [WebSocket guidance](https://getvoroa.com/docs/websockets/) documents forwarding upgrades over WSS on the same service port.

| Setting | Exact value |
| --- | --- |
| Build command | `npm ci && npm run build` |
| Start command | `npm start` |
| Health-check path | `/healthz` |
| Optional readiness path | `/readyz` |
| Bind address | `0.0.0.0` |
| Port | `process.env.PORT`, fallback 3000 |
| Replicas | One authority instance |

No provider-specific SDK or code edit is needed. Confirm the actual native runtime patch, public Host forwarding, upgrade/time/body limits, writable staging and resource capacity when manually configuring the service. Docker/Linux deployment was source-reviewed but not executed; no Voroa service was contacted.

## 16. Required environment variables

Recommended Supabase configuration (replace placeholders; never publish credentials):

```dotenv
NODE_ENV=production
APP_ORIGIN=https://YOUR_PUBLIC_DOMAIN
STORAGE_BACKEND=supabase
SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
SUPABASE_SERVICE_ROLE_KEY=YOUR_FRESH_SERVER_SECRET
SUPABASE_BUCKET=letitsync-audio
```

The bucket variable defaults to `letitsync-audio` but must match the bucket used by your installation. `PORT` is supplied by the host; do not hardcode a different listening port. `DATA_DIR=/tmp/letitsync` is an optional explicit cloud staging location; otherwise `TMP_DIR`/OS temp supplies staging. Optional quotas/deadlines/session limits are listed in `.env.example`.

Leave `TRUST_PROXY` empty until exact proxy source addresses/CIDRs and forwarding behavior are verified. If configured, expose the backend only through those trusted proxies; never trust a hop count, universal range or arbitrary incoming forwarding headers. The empty default shares an IP budget behind one proxy, so verify this before inviting a full room. `PUBLIC_URL` is only a compatible alias for `APP_ORIGIN` and must not conflict. `VITE_BUILD_COMMIT` may contain a validated Git SHA for the existing build badge. No `HOST`, database URL, browser Supabase key or invented variable is required by this implementation. Use Voroa's [environment settings](https://getvoroa.com/docs/environment-variables/) for server secrets.

## 17. Storage requirements

Supabase persists room metadata and private media; its local directory is writable staging only and can be ephemeral. Allow headroom for the default two simultaneous 200 MiB upload batches, metadata workers and temporary artwork. Defaults: 25 MiB/file, 200 MiB/room, 800 MiB shared library, 20 files/batch, 500 tracks/room and 5,000 combined audio/artwork/pending objects. The object cap includes cover art: a song with a cover uses two slots. If migrating a larger installation, review limits before accepting uploads. Pending deletions retain their quota until removed.

For local production mode, use `STORAGE_BACKEND=local`, an absolute persistent mounted `DATA_DIR`, and `LOCAL_STORAGE_PERSISTENT=true`; Supabase variables are then unnecessary. The app cannot verify volume persistence or provider capacity. Back up SQLite/WAL and matching files together. Keep the server's data directory private to its operating-system user.

## 18. Files changed in this third pass

- Server: `server/index.ts`, `server/rooms.ts`, `server/security.ts`, `server/storage.ts`.
- Frontend: `src/App.tsx`, `src/main.tsx`, `src/preferences.ts`, `src/private-artwork.tsx`, `src/sync/network.ts`, `src/sync/playback.ts`.
- Public/HTML: `index.html`, `public/manifest.webmanifest`, `public/sw.js`; new `public/icon-192.png`, `public/icon-512.png`, `public/apple-touch-icon.png`.
- Configuration: `package.json`, `package-lock.json`, `.env.example`; new `.node-version`.
- Tests: `tests/integration.test.ts`, `tests/preferences.test.ts`, `tests/production.test.ts`, `tests/proxy-shutdown.test.ts`, `tests/room-security.test.ts`, `tests/security.test.ts`, `tests/storage.test.ts`; new `tests/network.test.ts`, `tests/pwa.test.ts`, `tests/third-pass.test.ts`.
- Documentation: `README.md`, `docs/architecture.md`, historical-report pointer in `docs/production-hardening.md`; new this report and `docs/browser-smoke-third.jpg`.

`supabase/schema.sql`, deployment/container files and the sync math/controllers were reviewed but not changed in this pass. ZIPs, tool/runtime downloads, scratch fixtures, logs, dependencies, build output and databases are excluded from the delivery.

## 19. Remaining risks and manual actions

1. Apply/verify the hosted schema and policies, use the right private bucket, back up existing data, and manually replace/revoke server credentials exposed earlier. No real secret is included or rotated by this review.
2. Verify the actual Voroa runtime, HTTPS/WSS proxy, health checks, temporary disk and RAM/CPU under expected load. Keep one instance; the application does not coordinate multiple authorities. Distributed denial of service and host/network outages need provider controls and monitoring. Anonymous room creation/invitation remains the requested model; finite quotas can be exhausted, and room cleanup is an operator decision.
3. Anyone knowing an invitation code can join and control/delete room music, as requested. Prefer random codes; short custom codes are guessable. Leaving clears the local session but does not revoke a copied token before its bounded expiry. Signed media URLs are temporary bearer capabilities; review existing caches and do not promise immediate revocation.
4. Cloud checkpoint outages retain coalesced in-memory state; a forced process loss during an outage can lose changes since the last durable checkpoint. Cleanup retries depend on storage recovering. Metadata worker heap/time limits do not replace operating-system/container memory controls or future dependency advisories.
5. Physical Bluetooth/wired acoustic alignment and Safari/Firefox/iOS/Android playback/install behavior remain manual device checks. Logical scheduler tests and the Chromium browser smoke do not establish every route's real output latency or zero audible cuts on unavailable hardware. OS suspension and audio permissions remain constraints.

## 20. Final deployment status

**READY FOR MANUAL DEPLOYMENT** of this reviewed source, using the documented runtime/configuration and manual provider prerequisites. No unresolved reproduced application defect remains from this pass. This is a tested source readiness assessment, not a deployed-service certification or a guarantee of perfect security.

## Review coverage and trust boundaries

Untrusted surfaces are Internet HTTP/WS input, invitation participants, uploaded media/metadata, diagnostic reports and browser preferences. The operator's configuration, provider credentials, process filesystem ownership and Supabase service-role boundary are trusted. Browser room tokens authorize only their room; a code intentionally grants admission, not ownership. Public assets/SEO/health contain no library or server credentials. The original source, preceding fixes, runtime modules, dependency lock, configuration, schema, tests and significant baseline diffs were inspected before fixes; final source/build/diff checks were repeated only for new changes or failed checks.

| Requested passes | Coverage and evidence |
| --- | --- |
| 1 Attack surface | Create/join: anonymous, bounded 32 KiB JSON, 20/IP/min and 400 globally/min. State/media/upload/delete: per-room token; ownership checked server-side; bounded reads/mutations/uploads. WS: strict origin/Host, 8 KiB payload, join timeout, per-IP/global connection caps, message/action/device budgets. Public static/SEO/health: fixed public output only. |
| 2–3 Auth and authorization | 256-bit random tokens, SHA-256 storage, validated fixed-length Bearer format and expiry; room lookup precedes member/track authorization. No token URLs/logs/cookies. Wrong-room HTTP and WS tests pass. No frontend role grants authority. |
| 4–9 WS, HTTP, origin/proxy, rates, codes, input | Bounded protocol fields/maps, backpressure, heartbeat, 16 KiB headers, 2,048-character URL, JSON/header/upload deadlines, explicit origin/proxy rules. Exact fields and raw code/title validation added. Thirty-device legitimate traffic and spoofed headers tested. |
| 10–15 Upload/artwork/audio/filesystem/Supabase/SSRF | Generated UUID basenames, staging/cleanup, limits, worker signature/duration checks, bounded raster artwork, validated Range/authenticated media, private provider path and redirect rules, bounded upstream JSON. No user-supplied remote fetching or shell execution. Trusted storage ownership remains a boundary. |
| 16–18 XSS/CSRF/prototypes | React escapes metadata/name/title text; uploaded SVG/HTML rejected; private art uses blobs. CSP tested with final assets. Mutation auth uses explicit room Bearer tokens plus origin/Fetch-Site checks; no ambient auth cookie. No untrusted prototype merges; strict WS keys reject nested extras. |
| 19–23 DoS/races/errors/privacy/logging | Bounded capacity/concurrency/timers/history/cache/outbox; upload/delete room locks; local rollback; coalesced cloud writes. Send/callback/worker errors guarded and provider details sanitized. No room tokens, signed URLs or private filenames logged by application error paths. Quota/outage/operator residuals above. |
| 24–28 Secrets/dependencies/build/headers/cache | Current audits zero known issues; lock matches package. No production secrets/env files/maps in delivery. Server keys excluded from client; production CSP/SEO/no-store/HSTS and private uploads tested. Runtime-only installation verified. |
| 29–35 PWA/branding/SEO/a11y/performance/memory | Worker privacy/offline/cache migration and icon tests; runtime SEO parsing/MIME. CSS/JSX/focus/labels/reduced motion preserved. Private art lease/eviction/abort tests; socket/timer/map cleanup reviewed. Clock hot paths retain timing math and no cloud waits. |
| 36–42 Voroa/filesystem/health/shutdown/container/static/browser | Native Node 22 production build/runtime checked; bind/env/health/readiness inspected and tested. Both actual signal handlers tested through Windows IPC. Non-root Docker/compose reviewed, not executed. Encoded static boundaries fixed; Chromium UI smoke passes, other hardware/browser gaps disclosed. |
| 43–46 Sync stress/adversarial/tests/config | Scheduler/controller/authority/output-delay/RTT/stale/reconnect/queue/control regressions plus real 30-client burst; real hostile HTTP/WS tests; final 52-test suite. Production configuration failures tested, exact supported settings documented. |
| 47–50 Final scans/diff/clean validation | Reviewed secret/brand matches; only intentional migration/fixture references. Compared originals/prior archive, verified unchanged UI and clock/controller sources, fresh install/audits/typecheck/build/tests/runtime and final artifact checks. |

