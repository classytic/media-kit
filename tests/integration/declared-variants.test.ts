/**
 * A folder's declared variants are never silently short. An upload that states sizes with no image processor is
 * refused (503 `media.variants.unavailable`) and stores nothing. Client-made variants are checked against the declared
 * sizes from their own bytes: undeclared, missing, oversized or mistyped ones are refused (422
 * `media.variants.mismatch`), and matching ones are stored beside the primary on both the buffered path and the
 * presigned confirm path. The engine reports whether it can process images.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { createTestEngine, teardownTestMongo, type TestEngineHandle } from '../helpers/create-test-engine.js';
import { assertDeclaredVariants } from '../../src/operations/declared-variants.js';
import type { ImageAdapter, ProcessedImage, SizeVariant } from '../../src/types/index.js';

const image = (width: number, height: number, format: 'webp' | 'png' | 'jpeg' = 'webp') =>
  sharp({ create: { width, height, channels: 3, background: { r: 30, g: 120, b: 60 } } }).toFormat(format).toBuffer();
const declared = [{ name: 'thumb', maxEdge: 160 }, { name: 'card', maxEdge: 640 }];

let handle: TestEngineHandle | undefined;
afterEach(async () => { await handle?.cleanup(); handle = undefined; });
afterAll(async () => { await teardownTestMongo(); });

/** An adapter that "processes" but makes no variants: the silent-zero case. */
class NoVariantAdapter implements ImageAdapter {
  async process(buffer: Buffer): Promise<ProcessedImage> { return { buffer, mimeType: 'image/png', width: 1200, height: 800 }; }
  isProcessable(): boolean { return true; }
  async getDimensions() { return { width: 1200, height: 800 }; }
  async generateVariants(_b: Buffer, _v: SizeVariant[]): Promise<Array<ProcessedImage & { variantName: string }>> { return []; }
}

describe('declared variants check', () => {
  it('measures each variant from its bytes against min(maxEdge, primary edge), within tolerance', async () => {
    const primary = { width: 1200, height: 800 };
    const ok = [{ name: 'thumb', mimeType: 'image/webp', head: await image(160, 107) }, { name: 'card', mimeType: 'image/webp', head: await image(641, 427) }];
    expect(assertDeclaredVariants(declared, ok, primary).get('card')).toEqual({ width: 641, height: 427 });
    // A small primary caps the variant at its own edge: a 300px original makes a 300px card.
    expect(() => assertDeclaredVariants(declared, [ok[0]!, { name: 'card', mimeType: 'image/webp', head: Buffer.from(ok[1]!.head) }], { width: 300, height: 200 }))
      .toThrow(/longest edge must be 300px/);
  });

  it.each([
    ['an undeclared variant', async () => [{ name: 'huge', mimeType: 'image/webp', head: await image(160, 100) }], /not declared/],
    ['a missing variant', async () => [{ name: 'thumb', mimeType: 'image/webp', head: await image(160, 100) }], /needs the variants card/],
    ['an oversized variant', async () => [{ name: 'thumb', mimeType: 'image/webp', head: await image(400, 300) }, { name: 'card', mimeType: 'image/webp', head: await image(640, 427) }], /longest edge must be 160px/],
    ['bytes that are not their declared type', async () => [{ name: 'thumb', mimeType: 'image/webp', head: await image(160, 100, 'png') }, { name: 'card', mimeType: 'image/webp', head: await image(640, 427) }], /bytes match its type/],
  ] as const)('refuses %s', async (_label, make, message) => {
    const run = async () => assertDeclaredVariants(declared, await make(), { width: 1200, height: 800 });
    await expect(run()).rejects.toMatchObject({ status: 422, code: 'media.variants.mismatch' });
    await expect(run()).rejects.toThrow(message);
  });
});

