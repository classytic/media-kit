/** Live ImgBB assertions require MEDIA_KIT_LIVE_NETWORK=1 and IMGBB_API_KEY. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ImgbbProvider } from '../../src/providers/imgbb.provider.js';
import { withUploadedImage } from '../helpers/live-upload.js';

const API_KEY = process.env.IMGBB_API_KEY ?? '';
const SAMPLE_IMAGE = path.resolve('C:/Users/Siam/Downloads/8bitlesson.jpg');
if (!API_KEY) throw new Error('Live ImgBB tests require IMGBB_API_KEY with MEDIA_KIT_LIVE_NETWORK=1');

function makeProvider() {
  return new ImgbbProvider({ apiKey: API_KEY });
}

describe('ImgbbProvider (real API)', () => {
  it('write() uploads a file and returns a composite key + CDN URL', async () => {
    const provider = makeProvider();
    const buffer = await fs.readFile(SAMPLE_IMAGE);
    await withUploadedImage(provider, '8bitlesson.jpg', buffer, async result => {
      expect(result.key).toContain('\n');
      expect(result.url).toMatch(/^https?:\/\//);
      expect(result.size).toBeGreaterThan(0);
      const [displayUrl, deleteUrl] = result.key.split('\n');
      expect(displayUrl).toBeTruthy();
      expect(deleteUrl).toBeTruthy();
      expect(displayUrl).toMatch(/^https?:\/\//);
      expect(deleteUrl).toMatch(/^https?:\/\//);
      const publicUrl = provider.getPublicUrl(result.key);
      expect(publicUrl).toBe(displayUrl);
    });
  }, 30_000);

  it('exists() returns true for an uploaded file', async () => {
    const provider = makeProvider();
    const buffer = await fs.readFile(SAMPLE_IMAGE);
    await withUploadedImage(provider, '8bitlesson-exists.jpg', buffer, async result => {
      await new Promise(r => setTimeout(r, 1500));
      const existsBefore = await provider.exists(result.key);
      expect(existsBefore).toBe(true);
    });
  }, 30_000);

  it('stat() returns file metadata via HTTP HEAD', async () => {
    const provider = makeProvider();
    const buffer = await fs.readFile(SAMPLE_IMAGE);
    await withUploadedImage(provider, '8bitlesson-stat.jpg', buffer, async result => {
      await new Promise(r => setTimeout(r, 1000));
      const stat = await provider.stat(result.key);
      expect(stat.contentType).toBeTruthy();
      expect(typeof stat.size).toBe('number');
    });
  }, 30_000);

  it('delete() is idempotent and always returns true', async () => {
    const provider = makeProvider();
    const buffer = await fs.readFile(SAMPLE_IMAGE);
    await withUploadedImage(provider, '8bitlesson-del.jpg', buffer, async result => {
      const ok1 = await provider.delete(result.key);
      expect(ok1).toBe(true);
      const ok2 = await provider.delete(result.key);
      expect(ok2).toBe(true);
    });
  }, 30_000);

  it('read() streams the file from CDN', async () => {
    const provider = makeProvider();
    const buffer = await fs.readFile(SAMPLE_IMAGE);
    await withUploadedImage(provider, '8bitlesson-read.jpg', buffer, async result => {
      await new Promise(r => setTimeout(r, 2000));
      const stream = await provider.read(result.key);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBuffer));
      }
      const downloaded = Buffer.concat(chunks);
      expect(downloaded.length).toBeGreaterThan(0);
    });
  }, 30_000);
});
