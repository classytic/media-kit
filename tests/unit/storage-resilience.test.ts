/**
 * Storage outage (IMS load lab I2b, B6): the GCS client's own retry nested under the provider's turned one
 * `exists()` against a refusing endpoint into ~66 connections a second that never returned (measured before this
 * change: 7,931 connections in 120 s, no answer). Now: one bounded retry layer, a timeout per attempt, a deadline
 * per operation, a circuit breaker, and a typed 503 `media.storage.unavailable` with `retryAfter`.
 */
import { createServer, type Server, type Socket } from 'node:net';
import { OAuth2Client } from '../helpers/google-auth.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MEDIA_ERROR_CODES } from '../../src/errors.js';
import { GCSProvider } from '../../src/providers/gcs.provider.js';
import type { StorageDriver } from '../../src/types/storage.js';
import { withRetry } from '../../src/utils/retry.js';
import { CircuitBreaker, withStorageResilience } from '../../src/utils/storage-resilience.js';
import { type FakeGcs, startFakeGcs } from '../helpers/fake-gcs-server.js';

/** A TCP endpoint that counts connections and either drops each one (refusing storage) or never answers (hung). */
async function startDeadEndpoint(mode: 'refuse' | 'hang') {
  const sockets = new Set<Socket>();
  const state = { connections: 0 };
  const server: Server = createServer((socket) => {
    state.connections += 1;
    if (mode === 'refuse') socket.destroy();
    else sockets.add(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

function authClient() {
  const client = new OAuth2Client();
  client.refreshHandler = async () => ({ access_token: 'ya29.test', expiry_date: Date.now() + 3_600_000 });
  client.projectId = 'lab-project';
  return client;
}

const savedDetection = process.env.METADATA_SERVER_DETECTION;
beforeAll(() => {
  process.env.METADATA_SERVER_DETECTION = 'none';
});
afterAll(() => {
  if (savedDetection === undefined) delete process.env.METADATA_SERVER_DETECTION;
  else process.env.METADATA_SERVER_DETECTION = savedDetection;
});

describe('GCSProvider during a storage outage', () => {
  let endpoint: Awaited<ReturnType<typeof startDeadEndpoint>> | undefined;
  afterEach(async () => {
    await endpoint?.close();
    endpoint = undefined;
  });

  it('refusing storage: exists and stat end in a typed 503 within bounded attempts, then the breaker fails fast with no connection', async () => {
    endpoint = await startDeadEndpoint('refuse');
    const gcs = new GCSProvider({ bucket: 'b', authClient: authClient(), apiEndpoint: endpoint.url });

    const started = Date.now();
    for (const op of ['exists', 'stat'] as const) {
      await expect(gcs[op]('incidents/1/a.png')).rejects.toMatchObject({
        status: 503,
        code: MEDIA_ERROR_CODES.STORAGE_UNAVAILABLE,
        retryAfter: expect.any(Number),
      });
    }
    // exists: 4 attempts (1 + 3 retries), then the 5th failure (stat's first) opens the breaker.
    expect(endpoint.state.connections).toBe(5);
    expect(Date.now() - started).toBeLessThan(5_000);

    const before = endpoint.state.connections;
    const err = await gcs.delete('incidents/1/a.png').catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 503, code: MEDIA_ERROR_CODES.STORAGE_UNAVAILABLE });
    expect((err as { retryAfter: number }).retryAfter).toBeGreaterThanOrEqual(1);
    await expect(gcs.read('incidents/1/a.png')).rejects.toMatchObject({ code: MEDIA_ERROR_CODES.STORAGE_UNAVAILABLE });
    expect(endpoint.state.connections).toBe(before);
  });

  it('hung storage: an attempt times out and the operation ends inside its deadline with a typed 503', async () => {
    endpoint = await startDeadEndpoint('hang');
    const gcs = new GCSProvider({
      bucket: 'b',
      authClient: authClient(),
      apiEndpoint: endpoint.url,
      timeoutMs: 200,
      deadlineMs: 500,
    });
    const started = Date.now();
    await expect(gcs.stat('incidents/1/a.png')).rejects.toMatchObject({
      status: 503,
      code: MEDIA_ERROR_CODES.STORAGE_UNAVAILABLE,
    });
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(200);
    expect(took).toBeLessThan(1_500);
    expect(endpoint.state.connections).toBeLessThanOrEqual(3);
  });
});

describe('GCSProvider: answers from storage are not outages', () => {
  let fake: FakeGcs;
  beforeAll(async () => {
    fake = await startFakeGcs();
  });
  afterAll(async () => {
    await fake.close();
  });

  it('a missing object is still false / 404 and never opens the breaker', async () => {
    const gcs = new GCSProvider({
      bucket: 'b',
      authClient: authClient(),
      apiEndpoint: fake.url,
      circuitBreaker: { failureThreshold: 1 },
    });
    for (let i = 0; i < 3; i += 1) {
      expect(await gcs.exists('nope.png')).toBe(false);
      const err = await gcs.stat('nope.png').catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 404 });
      expect(await gcs.delete('nope.png')).toBe(false);
    }
    await gcs.write('yes.txt', Buffer.from('ok'), 'text/plain');
    expect((await gcs.stat('yes.txt')).size).toBe(2);
  });
});

