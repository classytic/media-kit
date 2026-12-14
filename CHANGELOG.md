# Changelog

## 3.18.1 — 2026-12-14

- 3.18.1: ranges from the fleet catalog, always >=floor (peers mongoose >=9.13.4, @classytic/mongokit >=3.50.1, @classytic/repo-core >=0.41.0, @classytic/primitives >=0.41.0). Built with tsdown 0.23 and TypeScript 7 (declarations keep their docblocks), tested on vitest 5; installs with pnpm; release notes come from changesets. Exports `SemaphoreAcquireError`, `SemaphoreOverloadError` (root) and `MediaTransformSource` (`./transforms`). Consumers: meet the raised peer floors.

- `S3Provider.write` takes a stream of unknown length. It went to one `PutObject` with no length, which the SDK refuses (`Invalid value "undefined" for header "x-amz-decoded-content-length"`, seen against Cloudflare R2 with `@aws-sdk/client-s3` 3.1189.0 on 2026-12-11), so a database dump (a gzip stream) could not be stored on S3 or R2. Now a stream is read one part at a time (`partSize`, default 8 MiB, at least 5 MiB; `DEFAULT_S3_PART_SIZE`, `MIN_S3_PART_SIZE`): a stream that ends inside the first part is one `PutObject` of that Buffer, a longer one a multipart upload whose parts are each retried; a failure aborts the upload (no partial object). The size comes from the bytes read (no `stat` after the write). Each upload holds one part in memory. Consumer action: none. Tests: `tests/unit/s3-provider-stream.test.ts`, `tests/unit/s3-provider-retry.test.ts` (a stream's part is now retried).

- `StorageDriver.listPage?(prefix, { delimiter?, limit?, cursor? }): Promise<ListPage>` (types `ListPage`, `ListPageObject`, `ListPageOptions` from the root entry), implemented by `S3Provider` (one `ListObjectsV2` per call, retried like `list`), `GCSProvider` (one `getFiles` page with `autoPaginate: false`, through the storage guard) and `LocalProvider` (sorted keys, one directory level with delimiter `/`, cursor = last key, same path traversal refusal as other calls). `list(prefix)` yields keys only and recurses, so a storage browser needed one HEAD per object and saw no folders or storage class; a page now carries size, modified, etag, storage class and common prefixes. `limit` defaults to 100; outside 1..1000 (or, on Local, a delimiter other than `/`) is a 400 with the new code `media.storage.list_invalid` (`MEDIA_ERROR_CODES.STORAGE_LIST_INVALID`). Consumer action: none. Tests: `tests/unit/list-page.test.ts`.

## 3.18.0 — 2026-12-09

- Peers `@classytic/primitives` and `@classytic/repo-core` >=0.40.0 (the tested floors).

- Dev dependency `mongodb-memory-server` >=12.0.0 (was >=10.0.0); the suites pin MongoDB 9.0.4 with `MONGOMS_VERSION` in `vitest.config.ts`.

- **Storage outages end in a typed 503, fast.** `GCSProvider` built its `Storage` with the library's own retry on and wrapped every call in its own retry as well; against an endpoint that drops connections, one `exists()` opened about 66 connections a second and had not returned after 120 s (7,931 connections; an IMS load lab saw ~9,400 in 90 s from two uploads, and a node that stayed degraded). Now: the client this provider builds has `retryOptions.autoRetry: false` (`libraryRetry: true` restores it), so the provider's retry is the only layer (full jitter); each metadata-sized call (stat, exists, delete, copy, list, session creation, the MD5 check) has a timeout per attempt (`timeoutMs`, default 5 000) and a deadline across its retries (`deadlineMs`, default 12 000); a circuit breaker per provider (`circuitBreaker`, default `{ failureThreshold: 5, cooldownMs: 30_000 }`, `false` turns it off) fails every call fast after five consecutive failed attempts and lets one probe through after the cooldown; `read` and stream `write` fail fast while it is open. An outage (network error, timeout, 408/429/5xx after the retries, or an open breaker) throws 503 `media.storage.unavailable` with `retryAfter` (seconds) on the error and in `meta`; a 404/403 is unchanged and counts as storage being reachable. Same outage after the change: 5 connections, typed 503 in under 2 s, then none while the breaker is open. A `storage` you pass keeps its own settings (turn its retry off yourself). `withStorageResilience(driver, { timeoutMs?, deadlineMs?, retry?, circuitBreaker? })` puts the same timeout, deadline and breaker around any driver's `stat`, `exists`, `delete`, `copy` and `move` (gating `read` and `write`); `CircuitBreaker` and the `DEFAULT_*` values are exported from the root entry. `RetryOptions.jitter: 'partial' | 'full'` (default `'partial'`, unchanged). `confirmUpload` passes that 503 through when its `stat` fails (it was rewrapped as a generic 'Cannot verify uploaded file metadata' error). Consumer action: none; a host that relied on the library retrying reads for minutes now gets the 503 instead. Tests: `tests/unit/storage-resilience.test.ts`, `tests/integration/confirm-storage-unavailable.test.ts`.

- `registerExternal({ url, verify: { accept, timeoutMs? } })` checks the link once before registering: one SSRF-guarded request for its first byte. A content type outside `accept` (`'image/*'` or an exact type) is 400 `media.external.not_accepted`; otherwise the checked type becomes `mimeType`. Nothing is downloaded or stored. `probeUrlContentType(url, timeoutMs?)` is the default probe; `external.probe` replaces it (a host with its own egress). Additive. Test: `tests/integration/external-verify.test.ts`.
- `repositories.media.sweepFailedUploads({ processingBefore, failedBefore, limit?, dryRun?, only? })`: a row stuck in `processing` past its timeout becomes `error` ("Processing timed out"). An `error` row marked as a failure (`metadata.failure`, now written by every failed upload) is purged with its files after the retention. A scan-quarantined row (`metadata.quarantine`, now written by both upload paths) is never purged, and an `error` row with neither marker is kept and counted (`unclassifiedKept`). On a host without a storage budget, an object a direct upload wrote and nothing confirmed is deleted after the same retention, and only keys this engine minted are considered. Each sweep caps its work at `limit` and returns a report; `dryRun` changes nothing. `failureMarker` and `quarantineMarker` are exported. Consumers: schedule the sweep (spine-media does). Older `error` rows have no marker and stay until a `db:` script marks them. Test: `tests/integration/failed-uploads.test.ts`.
- Declared variants are never silently short. Sizes an upload states (`UploadInput.sizes`) are required: with no image processor (processing off, or sharp missing) the upload is refused with 503 `media.variants.unavailable` and nothing is stored, and a processor failure fails the upload instead of storing the original without them. `UploadInput.clientVariants` + `declaredVariants` store variants made on the client, and `ConfirmUploadInput.declaredVariants` (a list, or a function of the folder) checks a direct upload's. Each is checked from its own bytes: exactly the declared names, longest edge `min(maxEdge, primary's)` within 2px or 1%, and WebP/AVIF/JPEG/PNG matching its type. A miss is 422 `media.variants.mismatch`; a declared empty list refuses any variant. `engine.imageProcessing()` says whether the server can process images. `readImageSize`, `sniffImageType` and `assertDeclaredVariants` are exported. Consumers: an upload that relied on getting the original back without its stated sizes now gets a 503 or 422. Tests: `tests/integration/declared-variants.test.ts`, `tests/unit/image-size.test.ts`.
- `UploadInput.sizes` (and `processImage` `sizes`): an upload's size variants in place of the engine's `processing.sizes` (a folder's declared variants); `[]` makes none. Test: `tests/unit/process-image-cleanup.test.ts`.
- **BREAKING: `GCSProvider` objects are private by default.** `makePublic` defaults to `false` (it was `true`: every `write()` and `copy()` called `makePublic()` unless the caller opted out, and on a bucket with public access prevention or uniform access that threw after the object was stored). Public is now stated: `makePublic: true`, or a bucket IAM grant to `allUsers`. With `makePublic: true`, a refused grant (400 uniform access, 403 no ACL permission, 412 public access prevention) deletes the object and throws 500 `media.storage.public_refused`; the provider remembers the refusal and fails later public writes before uploading. A write with `acl: 'private'` (private-visibility uploads) is never made public; `acl: 'public-read'` is. `acl: 'authenticated-read'` is refused on GCS. Consumer action: a host that serves public media from GCS through per-object ACLs passes `makePublic: true`; a host whose bucket grants public read through IAM, or that already passed `makePublic: false`, changes nothing. `S3Provider` already wrote no ACL by default; its `public-read` ACL is sent with the write, so a refusing bucket refuses the write and leaves no object.
- `GCSProvider` takes injected auth: `authClient` (an `AuthClient` or `GoogleAuth`: impersonation, Workload Identity Federation, downscoped) or a ready `storage`. With `authClient` the provider builds a `Storage` around it and nothing else; with `storage` it builds nothing. `authClient` with `storage`, either with `keyFilename`/`credentials`, or `storage` with `projectId`/`apiEndpoint`, throws 500 `media.storage.config_invalid` at construction. `apiEndpoint` points the built client at a GCS-compatible endpoint. `S3Provider` takes a ready `client: S3Client` the same way (refused with `credentials` or `forcePathStyle`). Test: `tests/unit/gcs-provider.test.ts`, `tests/unit/s3-provider-client.test.ts`.
- `GCSProvider` stream writes are resumable. `resumable: boolean | 'auto'` (default `'auto'`: a session when the stream's size is unknown or above `resumableThreshold`, default 8 MiB), `resumableChunkSize` (default 32 MiB, a multiple of 256 KiB; a non-multiple throws `media.storage.config_invalid`). Each chunk waits for its response, so the chunk size sets throughput on a long round trip, and each upload holds one chunk in memory (N concurrent uploads hold N x chunk): a 64 MB stream from Dhaka to us-central1 ran at 2.0 MB/s with 8 MiB chunks, 4.2 MB/s with 32 MiB and 3.6 MB/s as one simple request; 133 MB took 69 s at 8 MiB and 33 s at 32 MiB. After a lost connection or a 408/429/5xx the provider asks the session for its committed offset and continues from there with the bytes it still holds; the source stream is never rewound or re-read. After `retry.maxRetries` failures without progress, or when the server needs bytes no longer held, the write throws 503 `media.storage.upload_interrupted`; `resumeStateOf(err)` returns `{ uri, offset }` (kept off `meta`: the URI is a write capability) and `write(key, streamFromOffset, type, { resume })` continues the same session. The stored object's MD5 is checked against the bytes sent (502 `media.storage.integrity_mismatch`, object deleted). Write options (`GCSWriteOptions`): `size`, `onProgress(bytes)` (server-committed bytes for a session), `resumable`, `resume`. Exports from `/providers/gcs`: `GCSWriteOptions`, `GCSResumeState`, `GCSAuthClient`, `resumeStateOf`, `GCS_RESUMABLE_QUANTUM`, `DEFAULT_GCS_RESUMABLE_THRESHOLD`, `DEFAULT_GCS_RESUMABLE_CHUNK_SIZE`. Consumer action: none; a stream of unknown size now takes a session (one extra request). Test: `tests/unit/gcs-provider.test.ts` against a local endpoint speaking the resumable protocol (`tests/helpers/fake-gcs-server.ts`).
- Docs and skill lead GCS auth with the runtime identity and an injected `authClient`; key files are the last resort.

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
adhering to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 3.17.0 — 2026-11-30

### Changed - `verifyContent` checks that the bytes ARE the declared format; per-purpose file policy

- **`fileTypes.verifyContent: true` now refuses a declared signed format whose bytes are not that format** (PNG, JPEG, GIF, WebP, AVIF, HEIC, BMP, PDF): a text file declared `image/png` was stored as an image because an unrecognised sniff passed. It still refuses HTML/SVG declared as an inert type; types without a fixed signature (text, SVG, office) keep only that check. Every path: buffered upload, URL import, presigned confirm, multipart completion, derivative PUTs (415 `media.file.content_mismatch`; the stored object is deleted). AVIF and HEIC are told apart from MP4 by their `ftyp` brands. Consumer action: a client that labels a JPEG `image/png` is now refused; send the real type.
- **`fileTypes.byContentType: { [purpose]: { allowed?, maxSize? } }`**: the upload's purpose (explicit `contentType`, else the folder's `folders.contentTypeMap` entry) picks its type list and size cap on every write path (`media.file.type_not_allowed` 415, `media.file.too_large` 413). A purpose may only narrow the engine-wide `allowed` and `maxSize`; a wider list or cap, or an empty list, refuses `defineMedia`. `initiateMultipartUpload` now applies the MIME gate before opening a session, and derivative presigns use the primary's folder. New type export `FilePolicyOverride`. Tests: `tests/integration/file-policy-by-purpose.test.ts`, `tests/unit/content-sniff.test.ts`.

## 3.16.0 — 2026-11-27

### ⚠ Breaking - the usage bridge answers a batch

`MediaUsageBridge.inUse(mediaId, urls, context)` is removed. The bridge is now `usageOf(assets, context)`: it takes up to `MEDIA_USAGE_BRIDGE_BATCH` (100) assets, each `{ mediaId, urls }`, and returns one `{ mediaId, inUse }` per asset. A host answers the whole batch in one query instead of one per asset.

- **An incomplete answer is refused.** An asset left out, answered twice, or answered without a boolean throws 500 `media.usage.unanswered`; it is never read as "unused", because the caller's next step deletes bytes. `bind()` throws when `bridges.usage` has no `usageOf`.
- **`repositories.media.usageOf(ids, ctx)`** returns one row per id asked, in order: `{ id, outcome: 'unused' | 'in_use' | 'missing' }`. One `$in` read and one bridge call per organization for every 100 ids; at most `MEDIA_USAGE_MAX_IDS` (1000) ids, a larger call throws. `assertUnused(id)` is `usageOf` with one id.
- **`unusedCandidates`** checks its page with one bridge call (it asked once per row and re-read each row).
- **`hardDeleteMany`** reads the rows and asks the bridge once per 100 ids, then deletes per asset. A refused asset's `failed` row carries `code: 'media.in_use'`; duplicate ids are processed once; more than 1000 ids throws.
- Exports: `MediaUsageBridge`, `MediaUsageAsset`, `MediaUsageAnswer`, `MediaUsageOutcome`, `MEDIA_USAGE_BRIDGE_BATCH`, `MEDIA_USAGE_MAX_IDS`.

Migration: implement `usageOf` in place of `inUse`; a host with no usage bridge changes nothing.

### Peers

Floors raised to the current releases: `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` `>=3.1178.0`, `@google-cloud/storage` `>=9.0.0` (its breaking changes, the WHATWG `Headers` on `apiResponse`, `ApiError` leaving the root and the low-level request option names, touch nothing the GCS driver calls), `mongoose` `>=9.13.1`, `@classytic/mongokit` `>=3.46.0`, `@classytic/primitives` `>=0.38.0`.

## 3.15.0 — 2026-11-09

### ⚠ Changed - a leaner default index set (about 41% less insert time on a tenant-scoped engine)

Every insert maintains every index, so each unused one is a permanent write tax. The default index set is now what the read paths actually use, measured with the real tenant filters and sorts that `@spinekit/media` exposes (3 tenants x 40,000 rows, `explain('executionStats')`):

- **Tenant-scoped engines no longer create `mimeType_1`, `visibility_1`, `tags_1`, `provider_1`, `uploadedBy_1`.** The planner never chose them for a tenant-filtered list; it used `{tenant, createdAt, _id}` with or without them, and the plans were equal or faster without.
- **`filename` is `{ <tenantField>, filename }` instead of a tenant-blind `filename_1`.** It is used (exact lookup, sort by name), but a tenant-blind index scans every tenant's names in order, so its cost grows with the number of tenants. Without any `filename` index an exact lookup scanned the whole tenant (40,000 keys, 159 ms).
- **The text index `media_text_search` is opt-in: `schemaOptions: { textIndex: true }`.** Nothing in media-kit or spine-media queries with `$text` (spine's list search is a regex over `filename`/`title`/`tags`, which a text index cannot serve), and the index alone was about a third of insert time. Applies with tenancy on or off.
- **Tenancy off is otherwise unchanged:** the single-field indexes stay, because there is no tenant to lead them.

Measured insert throughput (45,000 documents, alternating order, 5 rounds, warm-up discarded, one local mongod): 26,219 docs/s with the 3.14 index set, 44,352 docs/s with this one. Absolute numbers will differ on a replica set; the relative saving is what to expect.

Migration: run `syncIndexes()` once. It drops the removed indexes and builds `{tenant, filename}`; the build takes time on a large collection, so schedule it. A host that calls `$text` sets `schemaOptions.textIndex: true` first. Sorting a tenant's list by `size` still has no supporting index (it scans and blocking-sorts the tenant, 153 ms at 40,000 rows); index it with `schemaOptions.extraIndexes` or stop exposing that sort. Pinned by `tests/integration/index-set.test.ts`.

## 3.14.0 — 2026-11-08

### ⚠ Changed - the key-ownership unique index is per tenant when tenancy is on

`media_key_unique` (one record may own a storage key) was a GLOBAL unique index, which made the collection impossible to shard by tenant: MongoDB refuses `shardCollection` when a unique index does not start with the shard key (measured on a real sharded cluster). With a field-scoped tenant it is now `{ <tenantField>, key }`, named `media_key_tenant_unique`; with tenancy off it stays global. The cross-tenant guard is unchanged: `assertTenantBinding()` refuses a foreign tenant's key, and the key embeds `__t-<tenant>`, a timestamp and random bytes. Run `syncIndexes()` once: it drops the old index and builds the new one. `tests/integration/tenant-prefixed-uniques.test.ts` fails if any unique index loses the tenant prefix.

### Fixed - `purgeDeleted()` and `purgeStalePending()` drained one page

Both read a single `getAll()` page (10 rows), so one call removed ten rows however large the backlog: a daily cron cleared ten files a day and the storage objects behind the rest were never freed. They now walk every candidate with a forward-only `_id` cursor in batches of 100 (as `purgeExpired` already did); a delete that fails stays behind the cursor and is not retried. `tests/integration/purge-drains-backlog.test.ts` (10 of 250 and 10 of 130 on the old code).

### Added - `LocalProvider` signs an exact upload size

`getSignedUploadUrl(key, contentType, expiresIn, { size })` binds the exact byte count into the signed claims, and `acceptSignedUpload` refuses a body of another length with `media.upload.size_mismatch` (400) before writing. `exactUploadSize` advertises it. This is what quota-managed uploads need from a local driver.

### Changed - peer floors to the latest published

`@classytic/mongokit >=3.45.0` (time bounds are server-side `maxTimeMS`; the MongoDB driver 7.8 under mongoose 9.12 ignores `timeoutMS`, so do not pass it to `mongoose.connect()`), `@classytic/primitives >=0.37.0`, `@classytic/repo-core >=0.38.0`, `mongoose >=9.12.0`, `@aws-sdk/client-s3` and `s3-request-presigner` `>=3.1164.0`. Dev toolchain: tsdown 0.23.7, Biome 2.6.6. The scale design for media is in `spine/docs/scale-media.md`.

## 3.13.0 — 2026-10-19

### Changed — peer floors to the latest published

mongokit `>=3.43.0`, primitives `>=0.34.0`, repo-core `>=0.31.1`, mongoose `>=9.11.2`, zod `>=4.6.7`, `@aws-sdk/client-s3` and `s3-request-presigner` `>=3.1152.0`, `@google-cloud/storage >=8.4.0`, sharp `>=0.35.5`.

### Added

Add `./storage-budget` and `./storage-budget/mongo`: guarded byte reservations, exact-length signed uploads, transactional confirmation, and retry-safe accounting. Track abandoned uploads and detached media, protect referenced assets through a usage bridge, and release bytes only after storage deletion succeeds. Preserve configured key prefixes and verify prefix/folder ownership during confirmation.

## 3.12.0 — 2026-10-17

### Added: `getSignedReadUrl(key, expiresIn, { responseType, responseDisposition })`

An optional `StorageDriver` method (GCS, S3 and the router implement it) for a signed read URL that
pins the response headers storage sends: GCS V4 `response-content-type` / `response-content-disposition`
(covered by the signature), S3 `ResponseContentType` / `ResponseContentDisposition`. A viewer then gets
the declared type and the server decides inline vs download, whatever the object metadata says.
Additive: `getSignedUrl` is unchanged. Type `SignedReadOptions` exported.

### Fixed: client-caused failures throw typed errors, not a bare `Error` (500)

Every client-caused refusal is now a repo-core `HttpError` with a stable `code`, so arc's error handler
answers with the right status instead of `arc.internal_error` 500. Codes are exported as `MEDIA_ERROR_CODES`
(type `MediaErrorCode`); messages are unchanged.
- 415 `media.file.type_not_allowed`: disallowed MIME at upload, presign, batch presign, confirm (client or storage type) and multipart completion.
- 413 `media.file.too_large`: declared or storage-reported size over `fileTypes.maxSize` (also URL import).
- 409 `media.upload.not_found`: `confirmUpload` of a key with no stored object.
- 400 `media.file.empty`, 415 `media.file.content_mismatch` (`verifyContent`).
- 404 `media.asset.not_found` (tags, focal point, revoke, replace, transforms, signed asset URL), 404 `media.variant.not_found`.
- 400 `media.focal_point.invalid`, 400 `media.transform.unknown_op`, 400 `media.key.invalid` (LocalProvider traversal).
- 422 `media.scan.rejected` / 502 `media.scan.failed` (direct upload and confirm).
- URL import: 400 `media.import.invalid_url`, 400 `media.import.url_blocked` (SSRF guard), 422 `media.import.fetch_failed`.

Driver-capability and configuration errors (a driver without presign/multipart, a missing TransformBridge,
bad signer config) stay plain `Error`s: they are host wiring faults, not the caller's.

### Security: `verifyContent` now covers bytes the API never saw (presigned / multipart / derivatives)

The magic-byte sniff ran only on buffered `upload()`, so a client could PUT HTML labelled `image/jpeg` to a
presigned URL and confirm it. With `fileTypes.verifyContent: true`, `confirmUpload`, `completeMultipartUpload`
and every declared derivative now read the first 4 KB of the stored object (the driver's existing ranged
`read(key, { start, end })`, implemented by S3, GCS and Local) and apply the same rule as `validateFile`
(active HTML/SVG declared as an inert image/video/audio type). On a mismatch the object is deleted and the
call answers 415 `media.file.content_mismatch`. A driver that ignores the range is consumed only up to the
head and the stream destroyed, so no driver ever downloads the whole object for this. No read-back happens
when `verifyContent` is off. New helpers: `readStoredHead`, `CONTENT_SNIFF_BYTES` (internal).

### Fixed: `fileTypes.verifyContent` was stripped by `defineMedia`

`fileTypesSchema` did not declare `verifyContent`, so the Zod parse dropped it and the validated `fileTypes`
replaced the host's: the switch never reached the engine on any path. Hosts that set it (e.g.
`@spinekit/media`, which defaults it to `true`) now actually get content verification.

### Added: `LocalProvider` presigned PUT for development (`presign` option)

`new LocalProvider({ ..., presign: { enabled, uploadUrl, secret, maxBytes? } })` gives the local driver
`getSignedUploadUrl` (an HMAC-signed, expiring PUT URL on the host's API, via `./signing`) and
`acceptSignedUpload({ query, contentType, body })`, a framework-agnostic receiver the host mounts on one PUT
route. The two-phase upload then runs identically without S3/GCS. Off unless `enabled === true`; when off the
driver has no `getSignedUploadUrl` and the receiver answers 404 `media.upload.receiver_disabled`. Upload URLs
carry a signed `op=put` claim, so a GET-serve signature from the same secret never authorises a write.
`presign.now` injects the clock for signing and expiry.

### Added: `SignUrlInput.now` (`./signing`)

`sign()` accepts an optional clock override in unix seconds, mirroring `verify({ now })`, so a host with an
injected clock signs and verifies on the same time base.

### Changed — peer floors

`@classytic/mongokit` `>=3.41.0`, `@classytic/primitives` `>=0.32.0`, `mongoose` `>=9.11.0`.

## 3.11.0 — 2026-10-11

### Changed: peer floor `@classytic/primitives` `>=0.25.0` → `>=0.31.0`

Aligned with the current release; verified on a fresh install. 3.10.1 was never published — this release carries its fix and floors.

### Fixed — serving an unknown file or variant answers 404, not a 500

`AssetTransformService.handle` threw a plain `Error("File not found")`, which a host serves as a server
error. An unknown or malformed id now answers 404 `{ error: { code: "media.serve.not_found" } }` and an
unknown variant 404 `media.serve.variant_not_found`, `Cache-Control: private, no-store` — like the
existing 403/400 answers. Pinned in `tests/integration/private-media.test.ts`.

### Changed: peer floors raised to `@classytic/mongokit >=3.40.1` and `@classytic/repo-core >=0.31.0`

These are the minimum versions this package supports. Older versions miss three contracts a host now relies on:
- **Scoped joins:** a `$lookup` reads the joined collection under its own repository's scope, and a join no
  repository governs is refused with a closed `mongokit.join.*` code. Before, it was joined unscoped.
- **Cursor refusals:** a tampered or foreign keyset cursor is refused with repo-core's
  `repo.cursor.invalid` or `repo.cursor.scope_mismatch`.
- **Query-bound defaults:** `configureQueryDefaults`, `configureAggregateDefaults` and
  `configurePaginationDefaults` give every read a time bound and capped counts. Offset pages carry
  `totalIsEstimate` and `countedAt`.

No source change for this. The full suite passes 898/898 against mongokit 3.40.1 and repo-core 0.31.0.

## 3.10.0 — 2026-08-27

### Fixed

- **Cloudinary `getSignedUploadUrl` implemented** — the method was absent, so every
  presigned-upload flow 500'd with "does not support presigned uploads". Returns a
  `method: 'POST'` multipart result with `fields` (api_key, timestamp, signature,
  public_id) the browser sends alongside the file.
- **Cloudinary signature upgraded to v2** — `sign()` now percent-encodes `&` inside
  each `k=v` pair before joining, matching `cloudinary`'s `api_sign_request`. Without
  it a `public_id` containing `&` split into extra parameters when Cloudinary parsed
  the signed string — a crafted id could smuggle parameters the signer never authorised.
- **`resolveKey()` handles both composite and generated key shapes** — `delete`,
  `exists`, `stat`, `getPublicUrl`, `getTransformUrl`, `getSignedUrl` were broken for
  presigned uploads because only the composite `publicId\nresourceType` key written by
  `write()` was understood. Generated keys (stored by presigned uploads) now resolve
  correctly via extension-based type detection.

### Added

- **`PresignedUploadResult.method`** (`'PUT' | 'POST'`) — declares the HTTP verb the
  client must use; absent = PUT (S3/GCS default unchanged).
- **`PresignedUploadResult.fields`** — multipart form fields for POST-based drivers
  (Cloudinary). PUT drivers leave this absent.
- **`PresignedUploadResult.fileField`** — multipart file field name; absent = `'file'`.
- **`tests/unit/cloudinary-signature.test.ts`** — pins signature v2 byte-for-byte
  against the algorithm transcribed from the official SDK.

### Changed

- **Peer floors raised** — mongokit `>=3.35.0`, primitives `>=0.25.0`,
  repo-core `>=0.25.0`.

## 3.9.0 — 2026-08-17

### Changed — peer floors `@classytic/mongokit >=3.30.0`, `@classytic/repo-core >=0.20.0`

- media-kit's model layer binds through mongokit's `defineModels` /
  `ModelBlueprint` kernel-construction API — `defineMedia(shape).bind(connection,
  runtime)` (STANDARDIZATION-PLAN §5) — which first ships in mongokit 3.30
  (the `dist` imports `defineModels`, so it is a hard runtime dependency). The
  previous floors (`mongokit >=3.14.0`, `repo-core >=0.5.0`) predated that
  adoption and were unsafe: a host on an earlier mongokit crashes with
  `defineModels is not exported`. mongokit 3.30 requires repo-core >=0.20, so
  the two floors move together. Validated green against mongokit 3.30.0 /
  repo-core 0.20.0 (851 tests). Matches the same correction made in
  `@classytic/streamline` 3.0.0.

### Security / reliability — distributed-deployment hardening (review round 3)

- **TUS lock is now token-fenced.** `TusSessionStore`'s lock is a trio —
  `acquireLock(id, leaseMs) → { token, expiresAt } | null`, `renewLock(id,
  token, leaseMs)`, `releaseLock(id, token)`. The ownership token closes the
  lease-expiry hazard (worker A's expired lease can no longer be freed or
  overwritten after worker B takes over). The lock uses a short **operation
  lease** (`lockLeaseMs`, default 30s — NOT the 24h session TTL) and
  auto-renews as a long PATCH streams; a lost renewal stops the write and
  returns `409` to re-sync. A custom store with no lock and no
  `singleReplica: true` logs a one-time boot warning. The `tus-resumable-uploads`
  guide documents the sticky-routing vs. distributed-lock choice with a Redis
  `SET NX PX` recipe.
- **Provider timeouts now cover the FULL operation, not just headers.**
  `providerFetch` keeps its deadline armed through response-body parsing
  (`res.json()`/`res.text()`) via an `unref()`d timer; streaming reads use a new
  `streamFetch` with a header deadline plus a per-chunk **idle watchdog** (a
  socket that goes silent mid-download is aborted). `read()` on every provider
  switched to `streamFetch`.
- **Provider timeout errors no longer leak secrets.** `redactUrl()` strips the
  query string (imgbb's API key lived there) and userinfo — errors carry only
  scheme/host/path.
- **`hardDelete()` no longer swallows read errors.** `getById` already returns
  null for not-found (`throwOnNotFound: false`), so the blanket `catch → false`
  only hid real faults (DB outage, auth, plugin errors) as a false "deleted".
  Removed — unexpected errors now propagate.

### Fixed / hardened — mediums

- **`purgeExpired()` uses a forward `_id` cursor** instead of a growing `$nin`
  exclusion array (which could approach MongoDB's command-size limit under many
  failures). Each candidate is scanned exactly once; the loop still terminates
  on a stuck delete.
- **`StorageRouter` resumable ownership survives restart / replicas.** The owning
  driver is encoded into the returned `uploadUrl` as a `#__mkdriver=<name>`
  fragment (client-side only — never sent on chunk PUTs, round-tripped to
  abort/status), with the in-memory map as a same-process fast path. An
  unresolvable session now **fails explicitly** instead of silently routing to
  the default driver.
