#!/usr/bin/env node
/**
 * Smoke test — verify the built dist/ exports everything the public API promises.
 *
 * Runs against `dist/` (not src/), catching:
 *   - tsdown build stripping something we depend on
 *   - package.json exports paths not resolving
 *   - a public export disappearing silently in a refactor
 *
 * Run via: npm run build && node tests/smoke/dist-exports.mjs
 *
 * Exit 0 = smoke passed. Exit 1 = missing export or import failure.
 */

import { strict as assert } from 'node:assert';

const FAIL = (msg) => {
  console.error(`❌ ${msg}`);
  process.exit(1);
};
const OK = (msg) => console.log(`✅ ${msg}`);

// ── Main entry: @classytic/media-kit ────────────────────────────
const main = await import('../../dist/index.mjs').catch((err) => FAIL(`main import failed: ${err.message}`));

const EXPECTED_MAIN = [
  // Engine
  'defineMedia',
  // Repository
  'MediaRepository',
  'STALE_PENDING_MAX_AGE_MS',
  'createMediaRepositories',
  // Models
  'defineMediaModels',
  'buildMediaSchema',
  'resolveMediaTenant',
  'injectTenantField',
  // Events
  'InProcessMediaBus',
  'MEDIA_EVENTS',
  'createMediaEvent',
  // Processing
  'ImageProcessor',
  'createImageProcessor',
  'calculateFocalPointCrop',
  'isValidFocalPoint',
  'DEFAULT_FOCAL_POINT',
  'generateThumbHash',
  'DEVICE_WIDTHS',
  'COMPACT_WIDTHS',
  'IMAGE_WIDTHS',
  'generateResponsiveVariants',
  'resolvePresetWidths',
  'PROCESSING_PRESETS',
  'resolveProcessingPreset',
  // Query (re-export from mongokit)
  'QueryParser',
  // URL signing (also standalone via ./signing)
  'createUrlSigner',
  'resolveVisibility',
  // External (reference-only) media
  'EXTERNAL_PROVIDER',
  'EXTERNAL_KEY_PREFIX',
  'isExternalMedia',
  'buildExternalKey',
];

for (const name of EXPECTED_MAIN) {
  assert.ok(typeof main[name] !== 'undefined', `main export missing: ${name}`);
}
OK(`main — ${EXPECTED_MAIN.length} exports present`);

// Verify MEDIA_EVENTS is a frozen const with the expected keys
assert.equal(typeof main.MEDIA_EVENTS, 'object');
for (const key of ['ASSET_UPLOADED', 'ASSET_DELETED', 'ASSET_REPLACED', 'ASSET_MOVED', 'FOLDER_RENAMED']) {
  assert.ok(main.MEDIA_EVENTS[key], `MEDIA_EVENTS.${key} missing`);
  assert.equal(main.MEDIA_EVENTS[key].startsWith('media:'), true, `MEDIA_EVENTS.${key} must start with "media:"`);
}
OK('MEDIA_EVENTS const — all entries follow media:resource.verb convention');

// External media helpers — sentinel + discriminator sanity
assert.equal(main.EXTERNAL_PROVIDER, 'external');
assert.equal(main.isExternalMedia({ provider: 'external' }), true);
assert.equal(main.isExternalMedia({ provider: 's3' }), false);
assert.match(main.buildExternalKey('https://cdn.example.com/x.png'), /^__external__\/[0-9a-f]{16}$/);
assert.ok(main.MEDIA_EVENTS.ASSET_EXTERNAL_REGISTERED, 'MEDIA_EVENTS.ASSET_EXTERNAL_REGISTERED missing');
OK('external media — sentinel key + provider discriminator + event constant');

// InProcessMediaBus should be instantiable
const bus = new main.InProcessMediaBus();
assert.equal(bus.name, 'in-process-media');
assert.equal(typeof bus.publish, 'function');
assert.equal(typeof bus.subscribe, 'function');
OK('InProcessMediaBus — instantiable and exposes publish/subscribe');

