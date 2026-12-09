/**
 * The failed-upload sweep, one rule per test, each through the real write path that produces the row: a stuck
 * `processing` row becomes `error` with a reason; a failed upload past the retention is purged with its files; a
 * scan-quarantined upload is kept however old; an unmarked `error` row is kept and counted; an unconfirmed presigned
 * object is removed, a confirmed or foreign one is not; a dry run changes nothing; every sweep stops at its limit.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createTestEngine, teardownTestMongo, type TestEngineHandle } from '../helpers/create-test-engine.js';

const PNG = Buffer.from('89504e470d0a1a0a-failed-upload-fixture');
const DAY = 86_400_000;
const later = () => ({ processingBefore: new Date(Date.now() + DAY), failedBefore: new Date(Date.now() + DAY) });

let handle: TestEngineHandle | undefined;
afterEach(async () => { await handle?.cleanup(); handle = undefined; });
afterAll(async () => { await teardownTestMongo(); });

/** An upload that fails in the kernel: it states sizes and no processor runs, so the row ends `error`. */
async function failedUpload(h: TestEngineHandle, name: string) {
  await h.engine.repositories.media.upload({ buffer: PNG, filename: `${name}.png`, mimeType: 'image/png', folder: 'menu', sizes: [{ name: 'thumb', width: 160 }] }, {}).catch(() => undefined);
  const row = await h.engine.models.Media.findOne({ filename: `${name}.png` }).lean();
  if (!row) throw new Error('the failed upload left no row');
  return row;
}