- **`Semaphore` gained admission control.** Optional `maxQueue` (503
  `media.overloaded` when the waiting queue is full — queued closures retain
  upload buffers, an OOM vector), `acquireTimeoutMs` / per-acquire `signal`
  (503 `media.acquire_timeout` / `media.acquire_aborted`), and `stats()`
  metrics. Wired to `concurrency.maxQueue` / `concurrency.acquireTimeoutMs`
  (both default to the previous unbounded behavior).
- **Deduplication documented as best-effort.** `DeduplicationConfig` now states
  plainly that it is a check-then-create LOOKUP (not race-fenced), collapses
  sequential re-uploads only, and identifies on `(tenant, hash)` alone — for a
  hard guarantee add a unique partial index.
- **Opt-in magic-byte content verification.** `fileTypes.verifyContent: true`
  makes `validateFile()` sniff the buffer and reject a dangerous
  declared/detected mismatch (content declared `image/*` but sniffing as
  HTML/SVG — the stored-XSS shape). Conservative: unrecognized bytes are never
  rejected. New `src/utils/content-sniff.ts`.

### Changed — peer floor `@classytic/primitives` `>=0.15.0`

- Tracks the ecosystem head (dev `^0.15.0`). 0.15 is strictly additive over
  0.14 (`/event-infra` `propagateHandlerErrors`, `/money` scalar helpers) — no
  media-kit code change required; the bump keeps the fleet aligned.

