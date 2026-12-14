import { describe, expect, it, vi } from 'vitest';
import { withUploadedImage } from '../helpers/live-upload.js';

describe('live upload fixture cleanup', () => {
  const image = { key: 'https://image.test/image\nhttps://delete.test/key', url: 'https://image.test/image', size: 5 };
  it('cleans up after a failed metadata read and preserves the failure', async () => {
    const provider = { write: vi.fn().mockResolvedValue(image), delete: vi.fn().mockResolvedValue(true) };
    const failed = new Error('CDN metadata unavailable');
    await expect(withUploadedImage(provider, 'stat.jpg', Buffer.from('image'), async () => { throw failed; })).rejects.toBe(failed);
    expect(provider.delete).toHaveBeenCalledExactlyOnceWith(image.key);
  });

  it('cleans up after a successful assertion', async () => {
    const provider = { write: vi.fn().mockResolvedValue(image), delete: vi.fn().mockResolvedValue(true) };
    await expect(withUploadedImage(provider, 'image.jpg', Buffer.from('image'), async uploaded => uploaded.size)).resolves.toBe(5);
    expect(provider.delete).toHaveBeenCalledExactlyOnceWith(image.key);
  });

  it('does not invent a delete key when the upload fails', async () => {
    const failed = new Error('upload refused');
    const provider = { write: vi.fn().mockRejectedValue(failed), delete: vi.fn().mockResolvedValue(true) };
    await expect(withUploadedImage(provider, 'image.jpg', Buffer.from('image'), async () => undefined)).rejects.toBe(failed);
    expect(provider.delete).not.toHaveBeenCalled();
  });
});