// createMediaEvent should produce arc-compatible DomainEvent
const evt = main.createMediaEvent('media:asset.uploaded', { assetId: 'x' }, { userId: 'u1' });
assert.equal(evt.type, 'media:asset.uploaded');
assert.ok(evt.meta.id);
assert.ok(evt.meta.timestamp instanceof Date);
assert.equal(evt.meta.userId, 'u1');
OK('createMediaEvent — produces arc-compatible DomainEvent shape');

// ── Subpath: providers ─────────────────────────────────────────
const s3 = await import('../../dist/providers/s3.mjs').catch((err) =>
  FAIL(`providers/s3 import failed: ${err.message}`),
);
assert.ok(s3.S3Provider, 'S3Provider missing');
OK('./providers/s3 — S3Provider exported');

const gcs = await import('../../dist/providers/gcs.mjs').catch((err) =>
  FAIL(`providers/gcs import failed: ${err.message}`),
);
assert.ok(gcs.GCSProvider, 'GCSProvider missing');
OK('./providers/gcs — GCSProvider exported');

const local = await import('../../dist/providers/local.mjs').catch((err) =>
  FAIL(`providers/local import failed: ${err.message}`),
);
assert.ok(local.LocalProvider, 'LocalProvider missing');
OK('./providers/local — LocalProvider exported');

const router = await import('../../dist/providers/router.mjs').catch((err) =>
  FAIL(`providers/router import failed: ${err.message}`),
);
assert.ok(router.StorageRouter, 'StorageRouter missing');
OK('./providers/router — StorageRouter exported');

const imgbb = await import('../../dist/providers/imgbb.mjs').catch((err) =>
  FAIL(`providers/imgbb import failed: ${err.message}`),
);
assert.ok(imgbb.ImgbbProvider, 'ImgbbProvider missing');
OK('./providers/imgbb — ImgbbProvider exported');

const imagekit = await import('../../dist/providers/imagekit.mjs').catch((err) =>
  FAIL(`providers/imagekit import failed: ${err.message}`),
);
assert.ok(imagekit.ImageKitProvider, 'ImageKitProvider missing');
OK('./providers/imagekit — ImageKitProvider exported');

const cloudinary = await import('../../dist/providers/cloudinary.mjs').catch((err) =>
  FAIL(`providers/cloudinary import failed: ${err.message}`),
);
assert.ok(cloudinary.CloudinaryProvider, 'CloudinaryProvider missing');
OK('./providers/cloudinary — CloudinaryProvider exported');

const cfImages = await import('../../dist/providers/cloudflare-images.mjs').catch((err) =>
  FAIL(`providers/cloudflare-images import failed: ${err.message}`),
);
assert.ok(cfImages.CloudflareImagesProvider, 'CloudflareImagesProvider missing');
{
  const cf = new cfImages.CloudflareImagesProvider({
    accountId: 'acc',
    apiToken: 'token',
    accountHash: 'hash',
  });
  assert.equal(cf.name, 'cloudflare-images');
  assert.equal(cf.getPublicUrl('media/img.png'), 'https://imagedelivery.net/hash/media/img.png/public');
}
OK('./providers/cloudflare-images — CloudflareImagesProvider exported + delivery URL shape');

// ── Subpath: transforms ────────────────────────────────────────
const transforms = await import('../../dist/transforms.mjs').catch((err) =>
  FAIL(`transforms import failed: ${err.message}`),
);
assert.ok(transforms.AssetTransformService, 'AssetTransformService missing');
OK('./transforms — AssetTransformService exported');

// ── Subpath: signing (zero-dep HMAC URL signer) ────────────────
const signing = await import('../../dist/signing.mjs').catch((err) => FAIL(`signing import failed: ${err.message}`));
assert.ok(signing.createUrlSigner, 'createUrlSigner missing');
{
  const signer = signing.createUrlSigner({ secret: 'smoke-secret' });
  const { query, expiresAt } = signer.sign({ id: 'smoke-id', expiresIn: 60 });
  assert.ok(query.includes('sig='), 'signed query must include sig=');
  assert.ok(expiresAt > Math.floor(Date.now() / 1000), 'expiresAt must be in the future');
  const params = Object.fromEntries(new URLSearchParams(query));
  assert.deepEqual(signer.verify({ id: 'smoke-id', params }), { ok: true });
  assert.equal(signer.verify({ id: 'other-id', params }).ok, false);
}
OK('./signing — createUrlSigner sign/verify round-trip');

