# @classytic/media-kit

[![Sponsor](https://img.shields.io/github/sponsors/classytic?style=flat-square&label=Sponsor&logo=GitHub&color=EA4AAA)](https://github.com/sponsors/classytic)

Engine-factory media management for Mongoose — framework-agnostic, Arc-compatible events, pluggable storage, and a bridge-based extension surface for hosts to compose their own ImageKit-like stack.

Built on [@classytic/mongokit](https://www.npmjs.com/package/@classytic/mongokit) ≥3.13.0 and [@classytic/repo-core](https://www.npmjs.com/package/@classytic/repo-core) ≥0.4.0. Zero runtime deps.

```bash
npm install @classytic/media-kit @classytic/mongokit mongoose zod
```

Optional peers — install what you use: `sharp`, `@aws-sdk/client-s3`, `@google-cloud/storage`, `mime-types`.

Requires Node ≥22, Mongoose ≥9.13.1, Zod ≥4.6.7.

### Storage providers

| Provider | Import | Peer dep | Notes |
|---|---|---|---|
| **S3** | `@classytic/media-kit/providers/s3` | `@aws-sdk/client-s3` | AWS S3 or any S3-compatible endpoint |
| **GCS** | `@classytic/media-kit/providers/gcs` | `@google-cloud/storage` | Google Cloud Storage |
| **Local** | `@classytic/media-kit/providers/local` | — | Filesystem (dev / self-hosted) |
| **imgbb** | `@classytic/media-kit/providers/imgbb` | — | Free public image hosting; no extra dep |
| **ImageKit** | `@classytic/media-kit/providers/imagekit` | — | Managed CDN; use with `processing: false` |
| **Cloudinary** | `@classytic/media-kit/providers/cloudinary` | — | Transformation-first CDN; no SDK dep |
| **Cloudflare Images** | `@classytic/media-kit/providers/cloudflare-images` | — | Managed image pipeline + variants; images only (≤10 MB); no SDK dep |
| **Cloudflare R2** | `@classytic/media-kit/providers/s3` | `@aws-sdk/client-s3` | S3Provider with `endpoint` + `region: 'auto'` — see [providers doc](docs/api/providers.mdx) |
| **Router** | `@classytic/media-kit/providers/router` | — | Route uploads across multiple drivers |

---

## Quick start

```ts
import { createMedia } from '@classytic/media-kit';
import { S3Provider } from '@classytic/media-kit/providers/s3';
import mongoose from 'mongoose';

const engine = await createMedia({
  connection: mongoose.connection,
  driver: new S3Provider({ bucket: 'my-bucket', region: 'us-east-1' }),
  tenant: { enabled: true, fieldType: 'objectId', required: true },
  softDelete: { enabled: true, ttlDays: 30 },
  processing: { enabled: true, format: 'webp', quality: 80 },
});

// Repositories ARE the API surface
const media = await engine.repositories.media.upload(
  { buffer, filename: 'photo.jpg', mimeType: 'image/jpeg', folder: 'products' },
  { organizationId: 'org_123', userId: 'user_456' },
);

// Arc-compatible events
await engine.events.subscribe('media:asset.*', async (event) => {
  console.log(event.type, event.payload);
});
```

---

## Core concepts

### The engine

`createMedia(config)` returns a frozen `MediaEngine`:

```ts
interface MediaEngine {
  repositories: { media: MediaRepository };  // API surface
  events: EventTransport;                     // arc-compatible
  models: { Media: Model<IMediaDocument> };   // for Arc adapters
  config: ResolvedMediaConfig;
  driver: StorageDriver;
  bridges: MediaBridges;
  dispose(): Promise<void>;
}
```

The package **owns its models** — you pass a `connection`, not a model. One `createMedia()` call. No `.init()`, no feature flags, no tiers.

### Repositories are the API surface

`MediaRepository` extends mongokit's `Repository<IMediaDocument>`. Hosts get:

| Inherited from mongokit | Domain verbs added |
|---|---|
| `getById`, `getAll`, `getByQuery`, `count`, `exists`, `aggregate` | `upload`, `uploadMany`, `replace` |
| `create`, `update`, `delete`, `restore` (via softDelete) | `hardDelete`, `hardDeleteMany`, `purgeDeleted`, `purgeStalePending` |
| `getDeleted`, soft-delete TTL, keyset pagination | `move`, `importFromUrl`, `registerExternal` (reference-only third-party URLs), `addTags`, `removeTags` |
| Transactions, plugins, hooks, QueryParser | `setFocalPoint`, folder operations, presigned URLs |
| | Bridge verbs: `resolveSource`, `getAssetUrl`, `applyTransforms` |

**No envelopes.** Raw Mongoose docs, raw mongokit pagination shapes. Arc's `BaseController` wraps responses — the package stays out of the way.

### Arc-compatible events

The event transport shape matches `@classytic/arc` exactly — any Arc transport drops in:

```ts
import { RedisEventTransport } from '@classytic/arc/events';

const engine = await createMedia({
  connection,
  driver,
  eventTransport: new RedisEventTransport({ url: process.env.REDIS_URL }),
});
```

Without an `eventTransport`, a 50-line `InProcessMediaBus` fallback is used. Both support exact / `*` / `media.*` glob patterns.

Event names follow `media:resource.verb`:

```
media:asset.uploaded / replaced / deleted / softDeleted / restored
media:asset.moved / imported / purged / tagged / untagged / focalPointSet
media:folder.renamed / deleted
media:upload.confirmed / multipartCompleted
media:batch.deleted
```

---

## Bridges — the extensibility primitives

Bridges are optional host-implemented adapters. media-kit stays thin; hosts compose.

### `SourceBridge` — polymorphic refs

Link media to entities in other packages or external systems without hardcoding ObjectId refs:

```ts
bridges: {
  source: {
    async resolve(sourceId, sourceModel, ctx) {
      if (sourceModel === 'Product') return productRepo.getById(sourceId);
      if (sourceModel === 'StripeCharge') return stripe.charges.retrieve(sourceId);
      return null;
    },
    async resolveMany(refs, ctx) { /* batch to avoid N+1 */ },
  },
}

// Upload attaches the ref
await engine.repositories.media.upload(
  { buffer, filename, mimeType, sourceId: 'prod_123', sourceModel: 'Product' },
  ctx,
);

// List-endpoint enrichment (1 batch call, no N+1)
const page = await engine.repositories.media.getAll({ page: 1, limit: 20 });
const sources = await engine.repositories.media.resolveSourcesMany(page.data);
```

### `ScanBridge` — upload-time moderation

Reject malicious / quarantine NSFW / allow clean — host wires the scanner:

```ts
bridges: {
  scan: {
    async scan(buffer, mimeType, filename) {
      const score = await rekognition.detectModerationLabels(buffer);
      if (score > 0.9) return { verdict: 'reject', reason: 'Explicit content' };
      if (score > 0.5) return { verdict: 'quarantine', reason: 'Manual review' };
      return { verdict: 'clean' };
    },
  },
}
```

- `reject` → upload throws, nothing persisted
- `quarantine` → stored with `status: 'error'` + scan metadata for manual review
- `clean` → normal flow

### `CdnBridge` — URL rewriting

imgix, CloudFront, Cloudflare Images, or custom signing:

```ts
bridges: {
  cdn: {
    transform(key, defaultUrl, ctx) {
      if (ctx?.signed) return signCloudFrontUrl(`https://cdn.example.com/${key}`, 3600);
      return `https://my-images.imgix.net/${key}?auto=format,compress`;
    },
  },
}