describe('CircuitBreaker', () => {
  it('opens after the threshold, admits one probe after the cooldown, closes on its success and reopens on its failure', () => {
    let now = 0;
    const b = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1_000, now: () => now });
    expect(b.tryAcquire()).toBe(true);
    b.onFailure();
    expect(b.state).toBe('closed');
    b.onFailure();
    expect(b.state).toBe('open');
    expect(b.tryAcquire()).toBe(false);
    expect(b.retryAfterSeconds()).toBe(1);

    now = 1_000;
    expect(b.state).toBe('half-open');
    expect(b.tryAcquire()).toBe(true);
    expect(b.tryAcquire()).toBe(false); // one probe at a time
    b.onFailure();
    expect(b.state).toBe('open');

    now = 2_000;
    expect(b.tryAcquire()).toBe(true);
    b.onSuccess();
    expect(b.state).toBe('closed');
    expect(b.tryAcquire()).toBe(true);
  });
});

describe('withStorageResilience', () => {
  const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

  it('any driver: a transient failure becomes a typed 503, the breaker opens, read and write fail fast', async () => {
    const calls = { stat: 0, read: 0 };
    const driver = {
      name: 'stub',
      stat: async () => {
        calls.stat += 1;
        throw refused();
      },
      read: async () => {
        calls.read += 1;
        throw refused();
      },
    } as unknown as StorageDriver;
    const guarded = withStorageResilience(driver, { circuitBreaker: { failureThreshold: 2 } });

    for (let i = 0; i < 4; i += 1) {
      await expect(guarded.stat('k')).rejects.toMatchObject({
        status: 503,
        code: MEDIA_ERROR_CODES.STORAGE_UNAVAILABLE,
      });
    }
    expect(calls.stat).toBe(2); // the driver's own retries stay inside it; the breaker stopped the 3rd and 4th
    expect(() => guarded.read('k')).toThrow(expect.objectContaining({ code: MEDIA_ERROR_CODES.STORAGE_UNAVAILABLE }));
    expect(calls.read).toBe(0);
    expect(guarded.name).toBe('stub');
  });

  it('a non-transient refusal passes through unchanged', async () => {
    const driver = {
      name: 'stub',
      stat: async () => {
        throw Object.assign(new Error('not found'), { status: 404 });
      },
    } as unknown as StorageDriver;
    await expect(withStorageResilience(driver).stat('k')).rejects.toMatchObject({ status: 404, message: 'not found' });
  });
});

describe('withRetry jitter', () => {
  it("'full' waits a random delay between 0 and the exponential delay", async () => {
    const delays: number[] = [];
    let n = 0;
    await withRetry(
      async () => {
        n += 1;
        if (n < 4) throw refused();
        return 'ok';
      },
      { maxRetries: 3, baseDelay: 4, backoffMultiplier: 2, jitter: 'full', onRetry: (_e, _a, d) => delays.push(d) },
    );
    expect(delays).toHaveLength(3);
    delays.forEach((d, i) => {
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(4 * 2 ** i);
    });
  });
});

function refused() {
  return Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
}