// ── Subpath: schemas (Zod validators) ──────────────────────────
const schemas = await import('../../dist/schemas.mjs').catch((err) => FAIL(`schemas import failed: ${err.message}`));
assert.ok(schemas.mediaConfigSchema, 'mediaConfigSchema missing');
assert.ok(schemas.uploadInputSchema, 'uploadInputSchema missing');
assert.equal(typeof schemas.mediaConfigSchema.parse, 'function');
OK('./schemas — Zod schemas exported and callable');

// Verify Zod parse works at runtime
const parsed = schemas.mediaConfigSchema.parse({});
assert.equal(parsed.suppressWarnings, false, 'default suppressWarnings should be false');
OK('schemas.mediaConfigSchema.parse({}) — defaults applied');

// ── Type-only subpaths ────────────────────────────────────────
// Type contracts erase at runtime, but every published subpath must still
// resolve as a valid ESM module for Node/bundler/package validation.
for (const rel of ['types', 'types/storage', 'types/media', 'types/processing', 'types/uploads', 'types/config']) {
  await import(`../../dist/${rel}.mjs`).catch((err) => FAIL(`./${rel} import failed: ${err.message}`));
}
OK('./types/* — aggregate and focused type-only subpaths resolve');

// ── Package.json: no unexpected dependencies ──────────────────
const { readFileSync } = await import('node:fs');
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'));