### Added — honest storage/DB consistency contract for destructive verbs

Object storage cannot roll back inside a database transaction, so the package
now makes its real guarantees explicit instead of implying atomicity it can't
deliver (per the production-hardening review).

- **`hardDelete` is now two-phase (tombstone-first).** It claims a new
  `status: 'deleting'` tombstone BEFORE any storage delete, deletes the bytes,
  and only then removes the DB row. A storage-delete failure PROPAGATES — the
  row stays a visible tombstone rather than a `ready` doc pointing at
  already-deleted bytes (or the row being removed while bytes are orphaned, the
  previous best-effort behavior). `purgeStalePending()` re-drives stale
  `deleting` tombstones to completion (delete is idempotent, so a
  partially-finished pass is safely retried). New terminal state `'deleting'`
  on `MediaStatus`, the schema enum, and `MEDIA_MACHINE` (every live state →
  `deleting`).
- **Destructive verbs reject an externally-managed `ctx.session`.**
  `hardDelete`, `hardDeleteMany`, and `replace` throw `400`
  `media.tx.external_session_unsupported` when handed a host transaction —
  they mutate storage, which the transaction can't roll back, so they must run
  AFTER commit. (Soft delete and reads are unaffected — they're DB-only and
  stay transaction-safe.)
- Regression: `tests/integration/delete-consistency.test.ts` (happy path,
  crash-after-tombstone → sweep recovery, session rejection on hardDelete +
  replace) and the updated `tests/unit/media-state-machine.test.ts`.

### Added — TUS cross-replica locking (`TusSessionStore.acquireLock`)

- `TusSessionStore` gained optional `acquireLock(id, leaseMs)` / `releaseLock(id)`
  (the tusd `Locker` pattern — an atomic Redis `SET NX PX` / DB row lock). When
  implemented, PATCH concurrency is single-writer ACROSS replicas; a second
  concurrent PATCH gets `423 Locked` instead of two replicas reading the same
  offset and corrupting the staged object. When absent, the service falls back
  to the previous process-local set — now explicitly documented as requiring
  sticky single-replica routing rather than being silently unsafe. Tests:
  `tests/unit/tus-resumable.test.ts` (held store-lock → 423; acquire+release
  around a successful PATCH).

### Added — bounded provider HTTP policy (`src/providers/http.ts`)

- Every provider (`imagekit`, `cloudinary`, `cloudflare-images`, `imgbb`, `gcs`
  resumable) that talks to a remote API over `fetch()` now goes through a shared
  `providerFetch` with a **finite deadline** — a bare `fetch()` has no timeout,
  so a stalled dependency could hold an upload-semaphore slot forever and
  eventually wedge all uploads. Two tiers: `upload` (120s, body transfers) and
  `metadata` (30s, control-plane ops). The deadline bounds *time-to-response-
  headers* then clears, so it caps a non-responding provider (including a slow
  `write()`, whose POST resolves only once the server has taken the whole body)
  WITHOUT truncating a legitimate large `read()` stream. A caller `signal`
  composes via `AbortSignal.any`; timeouts surface as a normalized error.
  (Bounded retries with jitter for idempotent ops are a deliberate follow-up —
  not added here, to avoid any double-write risk.) Tests:
  `tests/unit/provider-http.test.ts`.

### Added — `uploadManySettled()` (per-input success/failure reporting)

- `repo.uploadManySettled(inputs, ctx)` returns `{ succeeded: [{ index, media }],
  failed: [{ index, reason }] }` so callers know exactly which inputs failed and
  why (a rejected scan verdict, validation error, storage fault) instead of
  silently dropping them. The existing `uploadMany()` (successes only) is kept
  for compatibility and now delegates to the settled form. New exported type
  `UploadManyResult`. Test: `tests/integration/upload.test.ts`.

### Fixed — TUS rejects an oversized streamed PATCH mid-stream

- `appendBody()` wrote the ENTIRE incoming PATCH stream to disk before the
  handler checked whether the resulting offset exceeded the declared
  `Upload-Length` — so a client could declare a small upload and stream an
  arbitrarily large body, exhausting disk/bandwidth before rejection. The
  remaining-length allowance is now enforced WHILE streaming: the append aborts
  the moment the running total crosses it (bounding staged growth to at most the
  allowance + one chunk) and the session is destroyed with a `400`. Regression:
  `tests/unit/tus-resumable.test.ts` (a 3-chunk generator is stopped early — the
  final chunk is never pulled).

### Security — `X-Content-Type-Options: nosniff` on served bytes

- The serving path (`AssetTransformService` — raw serve, range serve, transform
  output, and cache hits) now sets `X-Content-Type-Options: nosniff`, so a
  browser can't MIME-sniff served bytes into a more dangerous type than the
  declared `Content-Type` (an "image" that sniffs as HTML/JS → stored XSS). The
  declared type is authoritative. Test: `tests/integration/private-media.test.ts`.

### Security — URL imports now go through the canonical scan pipeline

- **`importFromUrl()` no longer bypasses the malware/moderation scan bridge.**
  It ran its own legacy upload path (`src/operations/upload.ts`) that never
  consulted `bridges.scan`, so externally-fetched bytes could skip scanning and
  quarantine entirely. URL import is now split into two phases: a download-only
  `downloadFromUrl()` (all the SSRF machinery — private-IP block, IP pinning,
  size cap — unchanged) feeding the canonical `repo.upload()`, so imports
  inherit the exact same validation, scan verdict handling (reject → throw,
  quarantine → `status: 'error'`), dedup, provider routing, and domain events
  as a direct upload. The **duplicate 444-line legacy upload pipeline is
  deleted** (it was reachable only from URL import). Regression:
  `tests/integration/url-import-scan.test.ts` (scan consulted on import;
  reject/clean/quarantine verdicts) + reworked
  `tests/unit/url-import-provider.test.ts` (verb-level provider/field threading).
- **SSRF hardening** in the same path: IPv6 link-local detection now covers the
  full `fe80::/10` range (first hextet `0xfe80..0xfebf`) instead of only the
  literal `fe80` prefix (which missed `fe81..febf`); and redirect responses are
  now destroyed before following `Location` (previously leaked the socket).

### Fixed — `purgeExpired()` could loop forever on a stuck delete

- `purgeExpiredVerb()` re-fetched page 1 each iteration on the assumption that a
  successful `hardDelete` shrinks the result set — but a doc whose delete
  ALWAYS fails stayed on page 1 forever, hanging the cron worker and hammering
  the storage provider. Failed ids are now excluded from the query (`_id:
  { $nin }`), so every iteration strictly shrinks the candidate set and the loop
  always terminates; failures are still reported in `result.failed`. Regression:
  `tests/integration/expiry-provider-metadata.test.ts` (a poison doc whose
  delete always throws — the purge terminates and reports it).

## [3.8.0] — 2026-07-23

### Changed — primitives `>=0.14.0`: adopt the shared `/event-infra` bus

- **`InProcessMediaBus` is now a thin subclass of `InProcessEventBus`** from
  `@classytic/primitives/event-infra` (new in primitives 0.14 — the single
  reference in-process runtime that replaced the ~26 drifted per-kernel
  `in-process-bus.ts` copies). The public class name, the `'in-process-media'`
  transport name, and the constructor (`{ logger }`) are unchanged — only the
  implementation is now shared, so nothing in media-kit's API surface moves.
  media-kit's historical default (no logger → swallow handler errors silently)
  is preserved by passing `logger: null` to the base bus. The shared bus also
  Set-dedups a handler subscribed under multiple overlapping patterns (fires
  once per event, matching arc's `MemoryEventTransport`); the old copy fired
  once per matching subscription.
- **Peer floor raised: `@classytic/primitives` `>=0.6.0` → `>=0.14.0`.**
  Required by `/event-infra` above; 0.14 additionally relaxes `/events`
  `EventTransport.subscribe` to OPTIONAL, so the `EventTransport` type media-kit
  re-exports now accepts publish-only transports (host wrappers around a bare
  `publish()` helper) without a cast. This reverses the "peer floors unchanged"
  note under 3.7.0 for primitives specifically.
- **Dev deps refreshed to the live npm line**: mongokit `^3.25.0`, repo-core
  `^0.14.0`, primitives `^0.14.0` (installed from npm per PACKAGE_RULES — no
  cp-dist / file / workspace links). mongokit 3.25's adapter imports
  `matchesRecordFilter` from `@classytic/repo-core/filter` (a 0.14 addition),
  which is why repo-core moves in lockstep. Suite validated green (770 tests)
  against this set; media-kit's own repo-core imports (`/errors`,
  `/pagination`, `/tenant`) are untouched by the 0.13→0.14 additive delta.

## [3.7.1] — 2026-07-16

### Fixed

- injectTenantField no longer force-indexes the tenant field: the compound
  prepend makes the tenant the leading key of every index, so the bare single
  was a redundant prefix paid on every insert (PACKAGE_RULES P11.1, fleet
  index audit). A dedicated tenant index is still created when a schema
  declares no compounds to prepend. Index-declaration change only.

## [3.7.0] — 2026-07-15

### Note — validated on latest kits; sharp 0.35 compatibility

- Suite validated green (770 tests) against mongokit 3.22.2 / repo-core
  0.13.0 / primitives 0.11.0 (dev-only — peer floors unchanged at this
  release: media-kit uses no post-3.14 mongokit API, and per fleet
  convention peers stay open `>=` ranges at the true minimum). NOTE: the
  primitives floor was subsequently raised to `>=0.14.0` in 3.8.0 when
  media-kit adopted the shared `/event-infra` bus — see that entry.
- The presigned lifecycle's `assertAndClaim` null-branches (skip
  redundant reprocess / delete orphaned variants on finalize race /
  best-effort revert) are LOAD-BEARING compensation logic — deliberately
  NOT migrated to `applyTransition` (which throws); this is canonical
  null-contract claim usage.
- **Fixed for sharp `0.35.x` (latest)**: the apparent transform failure
  (`vipspng: libpng read error`) was NOT a sharp regression — the test
  suite's hand-crafted 1×1 PNG fixture carried a malformed zlib stream
  that older libpng silently tolerated and 0.35's libpng correctly
  rejects. Fixture regenerated with sharp itself; full suite green on
  sharp 0.35.3. devDeps track `sharp@latest`; peer stays `>=0.34.5`.

