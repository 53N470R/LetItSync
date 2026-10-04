# Adversarial security follow-up — LetItSync 1.7.3

Reviewed on 2026-10-04 after the completed [third production audit](third-final-review.md). This is a follow-up over existing security implementations and their bypass conditions. The supplied project is in `production`; the enclosing older checkout is unrelated. No GitHub upload, deployment, provider change, live SQL execution or credential rotation occurred.

## Reproduced findings and fixes

| Severity | Finding and attack condition | Reproduction and resolution |
| --- | --- | --- |
| High | A joined guest could submit tiny malformed WAV/AIFF files whose declared chunk sizes drove external buffer allocations outside the worker heap limit. This can threaten availability on memory-limited hosts. | An allocation-blocking worker probe recorded attempted **1,073,741,824-byte allocations from 20-byte files** for WAV CSET and AIFF NAME chunks. The probe blocked the allocations; no deliberate host exhaustion/crash was attempted. `server/metadata-worker.ts` now checks token read/peek lengths and offsets against the actual file before allocation. The same fixtures now produce zero oversized allocation attempts. Real HTTP rejects and cleans both files, releases capacity, then accepts a valid WAV. |
| Medium | Invitation throttling used case-sensitive exact path checks while Express accepts case-insensitive routes and trailing slashes. Anonymous clients could bypass both the 20/IP/minute invitation budget and the 400/minute shared budget. | After exhausting invitations, `/api/rooms/AUDIT/JOIN` still returned 200. After 400 shared requests, `/API/ROOMS/` still created a room with 201. `server/index.ts` now applies invitation classification with Express-compatible capitalization and trailing-slash normalization. Every tested alias returns 429 against the same budgets. |
| Medium | Private-response header classification was case-sensitive. Uppercase API aliases still returned sessions/room state but omitted no-store/noindex headers, potentially permitting unintended browser/intermediary retention. | `/API/ROOMS/` returned a session token and `/API/ROOMS/AUDIT` returned room state without Cache-Control. Header classification is now case-insensitive. Session, state, API errors and media failures across those aliases carry no-store/noindex/noarchive. This prevents future storage; it cannot purge previously retained responses. |
| Additional hardening | Parser completion/cancellation resolved before worker termination completed, allowing upload capacity to be released ahead of resource cleanup. | `server/metadata.ts` waits for termination before resolving/rejecting. A real worker lifecycle regression verifies exited thread IDs after both successful parsing and immediate cancellation. |

The parser uses the maintained packages' public tokenizer APIs. `strtok3@10.3.5` was already installed transitively; it is now declared directly, without adding another package to the dependency tree. No vendor files were patched. File reads remain random-access within the worker and duration/tag/artwork options are preserved. Normal WAV (with embedded PNG), AIFF, MP3 and FLAC fixtures retain their expected metadata.