// A range may be `catalog:peer`; the version it stands for is in pnpm-workspace.yaml.
function resolveRange(name, range) {
  if (!range?.startsWith('catalog:')) return range ?? '';
  const wanted = range.slice('catalog:'.length) || 'default';
  const unquote = (s) => s.replace(/^(['"])(.*)\1$/, '$2');
  let section = null;
  let catalog = null;
  for (const line of readFileSync(new URL('../../pnpm-workspace.yaml', import.meta.url), 'utf-8').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      section = line.startsWith('catalogs:') ? 'named' : line.startsWith('catalog:') ? 'default' : null;
      catalog = section === 'default' ? 'default' : null;
      continue;
    }
    const m = /^\s*('[^']*'|"[^"]*"|[^:]+):\s*(.*)$/.exec(line);
    if (!section || !m) continue;
    if (section === 'named' && indent === 2) { catalog = unquote(m[1]); continue; }
    if (catalog === wanted && unquote(m[1]) === name) return unquote(m[2].trim());
  }
  throw new Error(`${name}: ${range} is not in pnpm-workspace.yaml`);
}


assert.equal(pkg.type, 'module', 'package must be ESM-only');
assert.equal(pkg.sideEffects, false, 'package must declare sideEffects: false for tree-shaking');
assert.equal(typeof pkg.dependencies, 'undefined', 'package must not have runtime deps — everything is peer');
OK('package.json — ESM-only, sideEffects:false, no runtime deps');

// Mongokit peer floor must be at least 3.30.0 — media-kit binds its model set
// through mongokit's `defineModels` / `ModelBlueprint` (STANDARDIZATION-PLAN
// §5), which ships in 3.30. Parse the range floor instead of string-matching a
// specific version so legitimate floor bumps don't break the smoke test.
const mongokitPeer = resolveRange('@classytic/mongokit', pkg.peerDependencies?.['@classytic/mongokit']);
const mongokitFloor = mongokitPeer.match(/>=\s*(\d+)\.(\d+)\.(\d+)/);
assert.ok(
  mongokitFloor && (Number(mongokitFloor[1]) > 3 || (Number(mongokitFloor[1]) === 3 && Number(mongokitFloor[2]) >= 30)),
  `mongokit peer floor must be >=3.30.0 (defineModels), got: ${mongokitPeer}`,
);
OK(`package.json — @classytic/mongokit peer dep ${mongokitPeer} (floor >=3.30.0, defineModels)`);

// Zod peer is >=4.0.0
const zodPeer = resolveRange('zod', pkg.peerDependencies?.zod);
assert.ok(zodPeer.includes('4'), `zod peer must be >=4, got: ${zodPeer}`);
OK('package.json — zod peer dep >=4.0.0');

// ── Publishing hygiene: runtime and declaration budgets ───────
const { statSync, readdirSync } = await import('node:fs');
const { resolve, dirname } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const distRoot = new URL('../../dist/', import.meta.url);
const files = readdirSync(distRoot, { recursive: true }).filter((file) => statSync(new URL(file, distRoot)).isFile());
const sizeOf = (files) => files.reduce((total, file) => total + statSync(new URL(file, distRoot)).size, 0);
const runtimeBytes = sizeOf(files.filter((file) => file.endsWith('.mjs')));
const declarationBytes = sizeOf(files.filter((file) => file.endsWith('.d.mts')));
// Budgets are the measured sizes; they only rise with a stated reason. Current: the GCS/S3 provider
// additions (injected auth, the resumable session protocol, the MD5 check) live in the lazily loaded
// `./providers/gcs` and `./providers/s3` entries; the failed-upload sweep and declared variants are in
// the root. The root entry grew only by the four `media.storage.*` codes in MEDIA_ERROR_CODES. The
// declarations also carry the `resumableChunkSize` memory/throughput docblock. Then +10 KB runtime / +6 KB
// declarations: the storage-resilience chunk (timeout, deadline, circuit breaker, `withStorageResilience`, the
// `media.storage.unavailable` 503) shared by the root and `./providers/gcs`.
// Then +8 KB runtime, +5 KB declarations: S3 multipart streaming for a stream of unknown length and `listPage` (types and docblocks) on the three providers.
const RUNTIME_BUDGET = 458_368;
const DECLARATION_BUDGET = 273_087;
assert.ok(runtimeBytes <= RUNTIME_BUDGET, `dist runtime size ${runtimeBytes} exceeds ${RUNTIME_BUDGET} B budget`);
assert.ok(
  declarationBytes <= DECLARATION_BUDGET,
  `dist declaration size ${declarationBytes} exceeds ${DECLARATION_BUDGET} B budget`,
);

const rootFile = fileURLToPath(new URL('index.mjs', distRoot));
const reached = new Set();
function visit(file) {
  if (reached.has(file)) return;
  reached.add(file);
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(/(?:from\s*|import\s*\()?["'](\.[^"']+\.mjs)["']/g)) visit(resolve(dirname(file), match[1]));
}
visit(rootFile);
assert.ok([...reached].reduce((sum, file) => sum + statSync(file).size, 0) < 300_000, 'root dependency graph exceeds 300KB budget');
assert.ok(![...reached].some((file) => file.replaceAll('\\', '/').endsWith('/repositories/storage-budget.store.mjs')), 'Mongo budget adapter must remain a separate subpath');
const mongoBudget = await import('../../dist/repositories/storage-budget.store.mjs');
assert.equal(typeof mongoBudget.createMongoStorageBudget, 'function');
OK(`package.json — runtime ${(runtimeBytes / 1024).toFixed(1)} KB, declarations ${(declarationBytes / 1024).toFixed(1)} KB; Mongo budget adapter stays outside the root graph`);

// Subpath exports all resolve (already verified above, but assert count)
const subpathExports = Object.keys(pkg.exports).filter((k) => k !== '.' && k !== './package.json');
assert.ok(subpathExports.length >= 9, `expected 9+ subpath exports, got ${subpathExports.length}`);
OK(`package.json — ${subpathExports.length} subpath exports (providers + transforms + schemas)`);

console.log('\n🎉 Smoke test passed — dist is healthy.');