await engine.repositories.media.getAssetUrl(media, { signed: true });
await engine.repositories.media.getVariantUrls(media);  // all variants transformed
```

### `TransformBridge` — on-the-fly AI transforms

Pluggable URL-param ops. Build `GET /transform/:id?op=bg-remove,upscale&scale=4`:

```ts
bridges: {
  transform: {
    ops: {
      'bg-remove': async ({ buffer }) => {
        const out = await replicate.run('rembg/rembg-silueta', { input: { image: buffer } });
        return { buffer: out, mimeType: 'image/png' };
      },
      'upscale': async ({ buffer }, ctx) => {
        const scale = Number(ctx.params.scale ?? 2);
        const out = await replicate.run('nightmareai/real-esrgan', { input: { image: buffer, scale } });
        return { buffer: out, mimeType: 'image/png' };
      },
    },
  },
}

// Host route handler:
const result = await engine.repositories.media.applyTransforms(id, {
  ops: ['bg-remove', 'upscale'],
  params: { scale: '4' },
});
// Stream result.buffer with Content-Type: result.mimeType
```

---

## Multi-tenancy

Tenant configuration is a single `tenant` field on `MediaConfig` — accepts the canonical [`TenantConfig`](https://www.npmjs.com/package/@classytic/repo-core) from `@classytic/repo-core`, a boolean shorthand, or the legacy `{ tenantFieldType, multiTenant }` shape.

| `fieldType` | Schema | `$lookup` / `.populate()` | Use when |
|---|---|---|---|
| `'objectId'` | `Schema.Types.ObjectId, ref: 'Organization'` | Works | Better Auth, ObjectId orgs |
| `'string'` (default) | `String` | N/A | UUID / slug auth systems |

```ts
await createMedia({
  connection,
  driver,
  tenant: {
    enabled: true,
    fieldType: 'objectId',
    tenantField: 'organizationId',  // schema field — defaults to 'organizationId'
    contextKey: 'organizationId',    // ctx key the plugin reads — defaults to 'organizationId'
    required: true,
  },
});
```

All CRUD ops auto-scope by `ctx.organizationId` (or whatever `contextKey` you configure). Cross-tenant mutations return "not found" (fail-safe).

---

## Storage drivers

Swap backends with one line. All implement the same `StorageDriver` interface.

```ts
import { S3Provider } from '@classytic/media-kit/providers/s3';
import { GCSProvider } from '@classytic/media-kit/providers/gcs';
import { LocalProvider } from '@classytic/media-kit/providers/local';
import { StorageRouter } from '@classytic/media-kit/providers/router';

