/**
 * Pixel dimensions read from an image's header bytes (PNG, JPEG, GIF, WebP, AVIF), with no decoder. A
 * client-made variant is checked against these, never against the size the client claims. `null` for a format or
 * header this cannot read. Pinned by `tests/unit/image-size.test.ts`.
 */
export interface ImageSize {
  width: number;
  height: number;
}

const ascii = (buffer: Buffer, start: number, text: string): boolean =>
  buffer.length >= start + text.length && buffer.toString('latin1', start, start + text.length) === text;

function png(buffer: Buffer): ImageSize | null {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47 || !ascii(buffer, 12, 'IHDR')) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function gif(buffer: Buffer): ImageSize | null {
  if (buffer.length < 10 || !ascii(buffer, 0, 'GIF8')) return null;
  return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
}

function jpeg(buffer: Buffer): ImageSize | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1] as number;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = buffer.readUInt16BE(offset + 2);
    // Start-of-frame markers carry the size; C4 (huffman), C8 (reserved) and CC (arithmetic) do not.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

function webp(buffer: Buffer): ImageSize | null {
  if (buffer.length < 30 || !ascii(buffer, 0, 'RIFF') || !ascii(buffer, 8, 'WEBP')) return null;
  if (ascii(buffer, 12, 'VP8 '))
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  if (ascii(buffer, 12, 'VP8L')) {
    const [b0, b1, b2, b3] = [buffer[21], buffer[22], buffer[23], buffer[24]] as number[];
    return { width: 1 + (b0! | ((b1! & 0x3f) << 8)), height: 1 + ((b1! >> 6) | (b2! << 2) | ((b3! & 0x0f) << 10)) };
  }
  if (ascii(buffer, 12, 'VP8X')) return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  return null;
}

/** AVIF/HEIF: the largest `ispe` (image spatial extent) property, which is the primary image's, not a thumbnail's. */
function avif(buffer: Buffer): ImageSize | null {
  if (!ascii(buffer, 4, 'ftyp')) return null;
  const brand = buffer.toString('latin1', 8, 12);
  if (brand !== 'avif' && brand !== 'avis' && brand !== 'mif1') return null;
  let best: ImageSize | null = null;
  for (
    let at = buffer.indexOf('ispe', 0, 'latin1');
    at !== -1 && at + 16 <= buffer.length;
    at = buffer.indexOf('ispe', at + 4, 'latin1')
  ) {
    const size = { width: buffer.readUInt32BE(at + 8), height: buffer.readUInt32BE(at + 12) };
    if (!best || size.width * size.height > best.width * best.height) best = size;
  }
  return best;
}

/** The image type the bytes are, from their signature; `null` for anything else. */
export function sniffImageType(
  buffer: Buffer,
): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'image/avif' | null {
  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (ascii(buffer, 0, 'RIFF') && ascii(buffer, 8, 'WEBP')) return 'image/webp';
  if (ascii(buffer, 0, 'GIF8')) return 'image/gif';
  if (ascii(buffer, 4, 'ftyp') && ['avif', 'avis'].includes(buffer.toString('latin1', 8, 12))) return 'image/avif';
  return null;
}

export function readImageSize(buffer: Buffer): ImageSize | null {
  const size = png(buffer) ?? jpeg(buffer) ?? webp(buffer) ?? gif(buffer) ?? avif(buffer);
  return size && size.width > 0 && size.height > 0 ? size : null;
}
