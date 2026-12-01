/**
 * `fileTypes.byContentType`: the upload's purpose (its folder via `contentTypeMap`) picks the
 * type list and size cap on every write path, and `verifyContent` refuses bytes that are not
 * the declared format. Refusals carry the closed codes `media.file.type_not_allowed` (415),
 * `media.file.too_large` (413) and `media.file.content_mismatch` (415).
 */

import { isHttpError, toErrorContract } from '@classytic/repo-core/errors';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createTestEngine, teardownTestMongo, type TestEngineHandle } from '../helpers/create-test-engine.js';

const PNG = (bytes: number) =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(bytes - 8, 7)]);
const TEXT = Buffer.from('a text file renamed to .png\n'.repeat(4));
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');
const PRODUCT_CAP = 1024;

const shape = {
  processing: { enabled: false },
  folders: { contentTypeMap: { product: ['products'] } },
  fileTypes: {
    allowed: ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/svg+xml'],
    maxSize: 64 * 1024,
    verifyContent: true,
    byContentType: {
      product: { allowed: ['image/jpeg', 'image/png', 'image/webp', 'image/avif'], maxSize: PRODUCT_CAP },
    },
  },
};

async function wireOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    expect(isHttpError(err), String(err)).toBe(true);
    return toErrorContract(err);
  }
  throw new Error('expected a rejection');
}

afterAll(async () => {
  await teardownTestMongo();
});

describe('file policy by upload purpose', () => {
  let handle: TestEngineHandle;
  afterEach(async () => {
    await handle?.cleanup();
  });

  it('buffered upload: text named .png is refused, a real PNG is stored', async () => {
    handle = await createTestEngine(shape);
    const repo = handle.engine.repositories.media;
    const refused = await wireOf(
      repo.upload({ buffer: TEXT, filename: 'notes.png', mimeType: 'image/png', folder: 'products' }),
    );
    expect(refused).toMatchObject({ status: 415, code: 'media.file.content_mismatch' });

    const ok = await repo.upload({ buffer: PNG(512), filename: 'tile.png', mimeType: 'image/png', folder: 'products' });
    expect(ok.mimeType).toBe('image/png');
    expect(await repo.count({})).toBe(1);
  });

  it('buffered upload: SVG and an oversized image are refused for products, allowed elsewhere', async () => {
    handle = await createTestEngine(shape);
    const repo = handle.engine.repositories.media;
    expect(
      await wireOf(repo.upload({ buffer: SVG, filename: 'logo.svg', mimeType: 'image/svg+xml', folder: 'products' })),
    ).toMatchObject({ status: 415, code: 'media.file.type_not_allowed' });
    expect(
      await wireOf(
        repo.upload({ buffer: PNG(PRODUCT_CAP + 1), filename: 'big.png', mimeType: 'image/png', folder: 'products' }),
      ),
    ).toMatchObject({ status: 413, code: 'media.file.too_large' });
    // An explicit purpose wins over the folder's.
    expect(
      await wireOf(
        repo.upload({
          buffer: SVG,
          filename: 'logo.svg',
          mimeType: 'image/svg+xml',
          folder: 'general',
          contentType: 'product',
        }),
      ),
    ).toMatchObject({ status: 415, code: 'media.file.type_not_allowed' });

    await repo.upload({ buffer: SVG, filename: 'logo.svg', mimeType: 'image/svg+xml', folder: 'general' });
    await repo.upload({ buffer: PNG(PRODUCT_CAP + 1), filename: 'big.png', mimeType: 'image/png', folder: 'general' });
    expect(await repo.count({})).toBe(2);
  });

  it('presign, multipart and derivatives apply the purpose before signing', async () => {
    handle = await createTestEngine(shape);
    const repo = handle.engine.repositories.media;
    expect(await wireOf(repo.getSignedUploadUrl('logo.svg', 'image/svg+xml', { folder: 'products' }))).toMatchObject({
      status: 415,
      code: 'media.file.type_not_allowed',
    });
    expect(
      await wireOf(repo.getSignedUploadUrl('big.png', 'image/png', { folder: 'products', size: PRODUCT_CAP + 1 })),
    ).toMatchObject({ status: 413, code: 'media.file.too_large' });
    expect(
      await wireOf(
        repo.initiateMultipartUpload({ filename: 'logo.svg', contentType: 'image/svg+xml', folder: 'products' }),
      ),
    ).toMatchObject({ status: 415, code: 'media.file.type_not_allowed' });

    const { key } = await repo.getSignedUploadUrl('tile.png', 'image/png', { folder: 'products' });
    expect(
      await wireOf(
        repo.signDerivativeUploads({
          primaryKey: key,
          derivatives: [{ name: 'thumbnail', contentType: 'image/webp', size: PRODUCT_CAP + 1 }],
        }),
      ),
    ).toMatchObject({ status: 413, code: 'media.file.too_large' });
  });

  it('confirm: stored text declared image/png is refused and deleted; a stored size over the cap is refused', async () => {
    handle = await createTestEngine(shape);
    const repo = handle.engine.repositories.media;

    const text = await repo.getSignedUploadUrl('notes.png', 'image/png', { folder: 'products' });
    handle.driver.simulateExternalUpload(text.key, TEXT, 'image/png');
    expect(
      await wireOf(
        repo.confirmUpload({ key: text.key, filename: 'notes.png', mimeType: 'image/png', size: TEXT.length }),
      ),
    ).toMatchObject({ status: 415, code: 'media.file.content_mismatch' });
    expect(await handle.driver.exists(text.key)).toBe(false);

    // The client declared a small size at signing; storage reports the real one.
    const big = await repo.getSignedUploadUrl('big.png', 'image/png', { folder: 'products', size: 10 });
    handle.driver.simulateExternalUpload(big.key, PNG(PRODUCT_CAP * 30), 'image/png');
    expect(
      await wireOf(repo.confirmUpload({ key: big.key, filename: 'big.png', mimeType: 'image/png', size: 10 })),
    ).toMatchObject({ status: 413, code: 'media.file.too_large' });

    const good = await repo.getSignedUploadUrl('tile.png', 'image/png', { folder: 'products' });
    handle.driver.simulateExternalUpload(good.key, PNG(512), 'image/png');
    const media = await repo.confirmUpload({ key: good.key, filename: 'tile.png', mimeType: 'image/png', size: 512 });
    expect(media.status).toBe('ready');
    expect(await repo.count({})).toBe(1);
  });

  it('a purpose may only narrow the engine-wide list and cap', async () => {
    await expect(
      createTestEngine({
        ...shape,
        fileTypes: { ...shape.fileTypes, byContentType: { product: { allowed: ['text/html'] } } },
      }),
    ).rejects.toThrow(/byContentType|not in fileTypes\.allowed/);
    await expect(
      createTestEngine({ ...shape, fileTypes: { ...shape.fileTypes, byContentType: { product: { allowed: [] } } } }),
    ).rejects.toThrow();
    await expect(
      createTestEngine({
        ...shape,
        fileTypes: { ...shape.fileTypes, byContentType: { product: { maxSize: shape.fileTypes.maxSize + 1 } } },
      }),
    ).rejects.toThrow(/exceeds fileTypes\.maxSize/);
  });
});