// Route by key prefix (e.g. private → S3, public → GCS CDN)
const router = new StorageRouter({
  routes: [
    { match: (key) => key.startsWith('private/'), driver: new S3Provider({ ... }) },
    // Objects are private unless public is stated: makePublic, or a bucket IAM grant
    { match: (key) => key.startsWith('public/'),  driver: new GCSProvider({ bucket: 'cdn-media', makePublic: true }) },
  ],
  default: new LocalProvider({ basePath: './uploads' }),
});
```

Each driver supports: `write`, `read`, `delete`, `exists`, `stat`, `copy` (optional), signed URLs, multipart (S3) or resumable (GCS) upload.

**Storage outages.** `GCSProvider` has one retry layer (its own: 3 retries, 100 ms doubling to 5 s, full jitter; the `@google-cloud/storage` client it builds has the library's retry off), a 5 s timeout per attempt and a 12 s deadline per metadata-sized call (`timeoutMs`, `deadlineMs`), and a circuit breaker (`circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000 }`, `false` turns it off). An outage ends in 503 `media.storage.unavailable` with `retryAfter` (seconds; arc sends it as `Retry-After`); an open breaker answers at once without a request; a 404 or 403 is unchanged. Any other driver: `withStorageResilience(driver, { timeoutMs?, deadlineMs?, circuitBreaker? })` from the root entry.

### Presigned PUT on local disk (development only)

`LocalProvider` can presign, so the two-phase upload (`getSignedUploadUrl` → client PUT → `confirmUpload`) runs without a bucket. The URL points at a route on **your** API, HMAC-signed (key, Content-Type, expiry), and the provider's framework-agnostic receiver writes the body:

With presigning enabled, LocalProvider supports quota-managed uploads: the optional fourth argument `{ size }` signs the exact byte count, and the receiver refuses a different body length before writing.

```ts
const local = new LocalProvider({
  basePath: './uploads',
  baseUrl: 'http://localhost:3000/files',
  presign: {
    enabled: !config.isProduction,          // nothing activates unless this is literally `true`
    uploadUrl: 'http://localhost:3000/media/dev-uploads',
    secret: process.env.DEV_UPLOAD_SECRET!, // dedicated, not the GET-signing secret
    maxBytes: 25 * 1024 * 1024,
  },
});

