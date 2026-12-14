/**
 * GCSProvider against a local GCS endpoint (`tests/helpers/fake-gcs-server.ts`): injected auth,
 * public as an explicit choice, and stream uploads that resume a session from its committed offset.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { OAuth2Client } from '../helpers/google-auth.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GCSProvider } from '../../src/providers/gcs.provider.js';
import { type FakeGcs, startFakeGcs } from '../helpers/fake-gcs-server.js';

const constructed = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock('@google-cloud/storage', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@google-cloud/storage')>();
  class RecordingStorage extends mod.Storage {
    constructor(options?: ConstructorParameters<typeof mod.Storage>[0]) {
      super(options);
      constructed.push({ ...(options ?? {}) });
    }
  }
  return { ...mod, Storage: RecordingStorage };
});

const { Storage } = await import('@google-cloud/storage');

const BUCKET = 'lab-backups';
const TOKEN = 'ya29.injected-token';
const KiB = 1024;
const MiB = 1024 * KiB;

let fake: FakeGcs;
const savedEnv: Record<string, string | undefined> = {};
const POISONED_ENV: Record<string, string> = {
  // Any ADC or project discovery fails loudly: no key file, no metadata server, an empty gcloud config.
  GOOGLE_APPLICATION_CREDENTIALS: join(tmpdir(), 'media-kit-no-such-key.json'),
  METADATA_SERVER_DETECTION: 'none',
  CLOUDSDK_CONFIG: mkdtempSync(join(tmpdir(), 'media-kit-gcloud-')),
};
const UNSET_ENV = ['GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'gcloud_project', 'google_cloud_project', 'STORAGE_EMULATOR_HOST'];

beforeAll(async () => {
  fake = await startFakeGcs();
  for (const name of [...Object.keys(POISONED_ENV), ...UNSET_ENV]) savedEnv[name] = process.env[name];
  for (const [name, value] of Object.entries(POISONED_ENV)) process.env[name] = value;
  for (const name of UNSET_ENV) delete process.env[name];
});

afterAll(async () => {
  await fake.close();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(() => {
  fake.requests.length = 0;
  fake.objects.clear();
  fake.publicAccessPrevention.clear();
  fake.requireAuthorization = undefined;
});

afterEach(() => {
  constructed.length = 0;
});

/** An auth client minting its own token, as an impersonated or Workload Identity client does. */
function injectedAuthClient() {
  const authClient = new OAuth2Client();
  const refresh = vi.fn(async () => ({ access_token: TOKEN, expiry_date: Date.now() + 3_600_000 }));
  authClient.refreshHandler = refresh;
  authClient.projectId = 'lab-project';
  return { authClient, refresh };
}

function injectedStorage() {
  const { authClient } = injectedAuthClient();
  return new Storage({ apiEndpoint: fake.url, authClient, projectId: 'lab-project', useAuthWithCustomEndpoint: true });
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream as AsyncIterable<Buffer>) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** A single-shot source that counts how often it is read from the start. */
function oneShot(data: Buffer, piece = 64 * KiB) {
  const reads = { starts: 0 };
  async function* gen() {
    reads.starts += 1;
    for (let at = 0; at < data.length; at += piece) yield data.subarray(at, at + piece);
  }
  return { stream: Readable.from(gen()), reads };
}

const sessionPuts = () => fake.requests.filter((r) => r.method === 'PUT' && r.query.upload_id);
const dataPuts = () => sessionPuts().filter((r) => r.contentRange && !r.contentRange.startsWith('bytes */'));

