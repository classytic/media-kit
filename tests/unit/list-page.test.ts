/**
 * `StorageDriver.listPage`: one page of objects (size, modified, etag, storage class) plus common
 * prefixes, for storage browsers. S3 with a faked `send`, GCS with a stubbed `bucket.getFiles`,
 * Local against a temp dir.
 */
import { S3Client } from '@aws-sdk/client-s3';
import type { Storage } from '@google-cloud/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GCSProvider } from '../../src/providers/gcs.provider.js';
import { LocalProvider } from '../../src/providers/local.provider.js';
import { S3Provider } from '../../src/providers/s3.provider.js';

const listInvalid = expect.objectContaining({ code: 'media.storage.list_invalid', status: 400 });

function fakeS3(responses: Array<Record<string, unknown> | Error>) {
  const client = new S3Client({
    region: 'auto',
    endpoint: 'http://127.0.0.1:1',
    credentials: { accessKeyId: 'k', secretAccessKey: 's' },
  });
  const inputs: Array<Record<string, unknown>> = [];
  const send = vi.spyOn(client, 'send').mockImplementation((async (command: { input: Record<string, unknown> }) => {
    inputs.push(command.input);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next ?? {};
  }) as never);
  return { client, send, inputs };
}

describe('S3Provider.listPage', () => {
  it('sends one ListObjectsV2 with Prefix, Delimiter, MaxKeys, ContinuationToken and maps the page', async () => {
    const modified = new Date('2026-12-01T10:00:00Z');
    const { client, send, inputs } = fakeS3([
      {
        Contents: [
          { Key: 'dumps/a.gz', Size: 1234, LastModified: modified, ETag: '"e1"', StorageClass: 'STANDARD_IA' },
          { Key: 'dumps/b.gz', Size: 0 },
        ],
        CommonPrefixes: [{ Prefix: 'dumps/2026/' }, { Prefix: 'dumps/2027/' }],
        IsTruncated: true,
        NextContinuationToken: 'tok-2',
      },
    ]);
    const s3 = new S3Provider({ bucket: 'backups', region: 'auto', client, retry: { baseDelay: 1, maxDelay: 1 } });

    const page = await s3.listPage('dumps/', { delimiter: '/', limit: 2, cursor: 'tok-1' });

    expect(send).toHaveBeenCalledTimes(1);
    expect(inputs[0]).toEqual({
      Bucket: 'backups',
      Prefix: 'dumps/',
      Delimiter: '/',
      MaxKeys: 2,
      ContinuationToken: 'tok-1',
    });
    expect(page).toEqual({
      objects: [
        { key: 'dumps/a.gz', size: 1234, lastModified: modified, etag: '"e1"', storageClass: 'STANDARD_IA' },
        { key: 'dumps/b.gz', size: 0 },
      ],
      prefixes: ['dumps/2026/', 'dumps/2027/'],
      cursor: 'tok-2',
    });
  });

  it('defaults to 100 per page, no delimiter or token, and no cursor on the last page', async () => {
    const { client, inputs } = fakeS3([{ Contents: [{ Key: 'x', Size: 1 }], IsTruncated: false }]);
    const s3 = new S3Provider({ bucket: 'b', region: 'auto', client });

    const page = await s3.listPage('');

    expect(inputs[0]).toEqual({ Bucket: 'b', Prefix: '', MaxKeys: 100 });
    expect(page).toEqual({ objects: [{ key: 'x', size: 1 }], prefixes: [] });
    expect(page).not.toHaveProperty('cursor');
  });

  it('retries a transient failure like list does', async () => {
    const transient = Object.assign(new Error('slow down'), { $metadata: { httpStatusCode: 503 } });
    const { client, send } = fakeS3([transient, { Contents: [], IsTruncated: false }]);
    const s3 = new S3Provider({ bucket: 'b', region: 'auto', client, retry: { baseDelay: 1, maxDelay: 1 } });

    expect(await s3.listPage('p/')).toEqual({ objects: [], prefixes: [] });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([0, 1001, 2.5, Number.NaN])('refuses limit %s before calling storage', async (limit) => {
    const { client, send } = fakeS3([]);
    const s3 = new S3Provider({ bucket: 'b', region: 'auto', client });
    await expect(s3.listPage('', { limit })).rejects.toEqual(listInvalid);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('GCSProvider.listPage', () => {
  function stubbedGcs(result: unknown[]) {
    const getFiles = vi.fn(async () => result);
    const storage = { bucket: () => ({ getFiles }) } as unknown as Storage;
    return { gcs: new GCSProvider({ bucket: 'b', storage }), getFiles };
  }

  it('asks for one page and maps files, prefixes and the next page token', async () => {
    const { gcs, getFiles } = stubbedGcs([
      [
        {
          name: 'dumps/a.gz',
          metadata: { size: '2048', updated: '2026-12-02T08:00:00.000Z', etag: 'CAE=', storageClass: 'NEARLINE' },
        },
        { name: 'dumps/b.gz', metadata: {} },
      ],
      { prefix: 'dumps/', pageToken: 'next-1' },
      { prefixes: ['dumps/2026/'] },
    ]);

    const page = await gcs.listPage('dumps/', { delimiter: '/', limit: 2, cursor: 'tok-0' });

    expect(getFiles).toHaveBeenCalledWith({
      prefix: 'dumps/',
      delimiter: '/',
      maxResults: 2,
      pageToken: 'tok-0',
      autoPaginate: false,
    });
    expect(page).toEqual({
      objects: [
        {
          key: 'dumps/a.gz',
          size: 2048,
          lastModified: new Date('2026-12-02T08:00:00.000Z'),
          etag: 'CAE=',
          storageClass: 'NEARLINE',
        },
        { key: 'dumps/b.gz', size: 0 },
      ],
      prefixes: ['dumps/2026/'],
      cursor: 'next-1',
    });
  });

  it('has no cursor on the last page (nextQuery null) and no prefixes without a delimiter', async () => {
    const { gcs, getFiles } = stubbedGcs([[], null, {}]);
    expect(await gcs.listPage('x/')).toEqual({ objects: [], prefixes: [] });
    expect(getFiles).toHaveBeenCalledWith({ prefix: 'x/', maxResults: 100, autoPaginate: false });
  });

  it('refuses an out-of-range limit', async () => {
    const { gcs, getFiles } = stubbedGcs([[], null, {}]);
    await expect(gcs.listPage('', { limit: 5000 })).rejects.toEqual(listInvalid);
    expect(getFiles).not.toHaveBeenCalled();
  });
});

describe('LocalProvider.listPage', () => {
  let dir: string;
  let local: LocalProvider;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mk-listpage-'));
    local = new LocalProvider({ basePath: dir, baseUrl: '/uploads' });
    await local.write('dumps/a.gz', Buffer.from('aaa'), 'application/gzip');
    await local.write('dumps/b.gz', Buffer.from('bbbbb'), 'application/gzip');
    await local.write('dumps/2026/c.gz', Buffer.from('c'), 'application/gzip');
    await local.write('dumps/2027/d.gz', Buffer.from('dd'), 'application/gzip');
    await local.write('dumpster.txt', Buffer.from('x'), 'text/plain');
    await local.write('other/e.txt', Buffer.from('e'), 'text/plain');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("with delimiter '/' lists one level: files with size and mtime, directories as prefixes", async () => {
    const page = await local.listPage('dumps/', { delimiter: '/' });

    expect(page.prefixes).toEqual(['dumps/2026/', 'dumps/2027/']);
    expect(page.objects.map((o) => [o.key, o.size])).toEqual([
      ['dumps/a.gz', 3],
      ['dumps/b.gz', 5],
    ]);
    expect(page.objects[0]?.lastModified).toBeInstanceOf(Date);
    expect(page.cursor).toBeUndefined();
  });

  it('matches a partial prefix like S3 (dump -> dumps/ and dumpster.txt)', async () => {
    const page = await local.listPage('dump', { delimiter: '/' });
    expect(page).toEqual({
      objects: [expect.objectContaining({ key: 'dumpster.txt', size: 1 })],
      prefixes: ['dumps/'],
    });
  });

  it('without a delimiter lists every file below, sorted, and no prefixes', async () => {
    const page = await local.listPage('dumps/');
    expect(page.prefixes).toEqual([]);
    expect(page.objects.map((o) => o.key)).toEqual(['dumps/2026/c.gz', 'dumps/2027/d.gz', 'dumps/a.gz', 'dumps/b.gz']);
  });

  it('pages through with the cursor until it is absent', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await local.listPage('', { limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...page.objects.map((o) => o.key));
      cursor = page.cursor;
      pages++;
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen).toEqual([
      'dumps/2026/c.gz',
      'dumps/2027/d.gz',
      'dumps/a.gz',
      'dumps/b.gz',
      'dumpster.txt',
      'other/e.txt',
    ]);
  });

  it('counts prefixes toward the page and resumes after a prefix cursor', async () => {
    const first = await local.listPage('dumps/', { delimiter: '/', limit: 3 });
    expect(first).toMatchObject({ prefixes: ['dumps/2026/', 'dumps/2027/'], cursor: 'dumps/a.gz' });
    expect(first.objects.map((o) => o.key)).toEqual(['dumps/a.gz']);

    const second = await local.listPage('dumps/', { delimiter: '/', limit: 3, cursor: first.cursor ?? '' });
    expect(second.prefixes).toEqual([]);
    expect(second.objects.map((o) => o.key)).toEqual(['dumps/b.gz']);
    expect(second.cursor).toBeUndefined();
  });

  it('returns an empty page for a missing directory', async () => {
    expect(await local.listPage('nope/', { delimiter: '/' })).toEqual({ objects: [], prefixes: [] });
  });

  it('refuses a prefix that escapes the base path', async () => {
    await expect(local.listPage('../', { delimiter: '/' })).rejects.toEqual(
      expect.objectContaining({ code: 'media.key.invalid' }),
    );
    await expect(local.listPage('dumps/../../x')).rejects.toEqual(
      expect.objectContaining({ code: 'media.key.invalid' }),
    );
  });

  it('refuses a bad limit and a delimiter other than /', async () => {
    await expect(local.listPage('', { limit: 0 })).rejects.toEqual(listInvalid);
    await expect(local.listPage('', { delimiter: '|' })).rejects.toEqual(listInvalid);
  });
});
