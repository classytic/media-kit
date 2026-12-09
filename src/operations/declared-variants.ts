/**
 * Client-made variants checked against the sizes their folder declares: exactly the declared names, each one's
 * longest edge read from its own bytes (never the client's claim) and equal to `min(maxEdge, primary's longest edge)`
 * within tolerance, and an image format whose bytes match its declared type. Any miss refuses the whole upload
 * (422 `media.variants.mismatch`). Pinned by `tests/unit/declared-variants.test.ts`.
 */
import { mediaError, MEDIA_ERROR_CODES } from '../errors.js';
import { readImageSize, sniffImageType, type ImageSize } from '../processing/image-size.js';

/** One size a folder declares, by longest edge. */
export interface DeclaredVariant {
  name: string;
  maxEdge: number;
}

/** A client-made variant's bytes as received (buffered) or read back from storage (direct). */
export interface VariantBytes {
  name: string;
  mimeType: string;
  /** The variant's leading bytes; the header is enough. */
  head: Buffer;
}

/** Edge tolerance: rounding in a browser resize, at least 2px or 1%. */
export const VARIANT_EDGE_TOLERANCE = { pixels: 2, ratio: 0.01 };

const ACCEPTED = new Set(['image/webp', 'image/avif', 'image/jpeg', 'image/png']);
const longest = (size: ImageSize) => Math.max(size.width, size.height);
const refuse = (message: string, meta: Record<string, unknown>) =>
  mediaError(422, MEDIA_ERROR_CODES.VARIANTS_MISMATCH, message, meta);

/**
 * Returns each variant's measured size, keyed by name. `primary` is the primary image's measured size; `null` when
 * unreadable, in which case a variant must reach exactly its `maxEdge` (or less, never more).
 */
export function assertDeclaredVariants(
  declared: readonly DeclaredVariant[],
  variants: readonly VariantBytes[],
  primary: ImageSize | null,
): Map<string, ImageSize> {
  const names = new Set(declared.map((d) => d.name));
  const given = variants.map((v) => v.name);
  const undeclared = given.filter((name) => !names.has(name));
  if (undeclared.length > 0)
    throw refuse(`Variants ${undeclared.join(', ')} are not declared for this folder.`, { undeclared });
  if (new Set(given).size !== given.length) throw refuse('A variant is sent twice.', { given });
  const missing = declared.filter((d) => !given.includes(d.name)).map((d) => d.name);
  if (missing.length > 0) throw refuse(`This folder needs the variants ${missing.join(', ')}.`, { missing });

  const measured = new Map<string, ImageSize>();
  for (const variant of variants) {
    const rule = declared.find((d) => d.name === variant.name) as DeclaredVariant;
    const type = variant.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
    const sniffed = sniffImageType(variant.head);
    if (!ACCEPTED.has(type) || sniffed !== type) {
      throw refuse(`Variant ${variant.name} must be WebP, AVIF, JPEG or PNG whose bytes match its type.`, {
        variant: variant.name,
        declared: type,
        sniffed,
      });
    }
    const size = readImageSize(variant.head);
    if (!size) throw refuse(`Variant ${variant.name} has no readable image size.`, { variant: variant.name });
    const target = primary ? Math.min(rule.maxEdge, longest(primary)) : rule.maxEdge;
    const slack = Math.max(VARIANT_EDGE_TOLERANCE.pixels, Math.ceil(target * VARIANT_EDGE_TOLERANCE.ratio));
    const edge = longest(size);
    const tooSmall = primary ? edge < target - slack : false;
    if (edge > target + slack || tooSmall) {
      throw refuse(`Variant ${variant.name} is ${size.width}x${size.height}; its longest edge must be ${target}px.`, {
        variant: variant.name,
        width: size.width,
        height: size.height,
        expectedEdge: target,
      });
    }
    measured.set(variant.name, size);
  }
  return measured;
}

/** The first `limit` bytes of a stored object (a header read, not the whole file). */
export async function readStoredHead(
  driver: { read(key: string, range?: { start: number; end: number }): Promise<NodeJS.ReadableStream> },
  key: string,
  limit = 256 * 1024,
): Promise<Buffer> {
  const stream = await driver.read(key, { start: 0, end: limit - 1 });
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream as AsyncIterable<Buffer | Uint8Array | string>) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    chunks.push(bytes);
    total += bytes.length;
    if (total >= limit) break;
  }
  (stream as { destroy?: () => void }).destroy?.();
  return Buffer.concat(chunks).subarray(0, limit);
}