// Fastify: one PUT route with a raw body parser; thrown HttpErrors map through your error handler.
app.register(async (scope) => {
  scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 25 * 1024 * 1024 }, (_r, body, done) => done(null, body));
  scope.put('/media/dev-uploads', (req) =>
    local.acceptSignedUpload({ query: req.query as Record<string, unknown>, contentType: req.headers['content-type'], body: req.body }),
  );
});
```

**Production safety:** without `presign`, or with `enabled` anything but `true`, the provider has no `getSignedUploadUrl` (presign fails as on any non-presigning driver) and `acceptSignedUpload` answers 404 `media.upload.receiver_disabled`. Don't mount the receiver in production; S3/GCS presign natively. Refusals are typed: 403 `media.upload.signature_invalid`, 415 `media.upload.content_type_mismatch`, 400 `media.file.empty`, 413 `media.file.too_large`.

### Error codes

Client-caused refusals throw repo-core `HttpError`s (`status` + stable `code`), so arc serializes them with their own status instead of a 500. The vocabulary is exported as `MEDIA_ERROR_CODES` from the root entry, e.g. 415 `media.file.type_not_allowed` (presign, confirm, upload), 413 `media.file.too_large`, 409 `media.upload.not_found` (confirm before the PUT landed), 404 `media.asset.not_found`.

---

## Arc integration

The package drops into an Arc host as a resource. The recommended pattern is an **eager singleton** so the Mongoose model is registered before Arc's resource discovery runs:

```ts
// src/resources/media/media.engine.ts — the singleton
import mongoose from 'mongoose';
import { createMedia } from '@classytic/media-kit';
import { S3Provider } from '@classytic/media-kit/providers/s3';

let engine: Awaited<ReturnType<typeof createMedia>> | null = null;
let pending: Promise<typeof engine> | null = null;

export async function ensureMediaEngine() {
  if (engine) return engine;
  if (!pending) {
    pending = (async () => {
      engine = await createMedia({
        connection: mongoose.connection,
        driver: new S3Provider({ bucket: process.env.S3_BUCKET!, region: 'us-east-1' }),
        tenant: { enabled: true, fieldType: 'objectId', required: true },
        softDelete: { enabled: true, ttlDays: 30 },
        processing: { enabled: true, format: 'webp' },
      });
      return engine;
    })();
  }
  return pending;
}
```

```ts
// src/resources/media/media.resource.ts — the Arc resource
import { defineResource, createMongooseAdapter, BaseController } from '@classytic/arc';
import type { IRequestContext, IControllerResponse } from '@classytic/arc';
import { z } from 'zod';
import { uploadInputSchema, confirmUploadSchema } from '@classytic/media-kit/schemas';
import { ensureMediaEngine } from './media.engine.js';

const engine = await ensureMediaEngine();
const repo = engine.repositories.media;

// MediaRepository extends mongokit's Repository<T>, so it already
// satisfies Arc's RepositoryLike — pass it straight to BaseController.
class MediaController extends BaseController {
  // Route DELETE /:id through hardDelete so storage objects get cleaned up.
  async delete(req: IRequestContext): Promise<IControllerResponse<{ id: string }>> {
    const id = req.params?.id;
    if (!id) return { success: false, error: 'ID required', status: 400 };
    const ok = await repo.hardDelete(id, { userId: (req.user as { id?: string })?.id });
    return ok
      ? { success: true, data: { id } }
      : { success: false, error: 'Not found', status: 404 };
  }