describe('buffered upload', () => {
  it('refuses stated sizes with no processor, storing nothing', async () => {
    handle = await createTestEngine();
    expect(await handle.engine.imageProcessing()).toBe(false);
    const upload = handle.engine.repositories.media.upload(
      { buffer: await image(1200, 800, 'png'), filename: 'dish.png', mimeType: 'image/png', folder: 'menu', sizes: [{ name: 'thumb', width: 160 }] },
      {},
    );
    await expect(upload).rejects.toMatchObject({ status: 503, code: 'media.variants.unavailable' });
    expect(handle.driver.size).toBe(0);
  });

  it('refuses stated sizes a processor fails to make, instead of storing the original without them', async () => {
    handle = await createTestEngine({ processing: { enabled: true, imageAdapter: new NoVariantAdapter() } });
    expect(await handle.engine.imageProcessing()).toBe(true);
    const upload = handle.engine.repositories.media.upload(
      { buffer: await image(1200, 800, 'png'), filename: 'dish.png', mimeType: 'image/png', folder: 'menu', sizes: [{ name: 'thumb', width: 160 }] },
      {},
    );
    await expect(upload).rejects.toMatchObject({ code: 'media.variants.unavailable' });
  });

  it('stores matching client-made variants beside the primary, with their measured sizes, and refuses a mismatch', async () => {
    handle = await createTestEngine();
    const repo = handle.engine.repositories.media;
    const primary = await image(1200, 800);
    const doc = await repo.upload({
      buffer: primary, filename: 'dish.webp', mimeType: 'image/webp', folder: 'menu', declaredVariants: declared,
      clientVariants: [{ name: 'thumb', mimeType: 'image/webp', buffer: await image(160, 107) }, { name: 'card', mimeType: 'image/webp', buffer: await image(640, 427) }],
    }, {});
    expect(doc.status).toBe('ready');
    expect(doc.variants.map((v) => [v.name, v.width, v.height])).toEqual([['thumb', 160, 107], ['card', 640, 427]]);
    for (const v of doc.variants) expect(handle.driver.getBuffer(v.key)).toBeDefined();

    await expect(repo.upload({
      buffer: primary, filename: 'dish2.webp', mimeType: 'image/webp', folder: 'menu', declaredVariants: declared,
      clientVariants: [{ name: 'thumb', mimeType: 'image/webp', buffer: await image(160, 107) }],
    }, {})).rejects.toMatchObject({ code: 'media.variants.mismatch' });
    await expect(repo.upload({
      buffer: primary, filename: 'dish3.webp', mimeType: 'image/webp', folder: 'menu',
      clientVariants: [{ name: 'thumb', mimeType: 'image/webp', buffer: await image(160, 107) }],
    }, {})).rejects.toMatchObject({ code: 'media.variants.mismatch' });
  });
});

describe('presigned confirm', () => {
  async function presigned(repo: TestEngineHandle['engine']['repositories']['media'], driver: TestEngineHandle['driver'], variants: Array<{ name: string; buffer: Buffer }>) {
    const primary = await repo.getSignedUploadUrl('dish.webp', 'image/webp', { folder: 'menu' });
    driver.simulateExternalUpload(primary.key, await image(1200, 800), 'image/webp');
    const targets = variants.length
      ? await repo.signDerivativeUploads({ primaryKey: primary.key, derivatives: variants.map((v) => ({ name: v.name, contentType: 'image/webp', size: v.buffer.length })) })
      : [];
    for (const target of targets) {
      const bytes = variants.find((v) => v.name === target.name)!.buffer;
      driver.simulateExternalUpload(target.upload.key, bytes, 'image/webp');
    }
    return { key: primary.key, variants: targets.map((t) => ({ name: t.name, key: t.upload.key, mimeType: 'image/webp', size: variants.find((v) => v.name === t.name)!.buffer.length, width: 9999, height: 1 })) };
  }

  it('records declared variants with sizes measured from storage, never the claimed ones', async () => {
    handle = await createTestEngine();
    const repo = handle.engine.repositories.media;
    const up = await presigned(repo, handle.driver, [{ name: 'thumb', buffer: await image(160, 107) }, { name: 'card', buffer: await image(640, 427) }]);
    const doc = await repo.confirmUpload({ key: up.key, filename: 'dish.webp', mimeType: 'image/webp', size: 1, variants: up.variants, declaredVariants: (folder) => (folder === 'menu' ? declared : undefined) });
    expect(doc.status).toBe('ready');
    expect(doc.variants.map((v) => [v.name, v.width, v.height])).toEqual([['thumb', 160, 107], ['card', 640, 427]]);
  });

  it('refuses a confirm short of its declared variants or carrying a mis-sized one', async () => {
    handle = await createTestEngine();
    const repo = handle.engine.repositories.media;
    const none = await presigned(repo, handle.driver, []);
    await expect(repo.confirmUpload({ key: none.key, filename: 'dish.webp', mimeType: 'image/webp', size: 1, declaredVariants: declared }))
      .rejects.toMatchObject({ code: 'media.variants.mismatch' });
    const big = await presigned(repo, handle.driver, [{ name: 'thumb', buffer: await image(900, 600) }, { name: 'card', buffer: await image(640, 427) }]);
    await expect(repo.confirmUpload({ key: big.key, filename: 'dish.webp', mimeType: 'image/webp', size: 1, variants: big.variants, declaredVariants: declared }))
      .rejects.toMatchObject({ code: 'media.variants.mismatch' });
  });
});

describe('a folder that declares no variants', () => {
  it('refuses any client variant on confirm', async () => {
    handle = await createTestEngine();
    const repo = handle.engine.repositories.media;
    const primary = await repo.getSignedUploadUrl('logo.webp', 'image/webp', { folder: 'branding' });
    handle.driver.simulateExternalUpload(primary.key, await image(800, 400), 'image/webp');
    const [target] = await repo.signDerivativeUploads({ primaryKey: primary.key, derivatives: [{ name: 'thumb', contentType: 'image/webp' }] });
    handle.driver.simulateExternalUpload(target!.upload.key, await image(160, 80), 'image/webp');
    await expect(repo.confirmUpload({
      key: primary.key, filename: 'logo.webp', mimeType: 'image/webp', size: 1, declaredVariants: [],
      variants: [{ name: 'thumb', key: target!.upload.key, mimeType: 'image/webp', size: 1 }],
    })).rejects.toMatchObject({ code: 'media.variants.mismatch' });
  });
});
