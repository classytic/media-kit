/**
 * `readImageSize` reads the pixel size from each format's header, with no decoder: real encodes of every
 * supported format at an odd size, and `null` for bytes it cannot read.
 */
import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { readImageSize } from '../../src/processing/image-size';

const encode = (format: 'png' | 'jpeg' | 'webp' | 'gif' | 'avif', width: number, height: number, lossless = false) =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 90 } } })
    .toFormat(format, format === 'webp' ? { lossless } : {})
    .toBuffer();

describe('readImageSize', () => {
  it.each([
    ['png', false],
    ['jpeg', false],
    ['webp', false],
    ['webp', true],
    ['gif', false],
    ['avif', false],
  ] as const)('reads %s (lossless %s) at 321x187', async (format, lossless) => {
    expect(readImageSize(await encode(format, 321, 187, lossless))).toEqual({ width: 321, height: 187 });
  });

  it('reads an extended (VP8X) WebP', async () => {
    const withAlpha = await sharp({ create: { width: 640, height: 9, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } }).webp().toBuffer();
    expect(readImageSize(withAlpha)).toEqual({ width: 640, height: 9 });
  });

  it('answers null for bytes it cannot read', () => {
    expect(readImageSize(Buffer.from('not an image at all, just text'))).toBeNull();
    expect(readImageSize(Buffer.alloc(0))).toBeNull();
    expect(readImageSize(Buffer.from([0xff, 0xd8, 0xff]))).toBeNull();
  });
});