describe('GCSProvider: injected auth (MK1)', () => {
  it('authClient: writes, reads, stats and deletes with no key file and no ADC; every API call carries its token', async () => {
    fake.requireAuthorization = `Bearer ${TOKEN}`;
    const { authClient, refresh } = injectedAuthClient();
    const gcs = new GCSProvider({ bucket: BUCKET, authClient, apiEndpoint: fake.url });

    const small = Buffer.from('h6 probe');
    await gcs.write('probe.txt', small, 'text/plain');
    const big = randomBytes(600 * KiB);
    await gcs.write('dump.archive.gz', Readable.from([big]), 'application/gzip', { resumable: true });

    expect(await readAll(await gcs.read('probe.txt'))).toEqual(small);
    expect(sha(await readAll(await gcs.read('dump.archive.gz')))).toBe(sha(big));
    expect((await gcs.stat('dump.archive.gz')).size).toBe(big.length);
    expect(await gcs.delete('probe.txt')).toBe(true);
    expect(fake.object(BUCKET, 'probe.txt')).toBeUndefined();

    // The token came from the injected client; the provider built a Storage around it and nothing else.
    expect(refresh).toHaveBeenCalled();
    expect(constructed).toHaveLength(1);
    expect(constructed[0]!.authClient).toBe(authClient);
    expect(constructed[0]).not.toHaveProperty('keyFilename');
    expect(constructed[0]).not.toHaveProperty('credentials');
    // Every call outside a session URI (which is its own capability) carried the injected token.
    const authenticated = fake.requests.filter((r) => !(r.method === 'PUT' && r.query.upload_id));
    expect(authenticated.length).toBeGreaterThan(5);
    for (const r of authenticated) expect(r.authorization, `${r.method} ${r.path}`).toBe(`Bearer ${TOKEN}`);
  });

  it('storage: used as given; the provider constructs no Storage of its own', async () => {
    const storage = injectedStorage();
    constructed.length = 0;
    const bucketSpy = vi.spyOn(storage, 'bucket');
    const gcs = new GCSProvider({ bucket: BUCKET, storage });

    await gcs.write('a.txt', Buffer.from('a'), 'text/plain');
    expect(await readAll(await gcs.read('a.txt'))).toEqual(Buffer.from('a'));
    expect(bucketSpy).toHaveBeenCalledWith(BUCKET);
    expect(constructed).toHaveLength(0);
  });

  it.each([
    ['authClient and storage together', () => ({ authClient: injectedAuthClient().authClient, storage: injectedStorage() })],
    ['authClient with keyFilename', () => ({ authClient: injectedAuthClient().authClient, keyFilename: '/k.json' })],
    [
      'authClient with credentials',
      () => ({ authClient: injectedAuthClient().authClient, credentials: { client_email: 'a@b', private_key: 'k' } }),
    ],
    ['storage with keyFilename', () => ({ storage: injectedStorage(), keyFilename: '/k.json' })],
    ['storage with projectId', () => ({ storage: injectedStorage(), projectId: 'p' })],
    ['storage with apiEndpoint', () => ({ storage: injectedStorage(), apiEndpoint: 'http://127.0.0.1:1' })],
  ])('refuses %s at construction', (_label, extra) => {
    expect(() => new GCSProvider({ bucket: BUCKET, ...extra() })).toThrow(
      expect.objectContaining({ code: 'media.storage.config_invalid' }),
    );
  });
});

describe('GCSProvider: public is an explicit choice (MK2)', () => {
  it('the default config on a public-access-prevention bucket uploads and never calls makePublic', async () => {
    fake.publicAccessPrevention.add(BUCKET);
    const gcs = new GCSProvider({ bucket: BUCKET, storage: injectedStorage() });

    await gcs.write('backups/a.gz', Buffer.from('dump'), 'application/gzip');
    await gcs.write('backups/b.gz', Readable.from([Buffer.from('dump')]), 'application/gzip');
    await gcs.copy('backups/a.gz', 'backups/c.gz');

    expect(fake.requests.filter((r) => r.path.endsWith('/acl'))).toHaveLength(0);
    expect(fake.object(BUCKET, 'backups/a.gz')?.publicRead).toBe(false);
    expect(fake.object(BUCKET, 'backups/b.gz')).toBeDefined();
    expect(fake.object(BUCKET, 'backups/c.gz')).toBeDefined();
  });

  it('makePublic: true on a public-access-prevention bucket fails cleanly and leaves no object; the next write fails before uploading', async () => {
    fake.publicAccessPrevention.add(BUCKET);
    const gcs = new GCSProvider({ bucket: BUCKET, storage: injectedStorage(), makePublic: true });

    await expect(gcs.write('img/a.png', Buffer.from('png'), 'image/png')).rejects.toMatchObject({
      code: 'media.storage.public_refused',
    });
    expect(fake.object(BUCKET, 'img/a.png')).toBeUndefined();

    const before = fake.requests.length;
    await expect(gcs.write('img/b.png', Buffer.from('png'), 'image/png')).rejects.toMatchObject({
      code: 'media.storage.public_refused',
    });
    expect(fake.requests.slice(before)).toHaveLength(0);
    expect(fake.object(BUCKET, 'img/b.png')).toBeUndefined();
  });

  it('makePublic: true on a public-access-prevention bucket: a copy is deleted when it cannot be made public', async () => {
    fake.publicAccessPrevention.add(BUCKET);
    const writer = new GCSProvider({ bucket: BUCKET, storage: injectedStorage() });
    await writer.write('src.png', Buffer.from('png'), 'image/png');
    const gcs = new GCSProvider({ bucket: BUCKET, storage: injectedStorage(), makePublic: true });

    await expect(gcs.copy('src.png', 'dst.png')).rejects.toMatchObject({ code: 'media.storage.public_refused' });
    expect(fake.object(BUCKET, 'dst.png')).toBeUndefined();
    expect(fake.object(BUCKET, 'src.png')).toBeDefined();
  });

  it('makePublic: true on an open bucket grants public read', async () => {
    const gcs = new GCSProvider({ bucket: BUCKET, storage: injectedStorage(), makePublic: true });
    await gcs.write('img/a.png', Buffer.from('png'), 'image/png');
    expect(fake.object(BUCKET, 'img/a.png')?.publicRead).toBe(true);
  });

  it("a write marked acl: 'private' is never made public, whatever the provider default", async () => {
    const gcs = new GCSProvider({ bucket: BUCKET, storage: injectedStorage(), makePublic: true });
    await gcs.write('private/a.pdf', Buffer.from('pdf'), 'application/pdf', { acl: 'private' });
    expect(fake.requests.filter((r) => r.path.endsWith('/acl'))).toHaveLength(0);
    expect(fake.object(BUCKET, 'private/a.pdf')?.publicRead).toBe(false);
  });
});

