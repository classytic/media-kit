/**
 * Magic-byte content sniffing (strict-profile validation).
 */

import { describe, it, expect } from 'vitest';
import { sniffContentKind, detectContentMismatch, detectDangerousMismatch } from '../../src/utils/content-sniff';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP')]);
const PDF = Buffer.from('%PDF-1.7\n...');
const HTML = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const SVG_WS = Buffer.from('\n  \t<svg onload="alert(1)"></svg>');

describe('sniffContentKind', () => {
  it('detects common binary signatures', () => {
    expect(sniffContentKind(PNG)).toBe('png');
    expect(sniffContentKind(JPEG)).toBe('jpeg');
    expect(sniffContentKind(WEBP)).toBe('webp');
    expect(sniffContentKind(PDF)).toBe('pdf');
  });

  it('detects active-content text shapes (even with leading whitespace/BOM)', () => {
    expect(sniffContentKind(HTML)).toBe('html');
    expect(sniffContentKind(SVG)).toBe('svg');
    expect(sniffContentKind(SVG_WS)).toBe('svg');
  });

  it('returns unknown for unrecognized bytes (never a false reject)', () => {
    expect(sniffContentKind(Buffer.from([0x00, 0x01, 0x02, 0x99]))).toBe('unknown');
    expect(sniffContentKind(Buffer.from(''))).toBe('unknown');
  });
});

describe('detectDangerousMismatch', () => {
  it('REJECTS HTML declared as an image (stored-XSS vector)', () => {
    expect(detectDangerousMismatch(HTML, 'image/png')).toMatch(/HTML/);
  });

  it('REJECTS SVG declared as a raster image', () => {
    expect(detectDangerousMismatch(SVG, 'image/jpeg')).toMatch(/SVG/);
  });

  it('REJECTS HTML declared as SVG', () => {
    expect(detectDangerousMismatch(HTML, 'image/svg+xml')).toMatch(/HTML, not SVG/);
  });

  it('ALLOWS a real SVG declared as image/svg+xml', () => {
    expect(detectDangerousMismatch(SVG, 'image/svg+xml')).toBeNull();
  });

  it('ALLOWS matching binary content', () => {
    expect(detectDangerousMismatch(PNG, 'image/png')).toBeNull();
    expect(detectDangerousMismatch(WEBP, 'image/webp')).toBeNull();
  });

  it('ALLOWS HTML declared as text/html (not an inert binary type)', () => {
    expect(detectDangerousMismatch(HTML, 'text/html')).toBeNull();
  });

  it('does not reject content it cannot recognize', () => {
    expect(detectDangerousMismatch(Buffer.from([0, 1, 2, 3, 4]), 'image/png')).toBeNull();
  });
});

describe('detectContentMismatch (bytes must confirm a signed declared type)', () => {
  const TEXT = Buffer.from('just some notes, not an image\n');
  const ftyp = (major: string, ...compat: string[]) => {
    const size = 16 + compat.length * 4;
    const head = Buffer.alloc(8);
    head.writeUInt32BE(size, 0);
    head.write('ftyp', 4, 'latin1');
    return Buffer.concat([
      head,
      Buffer.from(major, 'latin1'),
      Buffer.alloc(4),
      ...compat.map((b) => Buffer.from(b, 'latin1')),
    ]);
  };

  it('refuses a text file declared as an image or a PDF', () => {
    for (const declared of ['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'application/pdf']) {
      expect(detectContentMismatch(TEXT, declared), declared).toMatch(/not a .* file/);
    }
  });

  it('refuses one image format declared as another', () => {
    expect(detectContentMismatch(JPEG, 'image/png')).toMatch(/content is JPEG/);
    expect(detectContentMismatch(PNG, 'image/webp')).toMatch(/content is PNG/);
  });

  it('accepts bytes that confirm the declaration, aliases and parameters included', () => {
    expect(detectContentMismatch(PNG, 'image/png')).toBeNull();
    expect(detectContentMismatch(JPEG, 'image/jpg')).toBeNull();
    expect(detectContentMismatch(JPEG, 'IMAGE/JPEG; charset=binary')).toBeNull();
    expect(detectContentMismatch(WEBP, 'image/webp')).toBeNull();
    expect(detectContentMismatch(PDF, 'application/pdf')).toBeNull();
    expect(detectContentMismatch(ftyp('avif', 'mif1', 'miaf'), 'image/avif')).toBeNull();
    expect(detectContentMismatch(ftyp('mif1', 'avif'), 'image/avif')).toBeNull();
  });

  it('tells AVIF and HEIC from MP4 by the ftyp brands', () => {
    expect(sniffContentKind(ftyp('avif'))).toBe('avif');
    expect(sniffContentKind(ftyp('heic', 'mif1'))).toBe('heic');
    expect(sniffContentKind(ftyp('isom', 'mp41'))).toBe('mp4');
    expect(detectContentMismatch(ftyp('isom'), 'image/avif')).toMatch(/content is MP4/);
  });

  it('keeps only the active-content check for a type with no signature', () => {
    expect(detectContentMismatch(TEXT, 'text/plain')).toBeNull();
    expect(detectContentMismatch(TEXT, 'text/csv')).toBeNull();
    expect(detectContentMismatch(HTML, 'image/png')).toMatch(/stored-XSS/);
  });
});