[Node documents that worker resource limits do not cover external ArrayBuffers](https://nodejs.org/api/worker_threads.html#new-workerfilename-options). The integration uses the documented [music-metadata tokenizer API](https://github.com/Borewit/music-metadata#parsefromtokenizer-function) and [strtok3 file tokenizer](https://github.com/Borewit/strtok3#fromfile-function).

## Reviewed controls and verification scope

| Area | Evidence |
| --- | --- |
| HTTP room isolation | Existing real-server tests cover wrong-room state/audio/artwork/upload/single/bulk deletion. New tests repeat private mixed-case aliases with foreign tokens. Token formats, header size, expiry and query-free authorization remain enforced. |
| WS authorization and input | New real sockets submit malformed device/control/nested-property messages and foreign track IDs for select/enqueue/mark-played/remove-queue. Both room libraries/timeline remain unchanged and clock replies still work. Existing tests cover wrong-room joins, unauthenticated events, binary/oversized input, floods, deadlines, slow consumers, expiry and send failures. |
| Host, Origin, CSRF and proxy trust | Existing negative Host/Origin/cross-site and spoofed forwarding tests; explicit proxy CIDRs, no hop-count/universal trust. Alias regressions exercise genuine trusted client addresses for the shared budget. No browser-held cookie auth or Supabase credential is introduced. |
| Media and storage | Real upload rejection/concurrency/abort/cleanup tests; safe generated object names, private bucket/signing/provider fixtures, range validation, quotas including pending deletes/artwork and rollback tests. Forged-token probes are allocation-blocked and never exhaust the host. |
| Persistence and failures | Coalesced retry, failed member/track/deletion rollback, outbox durability, generic error responses, shutdown with in-progress uploads. New worker cleanup lifecycle checks. |
| Browser/privacy/PWA | Existing guarded storage/artwork and network-only service-worker tests. React metadata remains escaped; uploaded artwork remains raster-only. Fresh source/build secret scan and unchanged UI comparison are recorded below. |
| Dependencies and packaging | Fresh lockfile install/audit/build and production-only runtime checks below. Source archive excludes dependencies, private environment/data, scratch files and build products. |
| Sync preservation | No room, clock, scheduler, controller, loader, protocol, playback or UI implementation was edited in this follow-up. Existing logical output-delay, reconnect, jitter, readiness/queue and 30-client/proxy regressions run in the final suite. Physical output alignment remains a separate device check. |

## Final validation

All final commands completed on Node 22.23.3 with NODE_ENV=production, after the security changes and version/cache update.

| Check | Result |
| --- | --- |
| Fresh `npm ci` | Passed; 171 installed packages, zero reported advisories. |
| `npm audit --json` | Zero known vulnerabilities at every severity. |
| `npm audit --omit=dev --include=prod --json` | Zero known production dependency vulnerabilities. |
| `npm run typecheck` | Passed. |
| Clean `npm run build` | Passed; compiled client/backend, no source maps. |
| Complete `npm test` | **60 passed, 0 failed/skipped/cancelled**, 11.81 seconds. Includes eight new adversarial/parser tests and all prior security/sync/production regressions. |
| Isolated fresh `npm ci --omit=dev --include=prod` | Passed; 93 runtime packages, no Vite/TypeScript, zero reported advisories. |
| Isolated compiled production runtime | Passed startup, actual worker WAV parsing/upload, authenticated 206 Range and graceful SIGTERM handler. Filesystem reads were restricted to that isolated project. |
| Source/build leak scan | 69 source files and 20 built files scanned: no real credential/JWT patterns, private PC paths in the build, environment files or source maps. The labelled localhost TLS fixture key is intentional public test data. |
| Final diff and UI comparison | Only three backend implementation files changed, plus package/build-cache metadata, tests and documentation. All src files match 1.7.2; all 343 App JSX nodes match the earlier UI baseline. Original CSS/logo/SVG/protocol/clocks/controller/loader SHA comparisons pass. |
| Lockfile scope | Restored platform libc metadata removed by the older npm lockfile writer. Relative to 1.7.2, only root version and the already-resolved direct tokenizer declaration change; package resolutions/integrities remain unchanged. The restored lockfile passed the isolated fresh install. |

The initial alias/cache regressions failed against 1.7.2 with the documented bypasses. The guarded parser regression likewise failed by observing WAV/AIFF oversized allocation attempts. All pass after the fixes. No deliberate memory exhaustion was performed. The complete suite reports no new failure, and the synchronization simulation remains a logical test, not a physical acoustic measurement. These results do not establish the absence of every possible vulnerability.

## Remaining boundaries and manual prerequisites

- Invitation codes grant guest access/control/deletion by product design. Random eight-character codes are preferable; short/custom codes are guessable. A copied guest token remains usable until expiry. Confirmation windows prevent accidental deletion, not a malicious invited member.
- Previously exposed service credentials must be revoked/replaced manually. Hosted Supabase table/storage policies, custom bucket restrictions, private bucket status and existing media cache metadata must be verified on the actual project. This review uses provider fixtures and does not certify the hosted configuration.
- Temporary signed media URLs are bearer capabilities until expiry; no claim of immediate revocation or old-cache purge is made.
- Production requires HTTPS/WSS, correctly bounded trusted proxy configuration, a single authority instance, private writable staging/persistent local storage when applicable, and provider request/resource limits. Application quotas are bounded admission controls; public service flooding/distributed exhaustion still requires host protections. Anonymous room creation can fill MAX_ROOMS; inactive room records are not automatically deleted.
- Worker file bounds address forged allocation sizes, not a general OS sandbox or strict total process RSS cap. Keep upload/concurrency limits suited to the host. The existing duration/time/heap/image-size limits remain.
- Forced termination during provider outages can lose changes that have not reached the database. Backups and migrations must be validated against matching audio objects.
- Docker/Linux, physical Bluetooth/wired hardware, non-Chromium/mobile playback and real provider deployment remain unexecuted checks from the previous report. No audible/device or live-provider security guarantee follows from local tests.

## Status

**READY FOR MANUAL DEPLOYMENT — reviewed source 1.7.3**, subject to the manual prerequisites above. No unresolved reproduced application vulnerability remains from this follow-up.

**LIVE PRODUCTION SECURITY: NOT VERIFIED.** Credential replacement, real hosted policies/private storage, provider HTTPS/proxy/resource configuration and device checks were not performed. Use the 1.7.3 source archive rather than the historical 1.7.2 archive; that earlier artifact is preserved unchanged.