### Added — TUS resumable uploads (`@classytic/media-kit/resumable`)

Framework-agnostic server for the tus.io resumable upload protocol v1.0.0
(the protocol Supabase Storage speaks) — standard clients (Uppy,
tus-js-client, tus-py-client) work unchanged, and a flaky mobile upload
resumes from the last confirmed byte. Chunks stage to a host-provided
`stagingDir`; the assembled file runs through the NORMAL `upload()` pipeline
(validation, scan bridge, dedup, processing, events), so a TUS upload produces
exactly the same media doc as a direct upload. Pluggable `TusSessionStore`
(in-memory default), `sweepExpired()` for cron cleanup, 24 h session TTL,
`423` concurrent-PATCH lock, `409` offset recovery from staged-file ground
truth. New subpath export + guide: `docs/guides/tus-resumable-uploads.mdx`.
Pinned by `tests/unit/tus-resumable.test.ts`.

### Added — imgproxy URL builder (`createImgproxyUrlBuilder`, `/transforms`)

Offload on-the-fly transforms to an imgproxy container instead of running
Sharp in the app process (the Supabase architecture: imgproxy does pixels, the
CDN caches them). Zero-dep signed URL generation (HMAC-SHA256 over
salt+path, hex key/salt — same env values as imgproxy), base64url sources,
`insecure` mode for keyless instances, and `asCdnBridge(defaults)` so every
`getAssetUrl()` routes through it (signed-URL requests pass through untouched
— private assets must reach media-kit's serve gate). Complements client-side
upload compression (`@classytic/media-transform`): that optimizes bytes ON
UPLOAD, this serves display sizes ON READ. Pinned by
`tests/unit/imgproxy.test.ts`.

### Added — `CdnBridge.purge?(keys, ctx)` — edge eviction on destructive ops

Optional bridge method called best-effort after `hardDelete()` and after
`replace()` (with the REPLACED keys) — the two moments a CDN keeps serving
bytes the origin no longer has. Absent method = prior behavior (stale copies
age out via cache TTL). A purge failure never fails the triggering operation.

### Fixed — transformed responses were missing `Content-Type` in `headers`

`AssetTransformService`'s transform path (fresh AND cache-hit) returned the
mime type only as the top-level `contentType` field — but hosts iterate
`result.headers` verbatim (the class's own documented integration does
exactly that), so every transformed image shipped typeless. Both returns now
carry `'Content-Type'` in `headers`, matching the raw-serve and range paths.
Found by live smoke against the built dist; pinned in
`tests/integration/multi-provider-integrity.test.ts`.

### Docs — `VideoAdapter.extractMetadata` duration unit

The `duration` field is in SECONDS (ffprobe's `format.duration`); media-kit
converts to milliseconds before storing. The type now says so — an adapter
returning milliseconds silently inflated `media.duration` 1000×.

### Changed — `media.repository.ts` split into `repositories/verbs/` modules

The 2k-line repository class is now a thin facade over per-group verb modules
(upload / delete / import / annotate / folder / url / lookup) — no public API
change, every signature and behavior identical.

### Docs — self-hosting survival guide

`docs/guides/vps-self-hosting.mdx`: the local-provider redeploy data-loss trap
(cwd-relative `basePath` inside the deploy path), absolute-path + Docker-volume
fixes, MinIO docker-compose (S3-compatible on your own VPS), rclone backup,
Cloudflare CDN wiring, and no-URL-breakage migration via provider registry.
Plus `docs/guides/r2-setup.mdx` (Cloudflare R2: zero-egress S3-compatible +
custom-domain CDN, CORS for presigned uploads, multipart lifecycle rule).

### Added — ctx-aware `abortMultipartUpload` (tenant-guarded abort for wire-facing routes)

`MediaRepository.abortMultipartUpload(key, uploadId, ctx?)` (and the
operations-level function) now accept an optional context. When a `ctx` is
provided — the wire-facing posture, e.g. `@classytic/arc-media`'s abort
route — the key runs the SAME guard as confirm: generated-key shape check
(400 on hand-crafted keys) + both-ways tenant binding (403
`media.confirm.tenant_mismatch`), so an authenticated caller can only abort
multipart sessions minted for their own scope — knowing another tenant's
leaked `key`+`uploadId` is not enough to kill their in-flight upload.
Ctx-less calls keep the pre-3.7 trusted server-side behavior (no guard) —
fully backward compatible. Regression suite:
`tests/integration/presigned-security.test.ts`
(`abortMultipartUpload — tenant binding`).

This unblocks the react-media ↔ arc-media abort chain
(react-media `designs/arc-media-convergence.md` §4): arc-media can now expose
`POST /media/abort-multipart` safely.

## [3.6.0] — 2026-07-09

### Added — deployment `keyPrefix` for shared-bucket multi-tenancy

Hosts running multiple companies in a single S3/GCS/R2 bucket can now
namespace ALL storage keys under a deployment-scoped prefix without changing
folder metadata:

- **`FolderConfig.keyPrefix?: string`** (`types.ts`) — deployment prefix
  prepended to every generated key (originals, variants, thumbnails). Example:
  `keyPrefix: 'acme'` → `acme/products/<ts>-<hex>-photo.jpg`. The `folder`
  metadata stays `products` — the bucket browser and content-type maps are
  unaffected.
- **`normalizeKeyPrefix(keyPrefix?)`** (`operations/helpers.ts`) — trims,
  strips leading/trailing slashes, collapses repeats; exported for testing.
- **`generateKey`** / **`generateScopedKey`** accept an optional `keyPrefix`
  parameter (fully back-compatible; omitting → empty prefix → classic key
  shape).
- All key-generation call sites updated: `upload()`, `replace()`,
  `processImage()` (originals, size variants, thumbnails), presigned
  (`getSignedUploadUrl`, batch PUT, multipart / resumable), and
  `MediaRepository._performUpload` / `importFromUrl`.

**Forward-only, non-breaking.** Keys are minted once at upload and stored on
the doc verbatim; reads and deletes use the stored key. Setting or changing
`keyPrefix` NEVER rekeys existing objects — only new uploads pick up the prefix.

### Tests

- **`tests/unit/key-prefix.test.ts`** — `normalizeKeyPrefix` edge cases +
  `generateKey`/`generateScopedKey` prefix injection and back-compat.

## [3.5.0] — 2026-07-09

The client-processed-upload release: media-kit becomes the fast server-side
half of a WhatsApp-style pipeline. Clients compress with
`@classytic/media-transform`, upload via presigned PUT, and confirm with
client-computed display hints — the server never touches sharp on that path.
Plus the `existsByHash()` dedup handshake, EXTERNAL reference-only records,
a `CloudflareImagesProvider`, and a multi-provider data-integrity fix pass.

### Fixed — multi-provider data integrity

Three silent-corruption bugs when the engine runs with `providers` +
`defaultProvider` and documents live on a non-default provider. Regression
suite: `tests/integration/multi-provider-integrity.test.ts` +
`tests/unit/key-rewrite-provider.test.ts` + `tests/unit/url-import-provider.test.ts`.

- **Ops layer hardwired the default driver (HIGH).** The repository's
  operation-deps bridge pinned `driver: registry.defaultDriver`, so
  `processImage()` wrote the `__original` and size variants to the DEFAULT
  provider while `upload({ provider })` / `replace()` wrote the main file to
  the input provider's backend — variants scattered across buckets, and the
  later variant deletes targeted the wrong one. `upload()`/`replace()` now
  bind the ops deps to the resolved driver (`_opDepsWith(driver)` /
  `withDriver()`), so main file + every variant land in — and are cleaned up
  from — the same provider. `move()`/`renameFolder()` (`executeKeyRewrite`)
  copied/deleted every file through the default driver even though files in
  one folder can span providers; the rewrite engine now resolves the driver
  PER FILE (`file.provider`, default when absent) for copies, old-key
  deletes, and both rollback phases. An unregistered provider name fails
  only that file; external records keep their DB-only branch.
  `importFromUrl()`'s documented-but-dropped `provider` option is now wired
  through to the upload (and the operations upload path stamps
  `media.provider` + routes variants like the repository path).
- **Transform serving ignored the doc's provider (HIGH).**
  `AssetTransformService` read bytes via the engine default driver, so a
  non-default-provider asset 404'd or served from the wrong backend.
  `MediaTransformSource` (and the service config) gained an optional
  `resolveDriver?: (media) => StorageDriver`; `MediaEngine` now exposes it
  (`registry.resolve(media.provider ?? defaultName)`), so
  `createAssetTransform({ media: engine })` routes raw serves, variant
  serves, range reads, and transform source reads per doc with zero host
  wiring. Hosts constructing the service manually without a resolver keep
  the old single-`driver` behavior. The transform CACHE deliberately stays
  on the driver it was constructed with (typically the engine default):
  it is engine-owned derived data, get/set always use the same driver, and
  cache keys embed the file id — documented in the guide.
- **`replace()` leaked the new object when the DB update failed (MEDIUM).**
  `replace()` wrote the new object first and updated the DB second, with no
  rollback — a failed update stranded the new main file (and its variants)
  in storage forever. It now mirrors `executeKeyRewrite`'s storage-DB
  consistency contract: on main-write or DB-update failure, every
  newly-written key is best-effort deleted through the CORRECT driver, the
  old object stays live (the doc still references it), and the error
  rethrows. The external-media guard still rejects before any write.
- Presigned flows (`getSignedUploadUrl`, batch PUT, multipart/resumable)
  intentionally remain default-provider — the presign URL and the
  confirm-time existence/stat checks must hit the same driver, so there is
  no per-call `provider` option (documented in `src/operations/presigned.ts`
  and the storage-providers guide). `confirmUpload()` /
  `completeMultipartUpload()` now stamp `provider: <defaultProvider>` on the
  created doc so per-doc routing survives a later `defaultProvider` change.

### Fixed — `processImage` orphaned partial writes on mid-pipeline failure (MEDIUM)

Sibling of the multi-provider data-integrity section above — same storage-DB
consistency contract, applied INSIDE the processing pipeline. `processImage()`
writes storage objects incrementally (the `__original` variant BEFORE
`processor.process()` runs, size variants inside the generation loop, video
thumbnails), but callers only learned the written keys from its RETURN value,
and its documented failure contract swallows ("On processing failure, returns
the original buffer unchanged"). A mid-pipeline failure therefore leaked in
two shapes: the swallow-fallback left `__original` + earlier variants behind
as an inconsistent partial variant set (or, in the presigned reprocess flows,
stranded them outright when the finalising `processing → ready` CAS threw or
lost its race — nothing referenced those keys, a permanent leak), and any
rethrow path would strand keys invisible to caller-side rollback
(`_performUpload`'s catch and `replace()`'s rollback list were fed only from
the return value). Regression suite:
`tests/unit/process-image-cleanup.test.ts` +
`tests/integration/process-image-orphans.test.ts`.

- **Cleanup is owned at the source.** `processImage` tracks every
  successfully-written key and, on ANY internal failure — rethrow or
  swallow-fallback — best-effort deletes them through `deps.driver` (the
  per-provider-bound driver from the fix above, so cleanup hits the SAME
  backend the writes did), drops them from the returned variants list, and
  resets the fallback result to the true original (buffer, mime type,
  filename; dimensions re-derived from the original). The fallback now
  honors its contract exactly: original unchanged, zero variants, zero
  orphaned keys. Cleanup failures log warnings and never mask the original
  error.
- **`ProcessImageParams.onWrite?: (key: string) => void`** — fires at write
  time for every written key, in write order. `replace()` and the upload
  pipelines (`MediaRepository._performUpload` AND the operations/upload path
  behind `importFromUrl`) feed their rollback lists from the collector, so a
  failure AFTER processImage returns but before the DB write lands rolls
  back every newly-written key (re-deleting a key processImage already
  cleaned internally is a best-effort no-op). Internal-ownership cleanup
  stays the primary mechanism; the collector covers the caller's
  post-return window.
- **Upload rollback also covers the regenerated main key.** When a format
  conversion changes the extension, the main object is written under a NEW
  key while the pending doc still references the create-time key — on a
  failed `processing → ready` CAS that object was a permanent orphan. The
  catch now deletes the written main object whenever the error-state doc
  never came to reference it (when the keys match, the doc points at a live
  object and purge/hard-delete flows own it).
- **Presigned reprocess flows no longer strand variants.**
  `confirmUpload()` / `completeMultipartUpload()` with `process: true` stay
  non-blocking on processing failure, but variant keys written by a
  reprocess whose finalising CAS threw or lost its claim race are now
  deleted instead of leaking.

### Added — client-computed display hints on `confirmUpload` / `completeMultipartUpload` / `upload`

Composition gap for client-processed uploads (`@classytic/media-transform`
compresses in the browser, PUTs via presigned URL, confirms with `process`
absent): the server never runs sharp in that flow, so the record had NO
width/height/thumbhash/dominantColor — hosts either paid for `process: true`
(re-download + sharp, defeating the point) or lost the placeholder metadata.

- `ConfirmUploadInput`, `CompleteMultipartInput` and `UploadInput` gain
  optional `width` / `height` (int, 1–65535), `thumbhash` (base64, ≤128
  chars) and `dominantColor` (`#rrggbb`) — validated by
  `confirmUploadSchema` / `completeMultipartSchema` / `uploadInputSchema`.
- Persisted on the created doc; `aspectRatio` is derived server-side
  (`width / height`, the same unrounded convention `processImage` uses) when
  both dimensions are present. New shared helper `deriveAspectRatio()` in
  `operations/helpers`.
- Trust model: DISPLAY HINTS only — accepted because the server skips
  processing in that flow; worst case a lying client wrongs its own tenant's
  placeholder rendering. Server-computed values ALWAYS win: `process: true`
  (confirm/multipart) and the `upload()` pipeline overwrite the hints
  whenever processing actually ran (`processed.X ?? input.X` precedence on
  the buffer path — hints land only when processing is
  skipped/disabled/processor absent).

### Added — `existsByHash()` pre-upload dedup handshake

WhatsApp's "forward is instant": the client hashes FIRST (SHA-256 via
`crypto.subtle.digest`), asks the server, and on a hit skips the upload
entirely. Media-kit previously deduped only AFTER receiving the bytes.

- `MediaRepository.existsByHash(hash, ctx?) → { exists, media? }` — returns
  the doc on a hit so the host can reference it directly (same
  `returnExisting` semantics as upload-time dedup, moved before the bytes
  travel).
- Tenant-scoped through the same plugin-routed read as `getByHash()` — NEVER
  cross-tenant: a global answer would be an existence oracle leaking
  "someone, somewhere uploaded this file". The same content under another
  tenant reports `exists: false` by design. Hosts must require auth on the
  proxying endpoint.
- For the handshake to ever hit, stored hashes must be real content hashes —
  confirm presigned uploads with `hashStrategy: 'sha256'` or dedup through
  server `upload()` (the default presign confirm stores a key-derived
  placeholder hash).

### Added — `registerExternal()`: EXTERNAL / reference-only media records

Register media that lives on a third party (a Cloudflare Images delivery
URL, an existing CDN asset, a partner's hosted image) as a first-class media
record — tenancy, visibility, folders, tags, listing, events — WITHOUT
media-kit owning the bytes.

- **`MediaRepository.registerExternal(input, ctx?)`** — input:
  `{ url (required); filename?; mimeType?; size?; folder?; visibility?;
  tags?; alt?; title?; metadata?; sourceProvider?; width?/height?/thumbhash?/
  dominantColor? }` (the same client display-hint bundle as `confirmUpload`).
  Creates a `status: 'ready'` record through the normal tenant-stamped create
  path; visibility follows the standard precedence (explicit > `byFolder` >
  `default`); `aspectRatio` derived from the hints; `sourceProvider`
  (freeform label, default `'external'`) stored on
  `providerMetadata.sourceProvider`. Emits the new
  `media:asset.externalRegistered` event (`AssetExternalRegisteredPayload`).
- **Record shape:** `provider: 'external'` is the canonical discriminator
  (exported: `EXTERNAL_PROVIDER`, `isExternalMedia()`); the stored `key` is
  the sentinel `__external__/<sha256-hex-16-of-url>` in the package's
  reserved `__` namespace (exported: `EXTERNAL_KEY_PREFIX`,
  `buildExternalKey()`) — a namespace marker, never a storage location, and
  shaped so `assertGeneratedKeyShape` can never accept it (presign
  `confirmUpload` cannot claim external keys). `hash` = full SHA-256 of the
  URL string, so `existsByHash(sha256(url))` answers "is this URL already
  registered?" per tenant. Registering the same URL twice creates two records
  by design (both DB-only deletes — harmless).
- **Validation, no fetching:** the URL must be absolute http(s) — `javascript:`
  / `data:` / relative → 400 `media.external.invalid_url`. The URL is NEVER
  fetched at register time (reference registry, not an importer —
  `importFromUrl()` keeps the SSRF machinery for re-hosting). Optional engine
  config `external: { allowedOrigins?: string[] }` rejects other origins with
  403 `media.external.origin_not_allowed` (entries origin-normalized;
  malformed entries fail closed). Zod: `registerExternalSchema` (validators +
  `/schemas` subpath), `externalConfigSchema` wired into `mediaConfigSchema`.
- **Every storage-op call site is external-aware:**
  - `hardDelete()` (and therefore `purgeDeleted` / `purgeExpired` /
    `purgeStalePending` / `deleteFolder` sweeps) is **DB-only** for external
    records — no driver resolution, no `driver.delete`.
  - `AssetTransformService.handle()`: raw serve of an external record →
    **302 redirect** to the stored URL (the private-media auth gate still
    runs FIRST, so private external records require a valid signature or
    `authorize()` approval before the URL is disclosed); transform/variant
    requests → 400 `media.serve.external_no_bytes` with the URL in the error
    body — hosts should use `media.url` directly for external records.
  - `getContextPayload()` → 400 `media.context.external` (fetch `media.url`
    yourself — media-kit deliberately won't fetch arbitrary stored URLs
    server-side, that would be an SSRF surface; routing through url-import's
    pinned fetch is a possible future opt-in).
  - `replace()` / `applyTransforms()` → 400 `media.external.no_bytes`.
  - `move()` / `renameFolder()` (key-rewrite path) treat external records as
    **DB-only folder updates** — the sentinel key is never rewritten into
    storage copy/delete ops (`RewritableFile` gained an optional `provider`
    field; `executeKeyRewrite` short-circuits).
  - `getAssetUrl()` / `getSignedAssetUrl()` work unchanged (they never read
    bytes; a signed serve URL for a private external record resolves to the
    gated 302).
- Docs: "Registering externally-hosted media" in
  `docs/guides/upload-profiles.mdx`; README verb table; skill section.
- Tests: `tests/unit/external-media.test.ts` (URL/origin validation, sentinel
  shape, confirm-guard rejection, zod bounds) +
  `tests/integration/external-media.test.ts` (record shape, tenancy,
  visibility precedence, storage-op safety with driver spies, serve matrix).

### Added — `CloudflareImagesProvider` (`/providers/cloudflare-images`) + Cloudflare R2 recipe

New zero-dependency storage driver for **Cloudflare Images** (native `fetch`
+ `node:crypto`, no SDK), following the imgbb/Cloudinary API-hosted provider
pattern (`LazySecret` apiToken, delivery-URL proxy reads, feature-detected
optional ops). New subpath export `./providers/cloudflare-images`.

- **Config:** `{ accountId, apiToken, accountHash, defaultVariant? = 'public',
  signing?: { key } }`. `apiToken` accepts the lazy resolver form.
- **Public mode (default):** `write()` uploads with a Cloudflare **custom ID
  equal to the generated key** — CF custom IDs support path-like values
  (≤1024 chars, subpaths, no leading/trailing slash, not a UUID), which
  media-kit keys always satisfy, so keys are preserved verbatim (no composite
  encoding). `getSignedUploadUrl()` creates a one-time direct-creator-upload
  URL carrying the same custom ID, so the presign → `confirmUpload()` flow
  keeps the generated key and its tenant binding. ⚠ Client contract differs
  from S3/GCS: the one-time `uploadURL` takes a `multipart/form-data` POST
  with a `file` field, NOT a raw PUT. `expiresIn` clamps to CF's window
  (2 min – 6 h).
- **Private mode (`signing.key` from dashboard → Images → Keys):** uploads
  set `requireSignedURLs: true`; CF forbids custom IDs on signed images, so
  stored keys are CF UUIDs. `getSignedUrl()` /
  `getSignedVariantUrl()` mint CF's documented HMAC-SHA256 `?exp=…&sig=…`
  delivery tokens (hex over `pathname?params`). `getSignedUploadUrl()`
  **throws a clear unsupported error** in this mode — the UUID key cannot
  pass `confirmUpload()`'s generated-key-shape check; use server `upload()`.
- **Honest platform caveats (documented, not papered over):** images only
  (≤10 MB, ≤100 MP); `stat()` size/contentType describe the served
  `defaultVariant` (details API has no byte size — a delivery HEAD fills it
  in); `read()` streams the variant rendition and emulates byte-range locally
  when the CDN ignores `Range` (undocumented on `imagedelivery.net`);
  `list`/`copy`/`move`/multipart stay `undefined`.
- **Extensions:** `getVariantUrl(key, variant)` (named or flexible-variant
  strings like `w=400,sharpen=3`) and `getSignedVariantUrl()`.
- **Cloudflare R2 needs no new provider** — documented recipe (README table +
  `docs/api/providers.mdx`): `S3Provider` with
  `endpoint: https://<ACCOUNT_ID>.r2.cloudflarestorage.com` (jurisdiction
  buckets via `<ACCOUNT_ID>.<jurisdiction>.r2.cloudflarestorage.com`),
  `region: 'auto'`, `forcePathStyle: true`, no `acl` (R2 has none). Presigned
  PUT/GET confirmed (1 s – 7 days, S3 domain only, not custom domains);
  S3 multipart confirmed; public delivery via custom domain or rate-limited
  `r2.dev` dev URL + `publicUrl`.
- Unit tests: `tests/unit/cloudflare-images-provider.test.ts` — mocked global
  fetch, exact-token assertion for the signed-URL scheme, error-envelope
  mapping, expiry clamping, unsupported-op errors.

### Docs

- New guide: `docs/guides/upload-profiles.mdx` — three named config bundles
  (**chat**: client-processed via `@classytic/media-transform` + presigned
  PUT + confirm with client hints + `existsByHash` handshake, originals
  discarded; **cms**: server sharp pipeline, `__original` kept, on-read
  transforms; **document**: the general byte-exact data-bucket posture,
  validation only) and the explicit **video policy** (media-kit stores +
  byte-range serves video, never transcodes; `videoAdapter` is
  thumbnails/metadata only — renditions belong to native clients or an
  external service). Positions media-kit as a provider-agnostic blob/data
  bucket with image processing as optional enrichment. Linked from README,
  `docs/README.mdx`, and the skill.
- New guide: `docs/guides/react-media-integration.mdx` — host-route recipe for
  `@classytic/react-media` clients: the 4 multipart endpoint handlers
  (initiate / sign-more-parts / complete / status) with arc-style Fastify
  implementations and the exact field mapping (`uploadUrl` → `url`,
  `expiresIn` seconds → `expiresAt` ISO), the single-PUT small-file
  alternative, the live-HLS recipe (`createHlsSegmentProvider` ↔
  `generateBatchPutUrls` for segments + driver-level signing for the
  stable-key `init.mp4`/`manifest.json` + one `registerExternal` for the
  finished asset), the three integration rules (tenant continuity
  initiate↔complete, forwarding media-transform display hints through
  `/complete`, presign-orphan / segment bucket lifecycle rule), and the
  layered abandoned-session defense (`pagehide` `sendBeacon` → beacon-friendly
  abort route → `purgeStalePending()` + lifecycle rules as the guarantee;
  segment PUTs as the live-HLS heartbeat). Linked from README,
  `docs/README.mdx`, and the skill.

## [3.4.0] — 2026-07-06

The next release after 3.3.1. Two bodies of work land together: **private
media serving** (visibility + HMAC-signed proxy URLs + LLM-context helpers)
and a **security/hardening audit pass**. Most of it is additive
(`visibility` defaults to `'public'`, which serves exactly as before), but a
few changes are breaking — read the section immediately below first.

### ⚠️ BREAKING CHANGES (low-impact, internal package)

1. **Default exports removed.** All `export default` statements are gone
   (`createMedia` and its root `default` re-export, every provider,
   `ImageProcessor`, `computeFileHash`, `generateAltText`). Named exports are
   unchanged — switch `import createMedia from '@classytic/media-kit'` to
   `import { createMedia } from '@classytic/media-kit'`. (No default-import
   usages existed in the repo's own tests/docs.)
2. **Presign key format changed** (tenant binding). Keys minted under a tenant
   context now embed a `__t-<orgId>` segment, and `confirmUpload()` /
   `completeMultipartUpload()` enforce a tenant-match matrix. A presigned key
   minted *before* this release confirms only via a tenantless caller — affects
   only uploads in-flight across the upgrade window. See the tenant-key section.
3. **`confirmUpload()` rejects client-supplied `key`/`url` it used to accept.**
   This is the cross-tenant security fix below — it only "breaks" callers that
   were relying on registering arbitrary keys (i.e. exploiting the hole).

Behavior changes that are NOT breaking but worth noting on upgrade: the
soft-delete Mongo TTL index now defaults **off** (existing collections keep
their old `deletedAt` TTL index until dropped — see the migration note in the
cleanup section), and cache invalidation now actually fires (it was silently a
no-op before this release).

### Added — `visibility` on the media document

- `visibility: 'public' | 'private'` (default `'public'`, indexed) and
  `tokenVersion: number` (default `0`, the signed-URL revocation counter) on
  the schema and `IMedia`. Docs created before 3.4.0 lack both fields; reads
  treat absent as public / version 0.
- Engine config `visibility: { default?, byFolder? }` — per-upload `visibility`
  overrides `byFolder` rules (longest segment-aware folder-prefix match, so a
  rule for `invoices` covers `invoices/2026`), which override `default`.
  Stamped by `upload()`, `replace()` (preserves existing unless overridden) and
  `confirmUpload()`. `uploadInputSchema` / `confirmUploadSchema` accept the
  enum.
- `StorageWriteOptions` — optional 4th parameter to `StorageDriver.write()`
  (backward-compatible; drivers may ignore it). Private uploads pass
  `{ acl: 'private' }`; `S3Provider` applies it per-object (overriding the
  provider-level `acl`). GCS has no per-object ACL under uniform bucket-level
  access — privacy there is bucket IAM (documented, not hacked around).

### Security — tenant-bound presign keys (key-format change)

Client-completed upload flows (`getSignedUploadUrl`, `generateBatchPutUrls`,
`initiateMultipartUpload` incl. the resumable fallback) now accept a context
and, when it carries a tenant, mint keys as
`<folder>/__t-<orgId>/<timestamp>-<random>-<name>.<ext>` (the `__` prefix is
the package's reserved namespace, like `__transforms/`; a host folder named
`t-shirts` can never collide). Confirm-time (`confirmUpload`,
`completeMultipartUpload`) enforces an exact-match binding matrix BEFORE any
DB/storage call — 403 `media.confirm.tenant_mismatch` when: the segment
doesn't match the caller's org, a tenant-scoped caller submits a segmentless
key, or a tenantless caller submits an org-bound key. Tenantless presign →
tenantless confirm is unchanged (segmentless keys, single-tenant hosts
unaffected). This closes the residual 3.4.0 hole where a leaked UNCONFIRMED
key could be claimed by whoever held it — knowing a key is no longer enough.
`completeMultipartUpload` additionally gained the same shape +
key-in-use guards as `confirmUpload` and now stamps `visibility` /
`tokenVersion` (it previously skipped both). The tenant segment is stripped
before the doc's `folder` field is derived, so `visibility.byFolder` rules
and folder listings are unaffected. **Presign key format change** — approved
while the package is internal; keys minted before this release confirm only
via tenantless callers.

### Added — `/signing` subpath: zero-dep HMAC URL signing

- `createUrlSigner({ keys | secret, currentKid?, defaultTtl? })` — pure
  `node:crypto`, no imports from the rest of the package (usable standalone in
  edge workers). `sign()` returns `{ query, expiresAt }` with
  `e=<exp>&kid=<kid>&v=<tokenVersion>[&c.<claim>=...]&sig=<base64url HMAC-SHA256>`;
  the signature covers EVERY externally supplied parameter (id, variant,
  expiry, kid, tokenVersion, sorted claims — components URI-encoded in the
  canonical string so delimiters can't collide). `verify()` returns
  `{ ok: true } | { ok: false, reason: 'expired' | 'bad_signature' |
  'unknown_kid' | 'version_mismatch' | 'malformed' }`, uses
  `crypto.timingSafeEqual` (length mismatch → `bad_signature`, never a throw),
  and resolves keys by `kid` — keep N-1 old keys in the ring for rotation.
- Why package HMAC: storage-native presigning caps at 7 days (S3 SigV4 / GCS
  V4) and only exists on S3/GCS. The HMAC proxy works on every driver (Local,
  Cloudinary, ImageKit, imgbb included) and supports arbitrary TTLs — required
  for URLs handed to LLM providers, which re-fetch them anonymously on every
  chat-history replay.

### Added — auth gate in `AssetTransformService`

- `TransformRequest` gains `variant?`, `query?` (decoded request query — carries
  the signature fields) and `principal?` (opaque host session object). The
  service can now serve a specific variant's bytes (`/media/content/:id/:variant`);
  signatures are bound to the variant.
- Service config (and `MediaTransformSource`) gains `signing?` + `authorize?` —
  both default to the engine's, so `createAssetTransform({ media: engine })` is
  fully wired. The gate runs BEFORE any storage read:
  public → unchanged; valid signature (checked against the doc's current
  `tokenVersion`) → serve; else `authorize(request, media)` → serve on `true`;
  else `403` with JSON body `{ error: { code } }` — `media.serve.link_expired`
  for authentic-but-expired signatures, `media.serve.forbidden` otherwise.
  Denials are RETURNED as `TransformResponse` (status 403), not thrown, so
  hosts that pipe `handle()` results verbatim get correct semantics for free.
- Fail-closed: a THROWING `authorize` denies with 403 (never 500) — an erroring
  authorizer must not leak bytes nor become a probing oracle.
- Private cache policy: signed hits get
  `Cache-Control: private, max-age=min(remaining signature TTL, 3600)` (the URL
  is the credential — holder-side caching within its own validity leaks
  nothing; the 1h cap bounds revocation staleness). Session (`authorize`) hits
  get `private, no-store` (ambient-credential responses must not be cached).
  Private responses never carry `public` / `immutable`.

### Added — repository verbs

- `getSignedAssetUrl(idOrDoc, { variant?, expiresIn?, claims? }, ctx?)` — mints
  `${signing.servePath}/${id}[/variant]?<signed query>`. Requires engine
  `signing` config (`{ keys | secret, servePath, ... }`); throws typed
  `HttpError` `media.signing.not_configured` otherwise. When a `CdnBridge` is
  configured the minted URL routes through
  `bridges.cdn.transform(key, url, { signed: true, ... })` — bridge wins
  (CloudFront offload).
- `revokeAccess(idOrDoc, ctx?)` — `$inc tokenVersion` through the normal
  plugin-routed update (tenant scoping + cache invalidation fire), instantly
  invalidating all outstanding signed URLs.
- `getContextPayload(idOrDoc, { as?, maxDimension?, maxBytes? }, ctx?)` — the
  LLM-context path: streams with a hard cap (default 25MB → typed 413
  `media.context.too_large`), downscales images whose long edge exceeds
  `maxDimension` (default 1568px — Anthropic's token sweet spot; hard limits
  10MB / 8000px) when sharp is available, returns
  `{ data: base64 | dataUrl | Buffer, contentType, bytes }`. Byte-stable output
  is prompt-cache-friendly; Bedrock/Vertex are base64-only. Works regardless of
  visibility.
- Engine: `createMedia({ signing, visibility, authorize })` constructs ONE
  `UrlSigner` shared by repo + transform service and exposes
  `engine.signing` / `engine.authorize`.

### Added — `purgeStalePending()` (crashed-upload sweep)

- `purgeStalePending(olderThan?, ctx?)` on `MediaRepository` — hard-deletes
  (storage + DB) `status: 'pending'` rows older than the cutoff (default 24h,
  exported as `STALE_PENDING_MAX_AGE_MS`). `upload()` creates the row as
  `'pending'` before the storage write and flips it to `'ready'` at the end;
  a crash in between stranded the row forever — there was no sweep. Cron-safe,
  idempotent, tenant-scoped like `purgeDeleted()`; a missing storage object
  (crash before the write) is tolerated and the DB row is still removed.
  Emits `media:asset.purged` with the new optional payload field
  `reason: 'stale_pending'` (`AssetPurgedPayload.reason` — absent on
  `purgeDeleted()` events, so existing subscribers are unaffected).
- Documented the presign-orphan gap alongside it: abandoned PRESIGNED uploads
  leave unconfirmed bucket objects with NO DB row (`confirmUpload()` creates
  the row), invisible to any DB-driven sweep. The remedy is a
  storage-lifecycle rule on the upload prefix (S3
  `AbortIncompleteMultipartUpload` + expiration rule scoped to the presign
  folder; GCS lifecycle age rule) — media-kit deliberately does not implement
  bucket GC.

### Changed — soft-delete Mongo TTL index is now opt-in (`softDelete.ttlIndex`)

- New `SoftDeleteConfig.ttlIndex?: boolean` (default **false**). The schema
  now creates the `deletedAt` TTL index ONLY when `ttlIndex: true` (the
  `ttlDays > 0` requirement stays), and `ttlDays` is only forwarded to
  mongokit's `softDeletePlugin` (which creates the same index at the
  COLLECTION level) under the same gate. `ttlDays` keeps its existing role as
  `purgeDeleted()`'s default cutoff.
- Migration: hosts that relied on the implicit TTL index must either set
  `softDelete: { ..., ttlIndex: true }` (and accept/lifecycle-cover the
  orphaned blobs) or — recommended — schedule a `purgeDeleted()` cron. Note
  Mongoose does not drop existing indexes: databases that already have the
  TTL index keep it until `syncIndexes()`/manual drop.

### Fixed — soft-delete TTL index orphaned storage blobs

- The previously unconditional TTL index (created whenever
  `softDelete.enabled && ttlDays > 0`, via BOTH the schema declaration and
  mongokit `softDeletePlugin`'s collection-level `createIndex`) let Mongo's
  TTL sweeper delete the
  DOCUMENT with no hooks — the storage object (S3/GCS/local file) and its
  variants were orphaned forever, and the sweeper raced the proper
  `purgeDeleted()` path (same `ttlDays` window, but storage + DB together).
  Defaulting the index OFF makes `purgeDeleted()` the single cleanup path.
- Latent since multi-tenancy: `injectTenantField()` prepended the tenant key
  to the schema-declared TTL index, producing a compound TTL index MongoDB
  rejects ("TTL indexes are single-field indexes") — the schema-level index
  silently failed to build under tenant scoping (background index errors are
  swallowed) and only the plugin's collection-level index ever existed.
  `injectTenantField()` now skips TTL indexes, so `ttlIndex: true` builds a
  valid single-field `deletedAt` TTL index under tenant scoping too.
- Also latent: the unnamed TTL index auto-named itself `deletedAt_1`,
  colliding with the path-level `deletedAt: { index: true }` index of the
  same name (IndexOptionsConflict, again swallowed in background builds).
  The TTL index is now explicitly named `media_deletedAt_ttl` so both
  coexist — i.e. `ttlIndex: true` is the first configuration under which the
  schema-level TTL index actually builds.

### Docs

- New "Cleanup & data hygiene" section (README + `docs/api/media-kit.mdx`)
  listing the three sweeps — `purgeDeleted()`, `purgeExpired()`,
  `purgeStalePending()` — with cron recommendations, the presign-orphan
  lifecycle-rule guidance, and the `ttlIndex` default change.
- New guide: `docs/guides/private-media.mdx` — private bucket + proxy pattern,
  dual auth (session for own-UI list views, signed URLs for
  embeds/LLMs/share links), key rotation, revocation, the three chat-history
  strategies + prompt-caching caveat, arc integration recipe, and the
  `@classytic/access` composition recipe (bridge via `authorize`, never an
  import — which is also why the field is `visibility` and the subpath is
  `/signing`, avoiding concept collision with that package).

## Audit hardening

### Security — `confirmUpload` no longer trusts the client-supplied `key` / `url` (HIGH)

Pre-3.4.0, `confirmUpload()` accepted any `key` string and stored any `url`
verbatim. A caller could register (and later `hardDelete()`, destroying the
storage object) arbitrary keys — including another tenant's files. Now:

- **Key shape validation** — the submitted key must have exactly the shape
  `getSignedUploadUrl()`'s server-side `generateKey()` produces
  (`<folder>/<ms-timestamp>-<12 hex>-<sanitized name>.<ext>` under a
  normalized folder). Traversal segments, backslashes, URLs, and hand-crafted
  basenames are rejected with a 400 `HttpError`
  (`code: 'media.confirm.invalid_key'`). Exposed as
  `assertGeneratedKeyShape()` from `operations/helpers`.
- **Ownership guard** — a key already registered to ANY media record (any
  tenant, including soft-deleted rows) cannot be confirmed again: 403
  `HttpError` (`code: 'media.confirm.key_in_use'`), via the new internal
  `MediaRepository.isKeyRegistered()` (deliberately unscoped probe).
  Confirming an *unconfirmed* foreign key would additionally require guessing
  the 48-bit random + exact ms timestamp embedded in every generated key.
- **URL derived server-side** — the stored `url` is now ALWAYS
  `driver.getPublicUrl(key)`. A client-supplied `url` is only validated
  (absolute http(s), origin must match the storage origin; `javascript:` /
  `data:` / malformed input → 400 `HttpError`
  (`code: 'media.confirm.invalid_url'`)) and then discarded.
  `confirmUploadSchema.url` tightened to `z.url()`.

### Removed — default exports (potentially breaking)

All `export default` statements were removed: `S3Provider`, `GCSProvider`,
`LocalProvider`, `CloudinaryProvider`, `ImageKitProvider`, `ImgbbProvider`,
`StorageRouter`, `createMedia` (and its `default` re-export from the package
root), `ImageProcessor`, `computeFileHash`, `generateAltText`.
**Removed — potentially breaking for consumers using default imports (named
exports unchanged)**: switch `import X from '@classytic/media-kit/...'` to
`import { X } from '@classytic/media-kit/...'`.

### Fixed — S3/GCS retry no longer re-sends a consumed stream body (MEDIUM)

`S3Provider.write()` retried by re-sending one `PutObjectCommand` instance;
after a transient failure a stream `Body` was already (partially) consumed and
the retry uploaded truncated/empty data. Buffer bodies are now retried with
the command rebuilt fresh per attempt; stream bodies get exactly one attempt.
`GCSProvider.write()` had the same defect on its stream path
(`pipeline(data, writable)` inside `withRetry`) and is fixed the same way —
Buffer saves stay retried, stream pipelines are single-shot.

### Fixed — unescaped filename in `Content-Disposition` (MEDIUM)

`AssetTransformService` interpolated raw filenames into
`Content-Disposition: attachment; filename="..."` — quotes/CR-LF enabled
header injection and non-ASCII names were emitted verbatim. New
`contentDispositionAttachment()` helper (`src/utils/content-disposition.ts`)
implements RFC 6266/5987: control chars stripped, quotes/backslashes
neutralized in the ASCII fallback, and non-ASCII names carried in
`filename*=UTF-8''<percent-encoded>`.

### Fixed — upload policy now enforced at presign time (MEDIUM)

`getSignedUploadUrl()` and `generateBatchPutUrls()` previously signed URLs for
any content type/size, bypassing `fileTypes.allowed` / `maxSize` until (maybe)
confirm time. Both now reject disallowed content types before signing, and
accept an optional declared `size` (new `options.size` /
`BatchPresignInput.files[].size`) checked against `maxSize`. The declared size
is still re-verified from storage at confirm time.

### Changed — retry classification prefers structured signals (LOW)

`isRetryableError()` now checks, in order: Node syscall codes (`ETIMEDOUT`,
`ECONNRESET`, `EPIPE`, ...), AWS SDK `$retryable` / `$metadata.httpStatusCode`,
numeric `status` / `statusCode` / `code` in {408, 429, 500, 502, 503, 504} —
a present status is authoritative (404/403 never retry) — and only then
word-boundary message checks. Bare substrings like `'500'` no longer match, so
an error naming `IMG_500.jpg` is not retried.

### Changed — `importFromUrl` download bounded by the upload semaphore (LOW)

The remote fetch/buffering now runs inside `concurrency.maxConcurrent`'s
semaphore, so N concurrent imports can no longer hold N unbounded download
buffers. The slot is released before `upload()` re-acquires its own (no
self-deadlock at `maxConcurrent: 1`). Behavior otherwise identical.

### Fixed — `LocalProvider` removes partial files on failed stream writes (LOW)

A failing source stream previously left a truncated file on disk; the partial
file is now unlinked (best-effort) before the error rethrows.

### Added — Biome lint/format gate

`@biomejs/biome` devDep + `biome.json` (aligned with the org config used by
mongokit; `noExplicitAny: error` in `src/`). New scripts: `lint`, `lint:fix`,
`check` (`biome ci src/ --diagnostic-level=error`). `prepublishOnly` gate is
now `check → build → typecheck → test → test:smoke`.

### Changed — zero `any` in `src/`

All ~60 `any` usages replaced with proper types: typed optional-peer SDK
clients (`S3Client`, GCS `Storage`/`Bucket` via type-only imports — erased at
runtime, peers stay optional), `SharpModule` type for the shared sharp
instance, `ImageAdapter.extractMetadata` now returns
`Record<string, unknown>`, and `MediaRepository`'s option bags / contexts are
properly typed. The cache plugin wiring was also corrected for
mongokit ≥ 3.18 / repo-core ≥ 0.7: `MediaCacheConfig`'s `del`/string adapter
is bridged to repo-core's `delete`/envelope `CacheAdapter`, and
`byIdTtl`/`prefix` now map to `defaults.staleTime`/`prefix` (the previous
`ttl`/`keyPrefix` keys were silently ignored).

### Removed — dead code / stale docs

- Dead private `extractKey()` in `LocalProvider`.
- Hardcoded version in the `src/index.ts` docblock (drifted at `v3.0.0`).
- Broken `testing-infrastructure` link in README (§Testing).

### Dev dependencies

- `@classytic/mongokit` `^3.16.0` → `^3.18.0`, `@classytic/repo-core`
  `^0.6.0` → `^0.7.0` (peer floors unchanged).

## [3.3.1] — 2026-06-14

### Fixed — `importFromUrl` crashed with "Invalid IP address: undefined" on Node ≥18

The DNS-rebinding guard pins the validated IP by passing a custom `lookup` to
`http(s).get`. That shim only implemented the legacy `(err, address, family)`
callback, but Node invokes a custom lookup with `{ all: true }` (the default
since the autoSelectFamily change in Node 18+) and then expects an array
`[{ address, family }]`. Given the legacy triple, Node read `.address` off an
undefined array element and threw `URL import failed: Invalid IP address:
undefined` — breaking **every** `importFromUrl` call on Node ≥18 (and the
package requires Node ≥22). The shim now branches on `options.all` and returns
the correct shape for each. Extracted as `createPinnedLookup` with regression
tests covering both callback forms and IPv6.

## [3.3.0] — 2026-05-24

> Consolidates work previously drafted under 3.3.0 (imgbb / ImageKit
> providers) and 3.4.0 (multi-provider routing, providerMetadata,
> Cloudinary) — neither shipped to npm. Below: the new utilities +
> provider hardening that triggered this release. See the unified
> "Drafted 3.3 / 3.4 content" sections further down for the full set.

### Added — `lazy-secret` utility (`src/utils/lazy-secret.ts`)

Resolves provider credentials on first use instead of at construction
time. Lets hosts build the engine + provider chain at startup without
the secrets being available yet (CI, deferred config load, on-demand
KMS unwrap). Throws a clear "secret X not resolved" error if a real
call needs the value before it's wired.

### Added — `cascade` utility (`src/utils/cascade.ts`)

Helper that walks a provider chain on read/delete failures so a hosted
URL that 404s from one backend can transparently fall through to the
next. Useful when migrating between providers without breaking
existing URLs.

### Changed — Provider hardening (Cloudinary / ImageKit / imgbb)

- All three providers now accept lazy-secret values for their
  credential fields. Sync constructors stay sync; resolution happens
  inside the first network call.
- Cleaner error surfaces — credential-resolution failures throw
  `MediaKitError('CREDENTIAL_NOT_RESOLVED', …)` instead of an opaque
  HTTP failure deep inside the SDK call.
- Test coverage added: `tests/unit/lazy-secret.test.ts`,
  `tests/unit/provider-lazy-secrets.test.ts`,
  `tests/integration/cascade.test.ts`.

### Changed — peer dep floors

- `@classytic/mongokit` `>=3.13.0` → `>=3.14.0` (compliance-grade
  `purgeByField`).
- `@classytic/primitives` `>=0.4.0` → `>=0.6.0` (new `phone` /
  `status-history` / `condition` / `mixin` / `sla-policy` primitives).
- `@classytic/repo-core` `>=0.4.0` → `>=0.5.0` (`PurgePort` + chunked
  purge orchestrator).

Floor-only — no API breaks.

### Drafted 3.4 content — Multi-provider routing, providerMetadata, expiresAt, Cloudinary

#### Multi-provider routing (`DriverRegistry`)

Hosts can now wire multiple storage providers into a single engine and route individual uploads to the correct backend at call time:

```ts
import { CloudinaryProvider } from '@classytic/media-kit/providers/cloudinary';
import { S3Provider } from '@classytic/media-kit/providers/s3';

const engine = await createMedia({
  connection,
  providers: {
    originals: new S3Provider({ bucket: 'originals', region: 'us-east-1' }),
    cdn:       new CloudinaryProvider({ cloudName, apiKey, apiSecret }),
  },
  defaultProvider: 'originals',
});

// Route to CDN for this upload
const media = await engine.repositories.media.upload({
  buffer, filename: 'photo.jpg', mimeType: 'image/jpeg',
  provider: 'cdn',
});

// media.provider === 'cdn' — stored on the document, used for all routing
```

The `media.provider` field is stored on every document and used for all subsequent operations — `hardDelete`, `replace`, `getAssetUrl`, `applyTransforms` — so routing is automatic and transparent. Pre-existing documents without `provider` fall back to the engine's `defaultProvider`.

`engine.registry` exposes the `DriverRegistry` instance. `engine.driver` remains a shorthand for the default driver (backward-compatible).

Single-driver `driver:` config still works unchanged.

#### `providerMetadata`

`StorageDriver.write()` can now return `metadata?: Record<string, unknown>` alongside `key`, `url`, `size`. This is stored on the media document as `providerMetadata`. Built-in providers:

| Provider | Stored metadata |
|---|---|
| ImageKit | `fileId`, `filePath`, `name`, `width?`, `height?`, `fileType?` |
| imgbb | `id`, `displayUrl`, `deleteUrl`, `width?`, `height?` |
| Cloudinary | `publicId`, `resourceType`, `format`, `assetId?`, `etag?`, `width?`, `height?` |
| S3 | `bucket` |

#### `expiresAt` — temporary asset lifetime

Upload inputs now accept `expiresAt?: Date`. Assets with an expiry date are eligible for programmatic purge via `purgeExpired()`. This is intentionally **not** a MongoDB TTL index — code-driven purge ensures storage files are removed before the document:

```ts
// Upload a temporary asset (e.g. upload draft, session-scoped preview)
const media = await engine.repositories.media.upload({
  buffer, filename: 'draft.jpg', mimeType: 'image/jpeg',
  expiresAt: new Date(Date.now() + 24 * 3600_000), // expires in 24 hours
});

// Run from a cron job — purges all assets past their expiresAt
const result = await engine.repositories.media.purgeExpired();
// result.success — IDs purged from storage + DB
// result.failed  — IDs that failed (file/doc may still exist)
// Fires: media:assets.expired event

// Pre-expiry notification window
const expiringSoon = await engine.repositories.media.getExpiringSoon(2); // within 2 hours
```

Fires `media:assets.expired` (`AssetsExpiredPayload`) after each batch with `purgedIds`, `failedIds`, `before`, `purgedCount`, `failedCount`.

#### Cloudinary provider (`@classytic/media-kit/providers/cloudinary`)

New `CloudinaryProvider` — transformation-first media CDN with automatic format negotiation and quality optimisation. No SDK dependency — uses Cloudinary's REST Upload API + Admin API directly via `node:crypto` signed requests.

```ts
import { CloudinaryProvider } from '@classytic/media-kit/providers/cloudinary';

const engine = await createMedia({
  connection,
  driver: new CloudinaryProvider({
    cloudName:   process.env.CLOUDINARY_CLOUD_NAME,
    apiKey:      process.env.CLOUDINARY_API_KEY,
    apiSecret:   process.env.CLOUDINARY_API_SECRET,
    folder:      'my-app/media',
    autoOptimize: true, // f_auto,q_auto on image delivery URLs (default: true)
  }),
  processing: { enabled: false }, // Cloudinary handles optimisation
});
```

- Uploads via `resource_type: auto` — Cloudinary detects image/video/raw from file content
- `getPublicUrl()` includes `f_auto,q_auto` for image URLs when `autoOptimize: true` (default) — automatic WebP/AVIF delivery to supporting browsers
- Key encoding: `publicId\nresourceType` — stable across CDN domain changes
- Implements: `write`, `read`, `delete` (with CDN cache invalidation), `exists`, `stat`, `list`, `getPublicUrl`

---

### Drafted 3.3 content — imgbb and ImageKit storage providers

Two new `StorageDriver` implementations ship as opt-in subpath imports — no new peer deps, no impact on existing builds.

**imgbb** (`@classytic/media-kit/providers/imgbb`) — free public image hosting via the imgbb API. Suitable for development, prototyping, or low-volume deployments where a managed CDN is not required. Key encoding: `displayUrl\ndeleteUrl` (composite — both URLs are stored in the single key so `delete()` can reach the imgbb delete endpoint without a second lookup).

```ts
import { ImgbbProvider } from '@classytic/media-kit/providers/imgbb';

const engine = await createMedia({
  connection: mongoose.connection,
  driver: new ImgbbProvider({ apiKey: process.env.IMGBB_API_KEY }),
  processing: { enabled: true }, // sharp still runs; imgbb stores the result
});
```

**ImageKit** (`@classytic/media-kit/providers/imagekit`) — managed CDN with built-in real-time image optimization, transformations, and global delivery. When using ImageKit, set `processing: { enabled: false }` — ImageKit handles compression, format conversion, and resizing on-the-fly via URL transformation parameters (e.g. `url + '?tr=w-400,h-300'`). Key encoding: `fileId\nfilePath` — `fileId` is used for Management API deletes; `filePath` reconstructs the transformation-ready CDN URL via `getPublicUrl(key)`.

```ts
import { ImageKitProvider } from '@classytic/media-kit/providers/imagekit';

const engine = await createMedia({
  connection: mongoose.connection,
  driver: new ImageKitProvider({
    publicKey: process.env.IMAGEKIT_PUBLIC_KEY,
    privateKey: process.env.IMAGEKIT_PRIVATE_KEY,
    urlEndpoint: 'https://ik.imagekit.io/your-id',
    defaultFolder: 'media',
  }),
  processing: { enabled: false }, // ImageKit handles optimization
});
```

Both providers implement the full `StorageDriver` interface: `write`, `read`, `delete`, `exists`, `stat`, `getPublicUrl`, and `list` (ImageKit only — imgbb has no list API). E2E tests against the real ImageKit API ship in `tests/e2e/imagekit-provider.e2e.test.ts`.

---

Adopts `@classytic/primitives` 0.3.1's `defineStateMachine` + `assertAndClaim` for the upload pipeline. Replaces the hand-rolled inline `claim()` calls landed in 3.2.0 with a centralised state-machine declaration that:

- **Locks the legal-transition table** in one declaration ([`src/models/media-state-machine.ts`](src/models/media-state-machine.ts)). Adding a state (`'archived'`, `'review'`, …) becomes a single-line edit; tsc errors propagate to every stale call site.
- **Surfaces malformed transitions BEFORE the database round-trip.** `assertAndClaim` synchronously throws `IllegalTransitionError` if a developer skips a state (e.g. `pending → ready`) — previously that would just race and produce a confusing `null`.
- **Replaces the hand-rolled `$in: ['pending', 'processing']` filter** in the error-path catch handler with `MEDIA_MACHINE.validSources('error')` — reverse-adjacency lookup driven by the state-machine declaration. Adding a future state that can also error (e.g. `'reviewing'`) propagates to every error handler for free.

### Changed — upload pipeline uses `assertAndClaim`

Every status transition in the upload pipeline now routes through `assertAndClaim(MEDIA_MACHINE, repo, id, args)`. Behavioural net-effect is identical to 3.2.0 (same atomic CAS, same `null`-on-race semantics) — the addition is the **synchronous domain check** that catches malformed transitions at the call site instead of at the database.

```ts
// Before (3.2.0):
const claimed = await deps.repository.claim(
  mediaId,
  { from: 'pending', to: 'processing' },
  {},
  context,
);

// After (3.3.0):
const claimed = await assertAndClaim(MEDIA_MACHINE, deps.repository, mediaId, {
  from: 'pending',
  to: 'processing',
  options: context,
});
```

Migrated sites:
- [`src/repositories/media.repository.ts`](src/repositories/media.repository.ts) — inline `_performUpload` (Step 2 + Step 4 + error catch).
- [`src/operations/upload.ts`](src/operations/upload.ts) — `performUpload` operation helper (Step 2 + Step 4 + error catch).
- [`src/operations/presigned.ts`](src/operations/presigned.ts) — `confirmUpload` and `completeMultipartUpload` post-confirm reprocessing (`ready → processing → ready` round-trip plus the failure-revert).

The error-path catch handlers all use `MEDIA_MACHINE.validSources('error')` to derive `from` from the state-machine table — no more hand-rolled `$in: [...]`. The reprocess-failure revert path uses the same `processing → ready` transition declared for the success path (the state graph doesn't distinguish "successful reprocess" from "rolled-back reprocess"; both land the row in `ready`).

### Added — `MEDIA_MACHINE` exported from `src/models/media-state-machine.ts`

```ts
import { MEDIA_MACHINE } from '@classytic/media-kit/models/media-state-machine';

// Caller-side state queries:
MEDIA_MACHINE.validTargets('pending'); // ['processing', 'error']
MEDIA_MACHINE.validSources('error');   // ['pending', 'processing']
MEDIA_MACHINE.isTerminal('error');     // true
MEDIA_MACHINE.canTransition('ready', 'processing'); // true (reprocess flow)
```

Hosts wiring custom workflows (re-process queues, manual recovery tooling, observability dashboards) can read the table directly rather than re-encoding it.

### Tests

- New unit suite [`tests/unit/media-state-machine.test.ts`](tests/unit/media-state-machine.test.ts) — 24 tests pinning every documented transition (`pending → processing`, `pending → error`, `processing → ready`, `processing → error`, `ready → processing` reprocess) AND the exhaustive-counterpart "rejects every illegal transition" guard. Includes the load-bearing `validSources('error')` properties: must include `pending` + `processing`, must NOT include `ready` (else a misbehaving retry could roll back a successful upload), must NOT include `error` (no idempotent self-claim).
- All 397 tests pass (was 373 → +24 new state-machine tests).
- `package-contents.test.ts` peer-dep floor bumped to `@classytic/primitives >=0.3.1`.

### Peer deps

- `@classytic/primitives`: bumped from `>=0.1.0` → `>=0.3.1` (uses `defineStateMachine`, `assertAndClaim`, `IllegalTransitionError`, `validSources` — all added in primitives 0.3.1).
- `@classytic/mongokit`: unchanged at `>=3.13.0` (the kit-level `claim()` API is the integration target for primitives' `assertAndClaim`; alignment is structural via primitives' `ClaimableRepo<TDoc>`).
- `@classytic/repo-core`: unchanged at `>=0.4.0`.

### Migration

No host-facing API changes. Existing callers of `upload()`, `confirmUpload()`, `completeMultipartUpload()` see identical inputs and outputs — the state-machine validation runs internally before the database round-trip.

**Behavioural change to be aware of:** if a host previously bypassed media-kit's domain layer and wrote directly to the underlying mongoose model with malformed status values (e.g. `Model.updateOne({ _id }, { status: 'unknown-state' })`), the status field is still mongoose-validated against `MediaStatus = 'pending' | 'processing' | 'ready' | 'error'`. The state machine adds a *transition-graph* validation on top — only legal `from → to` pairs are accepted via `assertAndClaim`. If a host calls `claim()` directly bypassing `assertAndClaim`, the previous "anything goes per claim's contract" behaviour persists. Hosts that want machine-validated transitions on their own writes should use `assertAndClaim(MEDIA_MACHINE, repo, ...)` rather than raw `claim()`.

## [3.2.0] — 2026-05-02

Adopts `@classytic/mongokit` 3.13 + `@classytic/repo-core` 0.4. Two
load-bearing wins: race-safe upload-pipeline state transitions via
`claim()`, and a long-standing plugin-pipeline-bypass bug fix in the tag
/ focal-point domain verbs.

### Fixed — plugin-pipeline bypass on `addTags` / `removeTags` / `setFocalPoint`

These three domain verbs called `this.Model.findOneAndUpdate(...)` (the
raw mongoose method) instead of `this.findOneAndUpdate(...)` (the repo
method). The raw mongoose call **bypasses every plugin** —
`multi-tenant`, `soft-delete`, `audit-log`, `audit-trail`, cache
invalidation, and any host hooks. That's a silent cross-tenant write
surface: a host with `multiTenantPlugin` mounted assumes every write
fires the tenant-scope hook, but these three verbs were silently
short-circuiting it.

Fixed in 3.2.0 — all three now route through `this.findOneAndUpdate`
with the standard options bag (`organizationId`, `session`,
`returnDocument: 'after'`). Hosts get tenant scope + soft-delete +
audit + cache invalidation on tags / focal-point writes for free.

### Changed — upload pipeline uses `claim()` for status transitions

The upload state machine (`pending → processing → ready` / `error`)
used plain `update()` calls for each transition. That's race-
vulnerable:

- A stuck-upload reaper (host-side cron scanning for old `processing`
  records) could race the original processor and double-process the
  file.
- A duplicate retry (host-side or framework-driven) could move a
  `ready` record back to `processing` and clobber its final payload.

Mongokit 3.13's `claim()` is the atomic CAS primitive for state-
machine transitions: `findOneAndUpdate({ _id, [field]: from }, { $set:
{ [field]: to, ...patch } })` in one round-trip, returns `null` on
race-loss. The upload pipeline now uses it for both the
`pending → processing` and `processing → ready` transitions:

```ts
const claimed = await deps.repository.claim(
  mediaId,
  { from: 'pending', to: 'processing' },
  {},
  context,
);
if (!claimed) {
  // Another worker beat us — back off cleanly.
  throw new Error('[media-kit] Failed to claim pending → processing ...');
}
```

Locations migrated:

- `src/repositories/media.repository.ts` — inline `_performUpload` (the
  primary upload path).
- `src/operations/upload.ts` — `performUpload` operation helper (used
  by the `upload()` domain verb).
- `src/operations/presigned.ts` — `confirmUpload` and
  `completeMultipartUpload` post-confirm processing branches (the
  `ready → processing → ready` re-processing flow).

The `processing → ready` claim merges the final payload (filename,
dimensions, thumbhash, dominant color, exif, variants) into the same
`$set` so a partial-failure can't leave a record half-updated.

#### Error-path semantics

`claim()`'s state-field match is exact (single value) — there's no
"from any non-terminal" form. The error path catches failures in
either `pending` or `processing`, so it uses
`findOneAndUpdate({ _id, status: { $in: ['pending', 'processing'] } },
...)` directly (still routed through the plugin pipeline) so we don't
clobber a record that already reached `ready` via an out-of-band
update / misbehaving retry.

### Migration

No host-facing API changes. Existing callers of `upload()`,
`confirmUpload()`, `completeMultipartUpload()`, `addTags()`,
`removeTags()`, `setFocalPoint()` see identical inputs and outputs.

**Behavioral change to be aware of:** if a host previously relied on
the upload state machine being permissive about external state writes
(e.g. manually flipping `status: 'processing' → 'ready'` on a record
mid-upload), the migration now closes that window — the second
transition's `claim()` will return `null` and the upload throws. Hosts
manipulating media status out-of-band should use `claim()` themselves
(or accept that the in-flight upload will fail loudly instead of
silently overwriting).

### Peer deps

- `@classytic/mongokit`: bumped from `>=3.12.0` → `>=3.13.0` (uses
  `Repository.claim()` + `Repository.findOneAndUpdate()` plugin-routed
  surface).
- `@classytic/repo-core`: bumped from `>=0.3.0` → `>=0.4.0` (uses
  `StandardRepo.claim()` contract addition; depends on
  `ClaimTransition` type).

### Tests

- `tests/unit/package-contents.test.ts` updated to expect the new
  peer-dep floors with rationale comments.
- All 373 tests continue passing across 27 files. The migration is
  internal to the repo; public surface unchanged.

## [3.1.0] — 2026-04-23

Migration to `@classytic/primitives` transport; drops the local
`src/events/transport.ts` in favor of the shared `EventTransport` contract
at `@classytic/primitives/events`. Zero behavior change for consumers —
re-exports of `DomainEvent`, `EventHandler`, `EventTransport` from the
media-kit root still resolve.

### Changed

- **`src/events/transport.ts` removed.** `EventTransport` now comes from
  `@classytic/primitives/events`. `src/engine/create-media.ts` imports
  the type directly from primitives; `src/index.ts` re-exports the
  primitives type under the existing export path so existing consumers
  on 3.0.x need no code change.
- **Events helpers / in-process-bus refreshed** to match the primitives
  envelope field order. No wire-format drift.
- **DevDeps:** `@classytic/primitives` moved off `file:` link onto
  `>=0.1.0` now that primitives ships on npm (package-rules compliance).
- **Tests refreshed** — 373 tests across 27 files passing (up from 355).
  Dropped the `tenant-field.test.ts` suite (validated obsolete after the
  3.0 engine-factory split); all real coverage moved into
  `validators.test.ts` + `package-contents.test.ts`.

### Peer deps

- Unchanged: `@classytic/mongokit >=3.11.0`, `@classytic/primitives >=0.1.0`,
  `mongoose >=9.4.1`, `zod >=4.0.0`. Optional peers (sharp, aws-sdk,
  gcs, mime-types) unchanged.

## [3.0.0] — 2026-04-15

Full rewrite. **Breaking — no backward compatibility** with v2.x.
v2.1.0 preserved at git tag `v2.1.0` for reference.

### Added

- **Engine-factory pattern** — `createMedia(config)` returns a frozen
  `MediaEngine` with `repositories`, `events`, `models`, `driver`, `bridges`,
  and `dispose()`. Package owns its models — host passes `connection`, not
  a built model. No more `.init(model)`.
- **Repository as API surface** — `MediaRepository` extends mongokit's
  `Repository<IMediaDocument>` directly. All 50+ proxy methods from v2
  removed. Callers use inherited mongokit methods (`getById`, `getAll`,
  `update`, etc.) for CRUD, and domain verbs (`upload`, `hardDelete`,
  `move`, `addTags`, `setFocalPoint`) for media-specific operations.
- **Arc-compatible `EventTransport`** — replaces the custom
  `MediaEventEmitter`. Shape matches `@classytic/arc` exactly; any Arc
  transport (Memory / Redis / Kafka) drops in as `config.eventTransport`.
  Default: `InProcessMediaBus` with exact / `*` / `media.*` glob matching.
- **Event names follow `media:resource.verb`** — 16 constants under
  `MEDIA_EVENTS`. Subscribe glob-style: `engine.events.subscribe('media:asset.*', ...)`.
- **Dynamic `tenantFieldType`** — `'objectId' | 'string'` config drives
  both schema generation and `multiTenantPlugin` casting. Enables
  `$lookup` / `.populate()` for ObjectId-based auth (Better Auth). Requires
  `@classytic/mongokit >=3.6.2`.
- **Bridges** — four host-implemented extension points:
  - `SourceBridge` — polymorphic `sourceId`/`sourceModel` resolution for
    cross-package and microservice media↔entity links. `resolveMany()` for
    N+1-free batch enrichment.
  - `ScanBridge` — upload-time content scanning with `clean` / `reject` /
    `quarantine` verdicts. Reject throws; quarantine stores with
    `status: 'error'` + scan metadata.
  - `CdnBridge` — URL rewriting for main + variant URLs (imgix, CloudFront
    signing, custom). `engine.repositories.media.getAssetUrl(media)`.
  - `TransformBridge` — pluggable URL-param ops (`?op=bg-remove,upscale`).
    Build ImageKit-like on-the-fly AI transforms with any stack (Replicate,
    Fal, OpenAI). `engine.repositories.media.applyTransforms(id, { ops, params })`.
- **Polymorphic source fields** — `sourceId: String` + `sourceModel: String`
  on the schema (indexed). Works for any ID format (ObjectId hex, UUID,
  Stripe ID, external REST IDs) via `SourceBridge`.
- **Soft delete via mongokit's `softDeletePlugin`** — replaces custom
  hook-based implementation. `repo.delete(id)` is soft when enabled;
  `repo.hardDelete(id)` is the domain verb for storage + DB cleanup.
  `repo.restore(id)` and `repo.getDeleted()` inherit from the plugin.
- **Zod v4 config schemas** — exported from `/schemas` subpath. Arc
  auto-converts to OpenAPI via `z.toJSONSchema()`. `mediaConfigSchema`,
  `uploadInputSchema`, `confirmUploadSchema`, etc. All numeric bounds use
  `.int().min(1)` rather than `.positive()` so `z.toJSONSchema()` emits
  numeric `minimum` (portable across OpenAPI 3.0 + draft-2020-12) instead
  of boolean `exclusiveMinimum` (which Fastify AJV rejects).
- **Testing infrastructure** — four tiers per the testing-infrastructure
  spec (unit / integration / e2e / smoke). 368 unit+integration tests,
  22 e2e tests (16 pass + 6 GCS-gated), 16 smoke checks, microbenchmarks.
  `test:unit`, `test:integration`, `test:e2e`, `test:smoke`, `test:bench`.
- **Real provider e2e tests** — verified against a live S3 bucket with
  full engine flow (upload → replace → hardDelete → move → events).
  GCS tests skip gracefully when the key file is missing.
- **Capabilities test** — proves extensibility by building an ImageKit-like
  solution on media-kit primitives (auto-tag, face-detect, embed,
  on-the-fly AI transforms, CDN, source resolution, moderation).
- **`applyTransforms` domain verb** — reads a media's buffer from storage,
  pipes through a named op pipeline, returns the transformed buffer +
  mimeType. The primitive behind `GET /transform/:id?op=...` routes.
- **`resolveSource` / `resolveSourcesMany` / `getAssetUrl` / `getVariantUrls`**
  — bridge-backed domain verbs on the repository.
- **`CLAUDE.md`** — agent-facing guide. "Read this before touching the package."
- **`/schemas` subpath export** — Zod v4 schemas for Arc auto-docs.

### Changed

- **Peer deps bumped.** `@classytic/mongokit >=3.6.2` (was `>=3.3.2`),
  `mongoose >=9.4.1` (was `>=9.3.1`). `zod >=4.0.0` added.
- **Package is ESM-only** (was already; kept).
- **`MediaContext`** replaces `OperationContext` — still accepts `ObjectId`
  or `string` for `userId` / `organizationId` for back-compat in signatures,
  but coerces to string when propagating to events.
- **`hardDelete` is idempotent** under parallel calls. Concurrent calls on
  the same id return `true` once + `false` thereafter (or no-op), never throw.

### Removed

- **`MediaKit` class** — replaced by `MediaEngine` (frozen object). No
  more `new MediaKitImpl()`, no `.init()`, no instance methods.
- **`createMediaSchema` / `MediaSchema` exports** — schema is internal;
  package creates models. Hosts cannot inject a pre-built schema.
- **`MediaEventEmitter`** — replaced by Arc-compatible `EventTransport`.
- **Event names `before:upload` / `after:upload` / `error:upload`** etc. —
  replaced by `media:asset.uploaded` + mongokit `before:create` hooks.
- **50+ proxy methods on the main class** — `getMediaById`, `getAllMedia`,
  `updateMedia`, `deleteMedia`, `searchMedia`, `getByFolder`, `getByMimeType`,
  `findByTag`, etc. Callers use inherited mongokit methods directly.
- **Manual soft-delete hook registration** — uses `softDeletePlugin` now.
- **`softDelete` / `restore` domain verbs** — inherited from `softDeletePlugin`
  (`repo.delete` / `repo.restore` when `softDelete.enabled: true`).

### Migration from v2

v3 is a clean break. Reference `git checkout v2.1.0` for the v2 API.
No codemod is shipped; the mental model is different enough that manual
migration is cleaner. See `CLAUDE.md` and `README.md` for the v3 patterns.
