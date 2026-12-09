/**
 * confirmUpload during a storage outage: the driver's typed 503 `media.storage.unavailable` reaches the caller
 * (retry later), instead of being rewrapped as a generic "Cannot verify uploaded file metadata" failure.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MEDIA_ERROR_CODES } from '../../src/errors.js';
import { storageUnavailable } from '../../src/utils/storage-resilience.js';
import { createTestEngine, type TestEngineHandle, teardownTestMongo } from '../helpers/create-test-engine.js';

afterAll(async () => {
  await teardownTestMongo();
});

describe('confirmUpload when storage is unavailable', () => {
  let handle: TestEngineHandle;
  beforeEach(async () => {
    handle = await createTestEngine();
  });
  afterEach(async () => {
    await handle.cleanup();
  });

  it('a stat that fails with the typed 503 is surfaced as that 503 and nothing is registered', async () => {
    const repo = handle.engine.repositories.media;
    const presigned = await repo.getSignedUploadUrl('photo.png', 'image/png');
    handle.driver.simulateExternalUpload(presigned.key, Buffer.from('png-bytes'), 'image/png');
    handle.driver.stat = async () => {
      throw storageUnavailable({ provider: 'memory' }, 'stat', 'connect ECONNREFUSED', 7);
    };

    const err = await repo
      .confirmUpload({ key: presigned.key, filename: 'photo.png', mimeType: 'image/png', size: 9 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 503, code: MEDIA_ERROR_CODES.STORAGE_UNAVAILABLE, retryAfter: 7 });
    expect(await repo.isKeyRegistered(presigned.key)).toBe(false);
  });
});