describe('GCSProvider: resumable stream uploads (MK3)', () => {
  const chunk = MiB; // 4 x 256 KiB

  it("'auto' uses a resumable session for a stream of unknown size, one request for a known small one", async () => {
    const gcs = new GCSProvider({ bucket: BUCKET, storage: injectedStorage() });

    await gcs.write('unknown.bin', Readable.from([randomBytes(10 * KiB)]), 'application/octet-stream');
    expect(fake.requests.some((r) => r.method === 'POST' && r.query.uploadType === 'resumable')).toBe(true);

    fake.requests.length = 0;
    await gcs.write('small.bin', Readable.from([randomBytes(10 * KiB)]), 'application/octet-stream', {
      size: 10 * KiB,
    });
    expect(fake.requests.some((r) => r.query.uploadType === 'resumable')).toBe(false);
    expect(fake.object(BUCKET, 'small.bin')?.data.length).toBe(10 * KiB);
  });

  it('a connection killed mid-chunk resumes the same session from the committed offset', async () => {
    const data = randomBytes(3 * MiB + 100 * KiB);
    const { stream, reads } = oneShot(data);
    const progress: number[] = [];
    const gcs = new GCSProvider({
      bucket: BUCKET,
      storage: injectedStorage(),
      resumableChunkSize: chunk,
      retry: { baseDelay: 1, maxDelay: 5 },
    });

    // The first data PUT goes through; the second is cut after 600 KiB with 512 KiB persisted.
    fake.killUploads(null, { afterBytes: 600 * KiB, commit: 512 * KiB });
    const result = await gcs.write('backups/big.archive.gz', stream, 'application/gzip', {
      onProgress: (n) => progress.push(n),
    });
    expect(result.size).toBe(data.length);

    const stored = fake.object(BUCKET, 'backups/big.archive.gz');
    expect(stored && sha(stored.data)).toBe(sha(data));
    expect(reads.starts).toBe(1);

    const committedAtKill = chunk + 512 * KiB;
    const starts = dataPuts().map((r) => Number(/^bytes (\d+)-/.exec(r.contentRange!)![1]));
    expect(starts.slice(0, 3)).toEqual([0, chunk, committedAtKill]);
    // Resumed, never restarted: no data PUT went back below what the server had committed.
    for (let i = 1; i < starts.length; i++) expect(starts[i]!).toBeGreaterThan(starts[i - 1]!);
    // One session, and the client asked where to resume before sending more.
    expect(new Set(sessionPuts().map((r) => r.query.upload_id)).size).toBe(1);
    expect(sessionPuts().some((r) => r.contentRange === 'bytes */*')).toBe(true);
    // Progress is server-committed bytes: it includes the offset of the cut and ends at the object size.
    expect(progress).toContain(committedAtKill);
    expect(progress.at(-1)).toBe(data.length);
    expect([...progress].sort((a, b) => a - b)).toEqual(progress);
  });

  it('retries exhausted (no progress): fails with the session and committed offset without re-reading the stream; the caller resumes from there', async () => {
    const data = randomBytes(2 * MiB + 1234);
    const { stream, reads } = oneShot(data);
    const gcs = new GCSProvider({
      bucket: BUCKET,
      storage: injectedStorage(),
      resumableChunkSize: chunk,
      retry: { maxRetries: 2, baseDelay: 1, maxDelay: 5 },
    });

    // A cut that commits 256 KiB is progress (the retry budget starts again); three cuts that commit
    // nothing exhaust maxRetries: 2.
    const stall = { afterBytes: 100 * KiB, commit: 0 };
    fake.killUploads({ afterBytes: 300 * KiB, commit: 256 * KiB }, stall, stall, stall);
    const failure = await gcs.write('backups/x.gz', stream, 'application/gzip').then(
      () => {
        throw new Error('expected the upload to fail');
      },
      (err: unknown) => err as { code?: string; resumable?: { uri: string; offset: number } },
    );
    expect(failure.code).toBe('media.storage.upload_interrupted');
    expect(failure.resumable?.offset).toBe(256 * KiB);
    expect(failure.resumable?.uri).toContain('upload_id=');
    expect(reads.starts).toBe(1);
    expect(fake.object(BUCKET, 'backups/x.gz')).toBeUndefined();

    // A caller with a re-openable source (a file) continues the session from the committed offset.
    const offset = failure.resumable!.offset;
    const rest = oneShot(data.subarray(offset));
    const result = await gcs.write('backups/x.gz', rest.stream, 'application/gzip', {
      resume: { uri: failure.resumable!.uri, offset },
    });
    expect(result.size).toBe(data.length);
    expect(sha(fake.object(BUCKET, 'backups/x.gz')!.data)).toBe(sha(data));
    expect(new Set(sessionPuts().map((r) => r.query.upload_id)).size).toBe(1);
  });

  it('an object whose MD5 differs from the bytes sent is deleted and the write fails', async () => {
    const gcs = new GCSProvider({ bucket: BUCKET, storage: injectedStorage() });
    fake.corruptNextSession = true;
    await expect(
      gcs.write('backups/corrupt.gz', Readable.from([randomBytes(40 * KiB)]), 'application/gzip', { resumable: true }),
    ).rejects.toMatchObject({ code: 'media.storage.integrity_mismatch' });
    expect(fake.object(BUCKET, 'backups/corrupt.gz')).toBeUndefined();
  });

  it('a resumable stream that cannot be made public is deleted', async () => {
    fake.publicAccessPrevention.add(BUCKET);
    const gcs = new GCSProvider({ bucket: BUCKET, storage: injectedStorage(), makePublic: true });
    await expect(
      gcs.write('img/stream.png', Readable.from([randomBytes(20 * KiB)]), 'image/png', { resumable: true }),
    ).rejects.toMatchObject({ code: 'media.storage.public_refused' });
    expect(fake.object(BUCKET, 'img/stream.png')).toBeUndefined();
  });

  it('sends 32 MiB chunks by default', async () => {
    const gcs = new GCSProvider({ bucket: BUCKET, storage: injectedStorage() });
    const data = randomBytes(32 * MiB + 5 * KiB);
    await gcs.write('backups/default-chunk.gz', oneShot(data, MiB).stream, 'application/gzip');
    expect(dataPuts().map((r) => r.contentRange)).toEqual([
      `bytes 0-${32 * MiB - 1}/*`,
      `bytes ${32 * MiB}-${data.length - 1}/${data.length}`,
    ]);
    expect(sha(fake.object(BUCKET, 'backups/default-chunk.gz')!.data)).toBe(sha(data));
  });

  it('refuses a chunk size that is not a multiple of 256 KiB', () => {
    expect(
      () => new GCSProvider({ bucket: BUCKET, storage: injectedStorage(), resumableChunkSize: 300 * KiB }),
    ).toThrow(expect.objectContaining({ code: 'media.storage.config_invalid' }));
  });
});