  async upload(req: IRequestContext, reply: unknown) {
    const file = await (req as { file: () => Promise<{ toBuffer(): Promise<Buffer>; filename: string; mimetype: string }> }).file();
    const buffer = await file.toBuffer();
    const doc = await repo.upload(
      { buffer, filename: file.filename, mimeType: file.mimetype, folder: 'products' },
      { userId: (req.user as { id?: string })?.id },
    );
    return (reply as { code: (n: number) => { send: (b: unknown) => void } })
      .code(201).send({ success: true, data: doc });
  }
}

export default defineResource({
  name: 'media',
  prefix: '/media',
  adapter: createMongooseAdapter({ model: engine.models.Media, repository: repo }),
  controller: new MediaController(repo),
  // CRUD schemas — Arc auto-converts Zod via z.toJSONSchema().
  customSchemas: {
    update: { body: z.object({ alt: z.string().max(255).optional(), tags: z.array(z.string()).optional() }) },
  },
  routes: [
    {
      method: 'POST',
      path: '/upload',
      raw: true,
      handler: (new MediaController(repo)).upload.bind(new MediaController(repo)),
      schema: { body: uploadInputSchema }, // Zod v4 → JSON Schema automatic
    },
    {
      method: 'POST',
      path: '/presigned-upload/confirm',
      raw: true,
      handler: async (req: { body: unknown; user?: { id?: string } }) => {
        return repo.confirmUpload(req.body as never, { userId: req.user?.id });
      },
      schema: { body: confirmUploadSchema },
    },
  ],
});
```

Key wiring notes:

- **`engine.models.Media`** — the engine exposes models at the top level, not under `.engine.models`.
- **`MediaRepository` is a drop-in for `RepositoryLike`** — no adapter layer needed between Arc and mongokit.
- **Override `delete()` on your controller** to route through `repo.hardDelete()` if you want storage cleanup; the inherited handler runs soft-delete when the plugin is enabled.
- **Zod schemas from `/schemas`** — import `uploadInputSchema`, `confirmUploadSchema`, etc. so your host validates against the same shapes the package uses internally.
- **`customSchemas` vs per-route `schema`** — `customSchemas` carries the CRUD endpoints (`list`/`get`/`create`/`update`/`delete`); raw routes attach their own `schema` field.

---

## Soft delete

Via mongokit's `softDeletePlugin`:

```ts
softDelete: { enabled: true, ttlDays: 30 }
```

- `repo.delete(id)` → soft (sets `deletedAt`)
- `repo.delete(id, { mode: 'hard' })` → physical
- `repo.hardDelete(id)` → physical + storage cleanup (domain verb)
- `repo.restore(id)` → undo
- `repo.getDeleted()` → trash bin
- `repo.purgeDeleted(olderThan)` → GC soft-deleted + storage

`ttlDays` (default 30) is `purgeDeleted()`'s default cutoff — run it on a cron.
A Mongo TTL index on `deletedAt` is available behind `ttlIndex: true` but OFF by
default: Mongo's TTL sweeper deletes the document with no hooks, orphaning the
storage blob. Only enable it when a bucket lifecycle rule covers the blobs.

---

## Cleanup & data hygiene

Three code-driven sweeps remove storage + DB together — schedule each as a cron:

- `purgeDeleted(olderThan?)` — soft-deleted docs past `softDelete.ttlDays` (default 30d). Daily cron.
- `purgeExpired(before?)` — docs whose `expiresAt` has passed. Hourly/daily cron depending on how tight your expiry semantics are.
- `purgeStalePending(olderThan?)` — `status: 'pending'` rows left by crashed/abandoned uploads, older than 24h by default (`STALE_PENDING_MAX_AGE_MS`). Daily cron; tolerates missing storage objects.

Presigned uploads are tracked when a `StorageBudget` is configured. Compose
`createMongoStorageBudget` from `@classytic/media-kit/storage-budget/mongo`, pass it
as `runtime.storageBudget`, and schedule `purgeAbandonedUploads()`. Both main and
variant bytes reserve capacity before signing; confirmation retains allocations
atomically with the media row. Cleanup deletes storage before releasing capacity.
Without a budget, unconfirmed presigned uploads have no database allocation and
require external storage reconciliation. Never expire confirmed product images
with a blanket bucket age rule.

Use `scheduleCleanupByUrls()` to mark detached images and `purgeDetachedMedia()`
after the grace period. Configure `bridges.usage.usageOf(assets, ctx)` to protect catalog and
historical references: it answers a batch of `{ mediaId, urls }` with one `{ mediaId, inUse }` each.
`hardDelete()` and `hardDeleteMany()` use the same reference guard; `usageOf(ids)` reads it.

Since 3.5.0 the soft-delete Mongo TTL index is opt-in (`softDelete.ttlIndex: true`)
because Mongo TTL deletion fires without hooks and orphans the storage blob — see
[Soft delete](#soft-delete) above.

---

## Private media

Since 3.5.0, docs carry `visibility: 'public' | 'private'` (default `'public'` — zero
change for existing apps). Private files are only served when the request has a valid
HMAC-signed URL (zero-dep `/signing` subpath, works on every driver, no 7-day cap) or
when your `authorize` callback approves the session — plug `@classytic/access` or any
entitlement check there.

```ts
const engine = await createMedia({
  connection, driver,
  visibility: { byFolder: { invoices: 'private' } },
  signing: { secret: process.env.MEDIA_SIGNING_SECRET, servePath: '/media/content' },
  authorize: async (req, media) => canRead(req.principal, media),   // session path
});

