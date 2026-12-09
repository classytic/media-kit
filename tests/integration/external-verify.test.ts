/** `registerExternal({ verify })` checks a link's content type once and refuses one outside `accept`. */
import { describe, it, expect, afterAll, beforeEach, afterEach } from 'vitest';
import type { HttpError } from '@classytic/repo-core/errors';
import { createTestEngine, teardownTestMongo, type TestEngineHandle } from '../helpers/create-test-engine.js';

const probe = { calls: [] as string[], types: new Map<string, string>() };
const external = {
  probe: async (url: string) => {
    probe.calls.push(url);
    return { mimeType: probe.types.get(url) ?? 'text/html' };
  },
};

const IMAGE = 'https://cdn.example.com/salon/front.jpg';
const PAGE = 'https://www.facebook.com/rupa.beauty/photos';

afterAll(async () => { await teardownTestMongo(); });

describe('registerExternal — verify', () => {
  let handle: TestEngineHandle;
  beforeEach(async () => {
    probe.calls.length = 0;
    probe.types.set(IMAGE, 'image/jpeg');
    handle = await createTestEngine({ external });
  });
  afterEach(async () => { await handle.cleanup(); });

  it('records the checked content type and keeps no bytes', async () => {
    const media = await handle.engine.repositories.media.registerExternal({ url: IMAGE, verify: { accept: 'image/*' } });
    expect(probe.calls).toEqual([IMAGE]);
    expect(media).toMatchObject({ url: IMAGE, mimeType: 'image/jpeg', status: 'ready', size: 0 });
  });

  it('refuses a link that is not an image', async () => {
    const error = await handle.engine.repositories.media.registerExternal({ url: PAGE, verify: { accept: 'image/*' } }).catch((e: HttpError) => e);
    expect(error).toMatchObject({ status: 400, code: 'media.external.not_accepted' });
    expect(await handle.engine.models.Media.countDocuments({ url: PAGE })).toBe(0);
  });

  it('checks nothing without verify', async () => {
    await handle.engine.repositories.media.registerExternal({ url: PAGE });
    expect(probe.calls).toEqual([]);
  });
});