describe('failed-upload sweep', () => {
  it('marks a processing row past its timeout as an error with a reason, and leaves a fresh one', async () => {
    handle = await createTestEngine();
    const { Media } = handle.engine.models;
    const stuck = await Media.create({ filename: 'stuck.png', originalFilename: 'stuck.png', title: 's', mimeType: 'image/png', size: 1, url: 'u', hash: 'h-stuck', key: 'menu/stuck.png', status: 'processing', folder: 'menu', variants: [], metadata: {} });
    await Media.collection.updateOne({ _id: stuck._id }, { $set: { updatedAt: new Date(Date.now() - 2 * 3_600_000) } });
    const fresh = await Media.create({ filename: 'fresh.png', originalFilename: 'fresh.png', title: 'f', mimeType: 'image/png', size: 1, url: 'u', hash: 'h-fresh', key: 'menu/fresh.png', status: 'processing', folder: 'menu', variants: [], metadata: {} });
    const report = await handle.engine.repositories.media.sweepFailedUploads({ processingBefore: new Date(Date.now() - 3_600_000), failedBefore: new Date(0) });
    expect(report.stuckProcessing).toEqual({ found: 1, marked: 1 });
    const marked = await Media.findById(stuck._id).lean();
    expect(marked).toMatchObject({ status: 'error', errorMessage: 'Processing timed out', metadata: { failure: { reason: 'processing timed out' } } });
    expect((await Media.findById(fresh._id).lean())?.status).toBe('processing');
  });

  it('purges a failed upload past the retention with its row, and keeps one inside it', async () => {
    handle = await createTestEngine();
    const row = await failedUpload(handle, 'broken');
    expect(row).toMatchObject({ status: 'error', metadata: { failure: { reason: expect.stringContaining('variants') } } });
    const inside = await handle.engine.repositories.media.sweepFailedUploads({ processingBefore: new Date(0), failedBefore: new Date(Date.now() - 7 * DAY) });
    expect(inside.failed.found).toBe(0);
    const past = await handle.engine.repositories.media.sweepFailedUploads(later());
    expect(past.failed).toEqual({ found: 1, purged: 1, errors: 0 });
    expect(await handle.engine.models.Media.findById(row._id).lean()).toBeNull();
  });

  it('keeps a scan-quarantined upload and its file however old, and reports it', async () => {
    handle = await createTestEngine({ bridges: { scan: { scan: async () => ({ verdict: 'quarantine', reason: 'eicar signature' }) } } as never });
    const doc = await handle.engine.repositories.media.upload({ buffer: PNG, filename: 'virus.png', mimeType: 'image/png', folder: 'menu' }, {});
    expect(doc).toMatchObject({ status: 'error', metadata: { quarantine: { reason: 'eicar signature' } } });
    const report = await handle.engine.repositories.media.sweepFailedUploads(later());
    expect(report.failed.found).toBe(0);
    expect(report.quarantinedKept).toBe(1);
    expect(await handle.engine.models.Media.findById(doc._id).lean()).not.toBeNull();
    expect(handle.driver.getBuffer(doc.key)).toBeDefined();
  });

  it('keeps an error row with neither marker, counting it rather than guessing', async () => {
    handle = await createTestEngine();
    const { Media } = handle.engine.models;
    await Media.create({ filename: 'legacy.png', originalFilename: 'legacy.png', title: 'l', mimeType: 'image/png', size: 1, url: 'u', hash: 'h-legacy', key: 'menu/legacy.png', status: 'error', errorMessage: 'Quarantined: old reason', folder: 'menu', variants: [], metadata: {} });
    const report = await handle.engine.repositories.media.sweepFailedUploads(later());
    expect(report.unclassifiedKept).toBe(1);
    expect(await Media.countDocuments({ filename: 'legacy.png' })).toBe(1);
  });

  it('removes an unconfirmed presigned object past the retention, never a confirmed or a foreign one', async () => {
    handle = await createTestEngine();
    const repo = handle.engine.repositories.media;
    const orphan = await repo.getSignedUploadUrl('orphan.png', 'image/png', { folder: 'menu' });
    handle.driver.simulateExternalUpload(orphan.key, PNG, 'image/png');
    const kept = await repo.getSignedUploadUrl('kept.png', 'image/png', { folder: 'menu' });
    handle.driver.simulateExternalUpload(kept.key, PNG, 'image/png');
    await repo.confirmUpload({ key: kept.key, filename: 'kept.png', mimeType: 'image/png', size: PNG.length });
    handle.driver.simulateExternalUpload('notes/readme.txt', Buffer.from('not media'), 'text/plain');
    const report = await repo.sweepFailedUploads(later());
    expect(report.unconfirmed).toMatchObject({ supported: true, found: 1, purged: 1, errors: 0 });
    expect(handle.driver.getBuffer(orphan.key)).toBeUndefined();
    expect(handle.driver.getBuffer(kept.key)).toBeDefined();
    expect(handle.driver.getBuffer('notes/readme.txt')).toBeDefined();
  });

  it('a dry run reports every rule and changes nothing', async () => {
    handle = await createTestEngine();
    const row = await failedUpload(handle, 'dry');
    const orphan = await handle.engine.repositories.media.getSignedUploadUrl('dry-orphan.png', 'image/png', { folder: 'menu' });
    handle.driver.simulateExternalUpload(orphan.key, PNG, 'image/png');
    const report = await handle.engine.repositories.media.sweepFailedUploads({ ...later(), dryRun: true });
    expect(report).toMatchObject({ dryRun: true, failed: { found: 1, purged: 0 }, unconfirmed: { supported: true, found: 1, purged: 0 } });
    expect(await handle.engine.models.Media.findById(row._id).lean()).not.toBeNull();
    expect(handle.driver.getBuffer(orphan.key)).toBeDefined();
  });

  it('stops at its limit and leaves the rest for the next sweep', async () => {
    handle = await createTestEngine();
    for (const name of ['a', 'b', 'c']) await failedUpload(handle, name);
    const first = await handle.engine.repositories.media.sweepFailedUploads({ ...later(), limit: 2 });
    expect(first.failed.purged).toBe(2);
    const second = await handle.engine.repositories.media.sweepFailedUploads({ ...later(), limit: 2 });
    expect(second.failed.purged).toBe(1);
  });
});
