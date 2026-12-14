/**
 * S3Provider stream writes: a stream of unknown length (a database dump) is written part by part. Before, it went
 * to one PutObject with no length, which the SDK refuses ("x-amz-decoded-content-length" undefined; seen against
 * Cloudflare R2 on 2026-12-11).
 */
import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { MIN_S3_PART_SIZE, S3Provider } from '../../src/providers/s3.provider.js';

const MiB = 1024 * 1024;

function recordingClient({ failPart }: { failPart?: number } = {}) {
  const client = new S3Client({
    region: 'auto',
    endpoint: 'http://127.0.0.1:1',
    credentials: { accessKeyId: 'x', secretAccessKey: 'y' },
  });
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  vi.spyOn(client, 'send').mockImplementation((async (command: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }) => {
    const name = command.constructor.name;
    calls.push({ name, input: command.input });
    if (name === 'CreateMultipartUploadCommand') return { UploadId: 'up-1' };
    if (name === 'UploadPartCommand') {
      if (command.input.PartNumber === failPart)
        throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
      return { ETag: `"etag-${command.input.PartNumber}"` };
    }
    return {};
  }) as never);
  return { client, calls };
}

/** A stream of `bytes` in 64 KiB chunks, length unknown to the reader. */
const stream = (bytes: number) =>
  Readable.from(
    (function* () {
      for (let left = bytes; left > 0; left -= 65536) yield Buffer.alloc(Math.min(65536, left), 7);
    })(),
  );

describe('S3Provider: stream writes of unknown length', () => {
  it('a long stream becomes a multipart upload of full parts plus the rest, and reports its size', async () => {
    const { client, calls } = recordingClient();
    const s3 = new S3Provider({ bucket: 'b', region: 'auto', client, partSize: MIN_S3_PART_SIZE });
    const r = await s3.write('dump.gz', stream(12 * MiB), 'application/gzip');

    expect(calls.map((c) => c.name)).toEqual([
      'CreateMultipartUploadCommand',
      'UploadPartCommand',
      'UploadPartCommand',
      'UploadPartCommand',
      'CompleteMultipartUploadCommand',
    ]);
    expect(calls.filter((c) => c.name === 'UploadPartCommand').map((c) => (c.input.Body as Buffer).length)).toEqual([
      5 * MiB,
      5 * MiB,
      2 * MiB,
    ]);
    expect(calls[0].input).toMatchObject({ Bucket: 'b', Key: 'dump.gz', ContentType: 'application/gzip' });
    expect(calls.at(-1)?.input).toMatchObject({
      UploadId: 'up-1',
      MultipartUpload: {
        Parts: [
          { PartNumber: 1, ETag: '"etag-1"' },
          { PartNumber: 2, ETag: '"etag-2"' },
          { PartNumber: 3, ETag: '"etag-3"' },
        ],
      },
    });
    expect(r.size).toBe(12 * MiB);
  });

  it('a stream shorter than one part is one PutObject of a Buffer (its length known), no stat', async () => {
    const { client, calls } = recordingClient();
    const r = await new S3Provider({ bucket: 'b', region: 'auto', client }).write(
      'small.gz',
      stream(300_000),
      'application/gzip',
    );
    expect(calls.map((c) => c.name)).toEqual(['PutObjectCommand']);
    expect(Buffer.isBuffer(calls[0].input.Body) && (calls[0].input.Body as Buffer).length).toBe(300_000);
    expect(r.size).toBe(300_000);
  });

  it('a failed part aborts the upload: no partial object, the error is thrown', async () => {
    const { client, calls } = recordingClient({ failPart: 2 });
    const s3 = new S3Provider({ bucket: 'b', region: 'auto', client, partSize: MIN_S3_PART_SIZE });
    await expect(s3.write('x.gz', stream(11 * MiB), 'application/gzip')).rejects.toThrow('AccessDenied');
    expect(calls.at(-1)).toMatchObject({
      name: 'AbortMultipartUploadCommand',
      input: { UploadId: 'up-1', Key: 'x.gz' },
    });
    expect(calls.some((c) => c.name === 'CompleteMultipartUploadCommand')).toBe(false);
  });

  it('refuses a part size under the S3 minimum', () => {
    expect(() => new S3Provider({ bucket: 'b', region: 'auto', partSize: MiB })).toThrow(
      expect.objectContaining({ code: 'media.storage.config_invalid' }),
    );
  });
});