const url = await engine.repositories.media.getSignedAssetUrl(id, { expiresIn: 604800 });
await engine.repositories.media.revokeAccess(id);                   // kill all signed URLs
const { data } = await engine.repositories.media.getContextPayload(id); // base64 for LLMs
```

Full guide — private buckets, dual auth, key rotation, LLM/chat-history strategies,
prompt-caching caveats: [docs/guides/private-media.mdx](./docs/guides/private-media.mdx).

---

## Image processing

Bring your own via `ImageAdapter`, or use the built-in Sharp processor.

```ts
processing: {
  enabled: true,
  format: 'webp',
  quality: { jpeg: 82, webp: 82, avif: 50, png: 100 },
  responsivePreset: 'nextjs',       // or 'compact' | number[] | 'none'
  aspectRatios: {
    product: { aspectRatio: 3/4, fit: 'cover' },
    avatar:  { aspectRatio: 1,   fit: 'cover' },
  },
  preset: 'web-optimized',          // shortcut; user overrides still win
  stripMetadata: true,
  thumbhash: true,
  dominantColor: true,
}
```

Custom adapter example (wrap any cloud API):

```ts
processing: {
  imageAdapter: {
    async process(buffer, options) {
      const out = await cloudinary.transform(buffer, { width: options.maxWidth });
      return { buffer: out, mimeType: 'image/webp', width: ..., height: ... };
    },
    isProcessable: (_, mt) => mt.startsWith('image/'),
  },
}
```

---

## Security

Media-kit hardens the parts it owns (temp-file writes use random names, never the
client filename; the Sharp pipeline caps decode size). A few controls are **host
responsibilities** — media-kit exposes them but cannot enable them for you:

- **Serve SVG as an attachment (or under a strict CSP).** SVG is deliberately
  **excluded** from the Sharp-processable set, so librsvg never rasterizes it and
  the classic SVG→XXE vector is avoided — but that also means an uploaded SVG's
  embedded `<script>` is **not stripped**. If you serve user SVGs inline from your
  own origin, a `<script>` in the file is stored XSS. Serve them with
  `Content-Disposition: attachment` — use the exported
  `contentDispositionAttachment(filename)` (RFC 6266) helper, which the transform
  layer already applies when `download` is requested — and/or host user media on a
  cookieless origin under a restrictive `Content-Security-Policy`.

- **Enable `fileTypes.verifyContent` for server-side / URL-import uploads.** It is
  **off by default** (it needs the real bytes in hand). When on, `validateFile()`
  sniffs magic bytes and rejects a dangerous declared/detected mismatch — e.g. a
  file declared `image/png` whose bytes are actually HTML or SVG. Turn it on
  wherever you hold the buffer (server upload, URL import) to close the
  content-spoofing stored-XSS vector; the declared-MIME check always runs anyway.

- **Tune the decompression-bomb cap if needed.** `processing.sharpOptions.limitInputPixels`
  (default ~268 MP) bounds how large an image Sharp will decode before rejecting it,
  so a small file declaring enormous dimensions can't inflate to gigabytes of RAM.
  Lower it for untrusted public uploads.

```ts
{
  fileTypes: { allowed: [...], verifyContent: true },       // sniff & reject spoofed bytes
  processing: { sharpOptions: { limitInputPixels: 100_000_000 } }, // ~100 MP cap
}
```

---

## Upload profiles

Media-kit is a provider-agnostic **blob/data-bucket layer** (video, documents, arbitrary binary
data — storage primitives + Mongo metadata + content hashing + lifecycle + access control); image
processing is an optional enrichment layer on top, not the package's identity. Three named config
bundles instead of assembling flags — **chat** (WhatsApp-style: client compresses via
`@classytic/media-transform`, presigned PUT, `confirmUpload` with client-computed
width/height/thumbhash/dominantColor, `existsByHash()` pre-upload dedup handshake), **cms**
(Payload-style: server sharp pipeline, `__original` kept, on-read transforms), and **document**
(the general byte-exact data-bucket posture: validation only, bytes preserved exactly —
content-addressed storage builds on this). Plus the explicit video policy: media-kit stores +
byte-range serves any bytes, it never transcodes — renditions belong to native clients or an
external service (Mux/CF Stream/ffmpeg worker); `videoAdapter` is thumbnails/metadata only.

Full guide: [docs/guides/upload-profiles.mdx](./docs/guides/upload-profiles.mdx).

Uploading from React? `@classytic/react-media`'s `createMediaKitProvider` (chunked multipart)
and `createHlsSegmentProvider` (live HLS segments) pair with `initiateMultipartUpload` /
`signUploadParts` / `completeMultipartUpload` / `generateBatchPutUrls` — the host-route recipe
lives in [docs/guides/react-media-integration.mdx](./docs/guides/react-media-integration.mdx).

---

## Subpath exports

```ts
import { ... } from '@classytic/media-kit';               // engine + repo + types
import { S3Provider } from '@classytic/media-kit/providers/s3';
import { GCSProvider } from '@classytic/media-kit/providers/gcs';
import { LocalProvider } from '@classytic/media-kit/providers/local';
import { StorageRouter } from '@classytic/media-kit/providers/router';
import { AssetTransformService } from '@classytic/media-kit/transforms';
import { createUrlSigner } from '@classytic/media-kit/signing';          // zero-dep HMAC URL signing
import { uploadInputSchema, mediaConfigSchema } from '@classytic/media-kit/schemas';  // Zod v4 → OpenAPI
```

---

## Testing

Four test tiers:

```bash
npm test              # unit + integration (CI default)
npm run test:unit     # fast feedback
npm run test:integration  # mongodb-memory-server + memory driver
npm run test:e2e      # real S3 / GCS (gated by env)
npm run test:smoke    # dist exports + package.json hygiene
npm run test:bench    # microbenchmarks
```

E2E is gated — missing credentials → skipped, never failed. Set `tests/.env`:

```
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
AWS_REGION=...
S3_BUCKET_NAME=...
GCS_BUCKET_NAME=...
GCS_PROJECT_ID=...
GCS_KEY_FILENAME=/path/to/gcs-key.json
```

---

## License

MIT © Classytic

See [CLAUDE.md](./CLAUDE.md) for the agent-facing guide.

## Trademark

The code is MIT-licensed. "Classytic"/"arc" names + logos are trademarks of Classytic LLC — see [TRADEMARK.md](TRADEMARK.md).
