/**
 * Google Cloud Storage driver: retry, presigned and resumable uploads, streaming, range reads,
 * listing, copy/move. Objects are private unless `makePublic: true` (or a write's `acl: 'public-read'`).
 *
 * Auth, in order of preference: the runtime identity (ADC: Cloud Run, GCE, GKE Workload Identity)
 * with no auth fields; an injected `authClient` (impersonation, Workload Identity Federation,
 * downscoped tokens) or a ready `storage`; a key file or inline key last.
 *
 * @example
 * ```ts
 * import { GCSProvider } from '@classytic/media-kit/providers/gcs';
 *
 * // On Cloud Run / GCE / GKE: the attached service account, no key material.
 * const gcs = new GCSProvider({ bucket: 'my-bucket' });
 *
 * // Elsewhere, keyless: short-lived tokens for a service account you may impersonate.
 * import { GoogleAuth, Impersonated } from 'google-auth-library';
 * const authClient = new Impersonated({
 *   sourceClient: await new GoogleAuth().getClient(),
 *   targetPrincipal: 'media-writer@my-project.iam.gserviceaccount.com',
 *   targetScopes: ['https://www.googleapis.com/auth/devstorage.read_write'],
 * });
 * const impersonated = new GCSProvider({ bucket: 'my-bucket', projectId: 'my-project', authClient });
 * ```
 */

import type { Bucket, File, FileMetadata, Storage, StorageOptions } from '@google-cloud/storage';
import type {
  StorageDriver,
  StorageWriteOptions,
  WriteResult,
  FileStat,
  PresignedUploadResult,
  ResumableUploadSession,
  SignedReadOptions,
  ListPage,
  ListPageObject,
  ListPageOptions,
} from '../types/storage.js';
import { MEDIA_ERROR_CODES, mediaError } from '../errors.js';
import { isRetryableError, withRetry, type RetryOptions } from '../utils/retry';
import { resolveListPageLimit } from '../utils/list-page.js';
import {
  createStorageGuard,
  DEFAULT_STORAGE_DEADLINE_MS,
  DEFAULT_STORAGE_TIMEOUT_MS,
  type CircuitBreakerOptions,
  type StorageGuard,
} from '../utils/storage-resilience.js';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import { metadataFetch, uploadFetch } from './http.js';

export type { StorageDriver, WriteResult, FileStat } from '../types/storage.js';

const pipelineAsync = promisify(pipeline);

/** GCS persists a resumable upload in multiples of this; every non-final chunk is a multiple of it. */
export const GCS_RESUMABLE_QUANTUM = 256 * 1024;
/** `resumable: 'auto'` uses a session for a stream above this size, or of unknown size. */
export const DEFAULT_GCS_RESUMABLE_THRESHOLD = 8 * 1024 * 1024;
/** Bytes per resumable request (32 MiB): see `resumableChunkSize` for the memory / throughput trade-off. */
export const DEFAULT_GCS_RESUMABLE_CHUNK_SIZE = 32 * 1024 * 1024;

/** What `Storage` accepts as `authClient`: an `AuthClient` (OAuth2, Impersonated, external account, ...) or `GoogleAuth`. */
export type GCSAuthClient = NonNullable<StorageOptions['authClient']>;

export interface GCSProviderConfig {
  bucket: string;
  /** Project for the client this provider builds; omit when the identity or `authClient.projectId` carries it. */
  projectId?: string;
  /**
   * A ready auth client: impersonated, Workload Identity Federation, downscoped. The provider builds a
   * `Storage` around it and nothing else. Not with `storage`, `keyFilename` or `credentials`.
   */
  authClient?: GCSAuthClient;
  /** A ready `Storage`, used as given. Not with `authClient`, `projectId`, `apiEndpoint`, `keyFilename` or `credentials`. */
  storage?: Storage;
  /** A GCS-compatible endpoint (an emulator) for the client this provider builds. */
  apiEndpoint?: string;
  /** Service-account key file. Last resort: prefer the runtime identity or `authClient`. */
  keyFilename?: string;
  /** Inline service-account key. Last resort: prefer the runtime identity or `authClient`. */
  credentials?: {
    client_email: string;
    private_key: string;
  };
  /** Custom public URL (CDN) */
  publicUrl?: string;
  /**
   * Grant `allUsers` read on every written or copied object. Default `false`. A bucket that refuses
   * it (public access prevention, uniform access, no ACL permission) fails the write, the object is
   * deleted, and later writes fail before uploading.
   */
  makePublic?: boolean;
  /**
   * Retry configuration for transient failures, including each resumable request. This is the ONLY retry
   * layer: the `Storage` this provider builds has the library's own retry off (see `libraryRetry`). Delays use
   * full jitter unless `retry.jitter` says otherwise.
   */
  retry?: RetryOptions;
  /**
   * Per attempt of a metadata-sized call (stat, exists, delete, copy, list, session creation), in ms. Default
   * {@link DEFAULT_STORAGE_TIMEOUT_MS} (5 s). `0` turns it off. Body transfers have no attempt timeout.
   */
  timeoutMs?: number;
  /** Per metadata-sized operation across its retries, in ms. Default {@link DEFAULT_STORAGE_DEADLINE_MS} (12 s). */
  deadlineMs?: number;
  /**
   * After `failureThreshold` (default 5) consecutive failed attempts (network, timeout, 408/429/5xx) every call
   * fails fast with 503 `media.storage.unavailable` for `cooldownMs` (default 30 s), then one probe is let
   * through. `false` turns it off.
   */
  circuitBreaker?: CircuitBreakerOptions | false;
  /**
   * Keep `@google-cloud/storage`'s own retry on in the client this provider builds. Default `false`: nested
   * under this provider's retry it multiplied attempts, and against a refusing endpoint one `exists()` opened
   * about 66 connections a second without returning for minutes. A `storage` you pass keeps its own settings.
   */
  libraryRetry?: boolean;
  /** Stream bodies: `'auto'` (default) resumes above `resumableThreshold` or when the size is unknown. */
  resumable?: boolean | 'auto';
  /** Bytes above which `'auto'` uses a resumable session. Default {@link DEFAULT_GCS_RESUMABLE_THRESHOLD}. */
  resumableThreshold?: number;
  /**
   * Bytes per resumable request, a multiple of 256 KiB. Default {@link DEFAULT_GCS_RESUMABLE_CHUNK_SIZE} (32 MiB).
   * Each chunk waits for its response before the next is sent, and each upload holds one chunk in
   * memory, so N concurrent resumable uploads hold up to N x chunk size. Bigger chunks cost memory and
   * gain throughput on high-latency links; smaller chunks resend less after a failure. Example, a
   * 64 MB stream from Dhaka to us-central1: 8 MiB chunks 2.0 MB/s, 32 MiB 4.2 MB/s, one simple
   * request 3.6 MB/s; 133 MB took 69 s at 8 MiB and 33 s at 32 MiB.
   */
  resumableChunkSize?: number;
}

export interface GCSWriteOptions extends StorageWriteOptions {
  /** The stream's length when known: decides `'auto'` and lets the last request state the total. */
  size?: number;
  /** Bytes the server has accepted so far (resumable: committed bytes), called as they grow. */
  onProgress?: (bytesWritten: number) => void;
  /** Overrides the provider's `resumable` for this write. */
  resumable?: boolean | 'auto';
  /**
   * Continue a session a failed write reported (`resumeStateOf(err)`): `data` must start at `offset`.
   * Stream bodies only.
   */
  resume?: GCSResumeState;
}

/** Where an interrupted resumable upload can continue. The URI is a capability: anyone holding it can write the object. */
export interface GCSResumeState {
  uri: string;
  offset: number;
}

/** The session a `media.storage.upload_interrupted` error left open, or `undefined` when it cannot be continued. */
export function resumeStateOf(err: unknown): GCSResumeState | undefined {
  return (err as { resumable?: GCSResumeState } | null)?.resumable;
}

const configError = (message: string) =>
  mediaError(500, MEDIA_ERROR_CODES.STORAGE_CONFIG_INVALID, `GCSProvider: ${message}`);

function validateConfig(config: GCSProviderConfig): void {
  const set = (v: unknown) => v !== undefined && v !== null;
  if (set(config.authClient) && set(config.storage)) {
    throw configError('pass authClient or storage, not both');
  }
  const injected = set(config.authClient) ? 'authClient' : set(config.storage) ? 'storage' : undefined;
  if (injected) {
    for (const field of ['keyFilename', 'credentials'] as const) {
      if (set(config[field])) throw configError(`${field} cannot be combined with ${injected}`);
    }
  }
  if (set(config.storage)) {
    for (const field of ['projectId', 'apiEndpoint'] as const) {
      if (set(config[field]))
        throw configError(`${field} configures a client the provider builds; set it on the storage you pass`);
    }
  }
  const chunk = config.resumableChunkSize;
  if (chunk !== undefined && !(Number.isSafeInteger(chunk) && chunk > 0 && chunk % GCS_RESUMABLE_QUANTUM === 0)) {
    throw configError(`resumableChunkSize must be a positive multiple of ${GCS_RESUMABLE_QUANTUM} bytes`);
  }
  const threshold = config.resumableThreshold;
  if (threshold !== undefined && !(Number.isSafeInteger(threshold) && threshold >= 0)) {
    throw configError('resumableThreshold must be a non-negative integer');
  }
}

function statusOf(err: unknown): number | undefined {
  const e = err as { code?: unknown; status?: unknown; response?: { status?: unknown } } | null;
  for (const v of [e?.code, e?.status, e?.response?.status]) if (typeof v === 'number') return v;
  return undefined;
}

/** A failed resumable request worth asking the session about: network loss, timeout, 408/429/5xx. */
function isTransientUploadFailure(err: unknown): boolean {
  if (err instanceof TypeError) return true; // fetch() rejects with TypeError on a lost connection
  const e = err as Error & { cause?: unknown };
  return isRetryableError(e) || (e?.cause instanceof Error && isRetryableError(e.cause));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type SessionStatus = { done: true } | { done: false; committed: number };

export class GCSProvider implements StorageDriver {
  readonly name = 'gcs';
  private storage: Storage | null = null;
  private bucketInstance: Bucket | null = null;
  private config: GCSProviderConfig;
  /** Set once the bucket refuses a public grant; later public writes fail before uploading. */
  private publicRefusal: string | null = null;
  /** Timeout, deadline, retries and circuit breaker of every metadata-sized call. */
  private readonly guard: StorageGuard;

  constructor(config: GCSProviderConfig) {
    validateConfig(config);
    this.config = { makePublic: false, ...config };
    this.guard = createStorageGuard({
      label: { provider: 'gcs', bucket: config.bucket },
      retry: { jitter: 'full', ...this.getRetryOptions() },
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(config.deadlineMs !== undefined ? { deadlineMs: config.deadlineMs } : {}),
      ...(config.circuitBreaker !== undefined ? { circuitBreaker: config.circuitBreaker } : {}),
    });
  }

  private async getStorage(): Promise<Bucket> {
    if (this.bucketInstance) return this.bucketInstance;
    if (this.config.storage) {
      this.storage = this.config.storage;
    } else {
      let StorageCtor: typeof Storage;
      try {
        ({ Storage: StorageCtor } = await import('@google-cloud/storage'));
      } catch {
        throw new Error(
          '@google-cloud/storage is required for GCSProvider. Install it with: npm install @google-cloud/storage',
        );
      }
      const { projectId, apiEndpoint, authClient, keyFilename, credentials } = this.config;
      const explicitAuth = Boolean(authClient || keyFilename || credentials);
      this.storage = new StorageCtor({
        ...(projectId ? { projectId } : {}),
        ...(apiEndpoint ? { apiEndpoint, useAuthWithCustomEndpoint: explicitAuth } : {}),
        ...(authClient ? { authClient } : {}),
        ...(keyFilename ? { keyFilename } : {}),
        ...(credentials ? { credentials } : {}),
        // One retry layer: this provider's (bounded, jittered, behind the breaker).
        retryOptions: { autoRetry: this.config.libraryRetry === true },
      });
    }
    this.bucketInstance = this.storage.bucket(this.config.bucket);
    return this.bucketInstance;
  }

  private getRetryOptions(): RetryOptions {
    return {
      maxRetries: 3,
      baseDelay: 100,
      maxDelay: 5000,
      backoffMultiplier: 2,
      ...this.config.retry,
    };
  }

  getPublicUrl(key: string): string {
    return this.config.publicUrl
      ? `${this.config.publicUrl}/${key}`
      : `https://storage.googleapis.com/${this.config.bucket}/${key}`;
  }

  private extractKey(keyOrUrl: string): string {
    if (keyOrUrl.startsWith('http')) {
      const gcsMatch = keyOrUrl.match(/storage\.googleapis\.com\/[^/]+\/(.+)$/);
      if (gcsMatch) return decodeURIComponent(gcsMatch[1]!);

      if (this.config.publicUrl && keyOrUrl.startsWith(this.config.publicUrl)) {
        return decodeURIComponent(keyOrUrl.replace(`${this.config.publicUrl}/`, ''));
      }
    }

    return keyOrUrl;
  }

  /** Whether this write is made public: a write's `acl` wins over the provider's `makePublic`. */
  private publicFor(options?: StorageWriteOptions): boolean {
    const acl = options?.acl;
    if (acl === 'authenticated-read') {
      throw configError("acl 'authenticated-read' has no GCS equivalent here; use 'private' and signed URLs");
    }
    const wantsPublic = acl === 'private' ? false : acl === 'public-read' ? true : this.config.makePublic === true;
    if (wantsPublic && this.publicRefusal) {
      throw mediaError(500, MEDIA_ERROR_CODES.STORAGE_PUBLIC_REFUSED, this.publicRefusal, {
        bucket: this.config.bucket,
      });
    }
    return wantsPublic;
  }

  /** Grant public read, or delete the object and fail: a write that asked for public never leaves a private orphan. */
  private async publish(file: File, key: string): Promise<void> {
    try {
      await withRetry(() => file.makePublic(), this.getRetryOptions());
      return;
    } catch (err) {
      const status = statusOf(err);
      const reason = `GCS bucket '${this.config.bucket}' refused a public grant (${status ?? 'error'}: ${(err as Error)?.message ?? err})`;
      if (status === 400 || status === 403 || status === 412) this.publicRefusal = reason;
      let deleted = true;
      try {
        await withRetry(() => file.delete({ ignoreNotFound: true }), this.getRetryOptions());
      } catch {
        deleted = false;
      }
      throw mediaError(
        500,
        MEDIA_ERROR_CODES.STORAGE_PUBLIC_REFUSED,
        `${reason}; the object '${key}' ${deleted ? 'was deleted' : 'could NOT be deleted and is left private'}`,
        { bucket: this.config.bucket, key, status, deleted },
      );
    }
  }

  /**
   * Write a Buffer (retried whole: it is re-readable) or a stream (single-shot: a simple upload, or a
   * resumable session that resends only bytes the server has not committed).
   */
  async write(
    key: string,
    data: Buffer | NodeJS.ReadableStream,
    contentType: string,
    options?: GCSWriteOptions,
  ): Promise<WriteResult> {
    const makePublic = this.publicFor(options);
    const bucket = await this.getStorage();
    const file = bucket.file(key);
    const onProgress = options?.onProgress;

    if (Buffer.isBuffer(data)) {
      if (options?.resume) throw configError('resume continues a stream; a Buffer is written whole');
      await this.guard.run(
        'write',
        () =>
          file.save(data, {
            metadata: { contentType },
            ...(onProgress ? { onUploadProgress: (e: { bytesWritten: number }) => onProgress(e.bytesWritten) } : {}),
          }),
        { timeout: false },
      );
    } else if (this.useResumable(options)) {
      this.guard.assertAvailable('write');
      const md5 = await this.uploadResumable(file, key, data, contentType, options);
      if (md5) await this.verifyMd5(file, key, md5);
    } else {
      this.guard.assertAvailable('write');
      const writable = file.createWriteStream({ metadata: { contentType }, resumable: false });
      if (onProgress) writable.on('progress', (e: { bytesWritten: number }) => onProgress(e.bytesWritten));
      await pipelineAsync(data, writable);
    }

    if (makePublic) await this.publish(file, key);

    const fileStat = await this.stat(key);

    return {
      key,
      url: this.getPublicUrl(key),
      size: fileStat.size,
    };
  }

  private useResumable(options?: GCSWriteOptions): boolean {
    if (options?.resume) return true;
    const mode = options?.resumable ?? this.config.resumable ?? 'auto';
    if (mode !== 'auto') return mode;
    const threshold = this.config.resumableThreshold ?? DEFAULT_GCS_RESUMABLE_THRESHOLD;
    return options?.size === undefined || options.size > threshold;
  }

  /** The stored object's MD5 against the bytes sent (the library checks its own uploads the same way); a mismatch is deleted. */
  private async verifyMd5(file: File, key: string, md5: string): Promise<void> {
    const [metadata] = await this.guard.run('stat', () => file.getMetadata());
    if (!metadata.md5Hash || metadata.md5Hash === md5) return; // composite objects carry no MD5
    await withRetry(() => file.delete({ ignoreNotFound: true }), this.getRetryOptions()).catch(() => undefined);
    throw mediaError(
      502,
      MEDIA_ERROR_CODES.STORAGE_INTEGRITY_MISMATCH,
      `GCS object '${key}' does not match the bytes sent (MD5); it was deleted`,
      { bucket: this.config.bucket, key },
    );
  }

  /** `PUT bytes *\/*` on a session: committed bytes, or done. */
  private async querySession(uri: string): Promise<SessionStatus> {
    const res = await metadataFetch(uri, { method: 'PUT', headers: { 'Content-Range': 'bytes */*' } });
    await res.arrayBuffer();
    if (res.status === 200 || res.status === 201) return { done: true };
    if (res.status === 308) return { done: false, committed: committedOf(res) };
    throw Object.assign(new Error(`GCS resumable status query answered ${res.status}`), { status: res.status });
  }

  /**
   * One resumable session, `resumableChunkSize` bytes per request. After a lost or transient request
   * it asks the session for its committed offset and continues from there with the bytes it still
   * holds; it never rewinds the source. Past `retry.maxRetries` failures without progress, or when
   * the server needs bytes this upload no longer holds, it fails with the session's resume state.
   * Returns the base64 MD5 of the whole object, or `undefined` for a `resume` (it never saw the prefix).
   */
  private async uploadResumable(
    file: File,
    key: string,
    data: NodeJS.ReadableStream,
    contentType: string,
    options?: GCSWriteOptions,
  ): Promise<string | undefined> {
    const retry = this.getRetryOptions();
    const maxRetries = retry.maxRetries ?? 3;
    const chunkSize = this.config.resumableChunkSize ?? DEFAULT_GCS_RESUMABLE_CHUNK_SIZE;
    const onProgress = options?.onProgress;

    let uri: string;
    let committed: number;
    if (options?.resume) {
      ({ uri, offset: committed } = options.resume);
      if (!Number.isSafeInteger(committed) || committed < 0)
        throw configError('resume.offset must be a non-negative integer');
      const status = await this.querySession(uri);
      if (status.done) throw configError(`the resumable session for '${key}' is already complete`);
      if (status.committed !== committed) {
        throw configError(
          `the session has ${status.committed} bytes committed; the stream must start there, not at ${committed}`,
        );
      }
    } else {
      // Nothing is read from the source before the session exists, so creating it is safe to retry.
      [uri] = await this.guard.run('write', () => file.createResumableUpload({ metadata: { contentType } }));
      committed = 0;
    }

    const interrupted = (reason: string, resumable: boolean, status?: number) => {
      const err = mediaError(
        503,
        MEDIA_ERROR_CODES.STORAGE_UPLOAD_INTERRUPTED,
        `GCS resumable upload of '${key}' stopped at ${committed} committed bytes: ${reason}`,
        { bucket: this.config.bucket, key, committedOffset: committed, ...(status ? { status } : {}) },
      );
      // Not in `meta`: the session URI is a write capability and must not reach a log line.
      if (resumable) Object.defineProperty(err, 'resumable', { value: { uri, offset: committed }, enumerable: false });
      return err;
    };

    const source = (data as AsyncIterable<Buffer | Uint8Array | string>)[Symbol.asyncIterator]();
    let held = Buffer.alloc(0); // source bytes from `committed` on, not yet committed by the server
    let ended = false;
    const md5 = options?.resume ? undefined : createHash('md5');
    const digest = () => md5?.digest('base64');
    const fill = async (want: number) => {
      const pieces: Buffer[] = [held];
      let bytes = held.length;
      while (!ended && bytes < want) {
        const next = await source.next();
        if (next.done) {
          ended = true;
          break;
        }
        const piece = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        md5?.update(piece);
        pieces.push(piece);
        bytes += piece.length;
      }
      if (pieces.length > 1) held = Buffer.concat(pieces, bytes);
    };

    /** Move `committed` to the server's offset, dropping what it has; refuse an offset outside what was sent. */
    const advanceTo = (offset: number, sentUpTo: number): boolean => {
      if (offset < committed) {
        throw interrupted(
          `the server reports ${offset} bytes, behind the ${committed} it had confirmed; the stream cannot be rewound`,
          true,
        );
      }
      if (offset > sentUpTo)
        throw interrupted(`the server reports ${offset} bytes, more than the ${sentUpTo} sent`, false);
      if (offset === committed) return false;
      held = held.subarray(offset - committed);
      committed = offset;
      onProgress?.(committed);
      return true;
    };

    let failures = 0;
    let needStatus = false;
    let sentUpTo = committed;
    const fail = async (reason: string, status?: number) => {
      failures += 1;
      if (failures > maxRetries) {
        // Report the offset the server holds, so a caller resumes exactly there.
        const last = await this.querySession(uri).catch(() => undefined);
        if (last && !last.done && last.committed > committed && last.committed <= sentUpTo) {
          held = held.subarray(last.committed - committed);
          committed = last.committed;
        }
        throw interrupted(`${reason} (after ${maxRetries} retries without progress)`, true, status);
      }
      const delay = Math.min(
        (retry.baseDelay ?? 100) * (retry.backoffMultiplier ?? 2) ** (failures - 1),
        retry.maxDelay ?? 5000,
      );
      await sleep(delay);
      needStatus = true;
    };

    try {
      for (;;) {
        if (needStatus) {
          let status: SessionStatus;
          try {
            status = await this.querySession(uri);
          } catch (err) {
            const code = statusOf(err);
            if (code === 404 || code === 410) throw interrupted('the session expired or was cancelled', false, code);
            if (!isTransientUploadFailure(err)) throw interrupted((err as Error).message, true, code);
            await fail(`status query failed: ${(err as Error).message}`, code);
            continue;
          }
          needStatus = false;
          if (status.done) {
            if (!ended || sentUpTo - committed !== held.length)
              throw interrupted('the session finished before the stream ended', false);
            committed = sentUpTo;
            onProgress?.(committed);
            return digest();
          }
          if (advanceTo(status.committed, sentUpTo)) failures = 0;
        }

        await fill(chunkSize + 1);
        const final = ended && held.length <= chunkSize;
        const length = final ? held.length : chunkSize;
        const end = committed + length;
        const range = length === 0 ? `bytes */${committed}` : `bytes ${committed}-${end - 1}/${final ? end : '*'}`;
        sentUpTo = end;

        let res: Response;
        try {
          res = await uploadFetch(uri, {
            method: 'PUT',
            headers: { 'Content-Range': range },
            ...(length > 0 ? { body: held.subarray(0, length) } : {}),
          });
          if (res.status !== 308) await res.arrayBuffer().catch(() => undefined);
        } catch (err) {
          if (!isTransientUploadFailure(err)) throw interrupted((err as Error).message, true);
          await fail(`request failed: ${(err as Error).message}`);
          continue;
        }

        if (res.status === 200 || res.status === 201) {
          if (!final) throw interrupted('the server finished the object before the last chunk', false);
          held = held.subarray(length);
          committed = end;
          onProgress?.(committed);
          return digest();
        }
        if (res.status === 308) {
          if (advanceTo(committedOf(res), end)) failures = 0;
          else await fail('the server committed nothing from the request');
          continue;
        }
        if (res.status === 404 || res.status === 410)
          throw interrupted('the session expired or was cancelled', false, res.status);
        if (res.status === 408 || res.status === 429 || res.status >= 500) {
          await fail(`the server answered ${res.status}`, res.status);
          continue;
        }
        throw interrupted(`the server answered ${res.status}`, true, res.status);
      }
    } catch (err) {
      // Release the source (a Readable is destroyed): nothing will read the rest of it.
      await source.return?.().catch(() => undefined);
      throw err;
    }
  }

  /**
   * Read a file as a stream. Supports optional byte-range for partial reads.
   */
  async read(key: string, range?: { start: number; end: number }): Promise<NodeJS.ReadableStream> {
    const bucket = await this.getStorage();
    const actualKey = this.extractKey(key);
    const file = bucket.file(actualKey);
    this.guard.assertAvailable('read');

    if (range) {
      return file.createReadStream({ start: range.start, end: range.end });
    }

    return file.createReadStream();
  }

  /**
   * Delete file from GCS (returns false if not found instead of throwing)
   */
  async delete(key: string): Promise<boolean> {
    const bucket = await this.getStorage();
    const actualKey = this.extractKey(key);
    const file = bucket.file(actualKey);

    try {
      await this.guard.run('delete', () => file.delete());
      return true;
    } catch (err: unknown) {
      const e = err as { code?: unknown; errors?: Array<{ reason?: string }> };
      if (e?.code === 404 || e?.errors?.[0]?.reason === 'notFound') {
        return false;
      }
      throw err;
    }
  }

  /**
   * Check if file exists
   */
  async exists(key: string): Promise<boolean> {
    const bucket = await this.getStorage();
    const actualKey = this.extractKey(key);
    const file = bucket.file(actualKey);

    const result = await this.guard.run<[boolean]>('exists', () => file.exists());
    return result[0];
  }

  /**
   * Get file metadata without downloading
   */
  async stat(key: string): Promise<FileStat> {
    const bucket = await this.getStorage();
    const actualKey = this.extractKey(key);
    const file = bucket.file(actualKey);

    const result = await this.guard.run('stat', () => file.getMetadata());
    const metadata: FileMetadata = result[0];

    return {
      size: parseInt(String(metadata.size ?? '0'), 10) || 0,
      contentType: metadata.contentType || 'application/octet-stream',
      lastModified: metadata.updated ? new Date(metadata.updated) : undefined,
      etag: metadata.etag,
      metadata: metadata.metadata as Record<string, string> | undefined,
    };
  }

  /**
   * List files under a prefix (async generator for memory efficiency)
   */
  async *list(prefix: string): AsyncIterable<string> {
    const bucket = await this.getStorage();
    const [files] = await this.guard.run('list', () => bucket.getFiles({ prefix }));

    for (const file of files) {
      yield file.name;
    }
  }

  /**
   * One `objects.list` page: objects with size, updated, etag and storage class from the listing
   * itself (no per-object metadata call), plus common prefixes when a delimiter is given.
   */
  async listPage(prefix: string, options?: ListPageOptions): Promise<ListPage> {
    const limit = resolveListPageLimit(options);
    const bucket = await this.getStorage();
    const [files, nextQuery, apiResponse] = await this.guard.run('list', () =>
      bucket.getFiles({
        prefix,
        maxResults: limit,
        autoPaginate: false,
        ...(options?.delimiter ? { delimiter: options.delimiter } : {}),
        ...(options?.cursor ? { pageToken: options.cursor } : {}),
      }),
    );

    const objects: ListPageObject[] = files.map((file) => {
      const metadata: FileMetadata = file.metadata ?? {};
      return {
        key: file.name,
        size: parseInt(String(metadata.size ?? '0'), 10) || 0,
        ...(metadata.updated ? { lastModified: new Date(metadata.updated) } : {}),
        ...(metadata.etag ? { etag: metadata.etag } : {}),
        ...(metadata.storageClass ? { storageClass: metadata.storageClass } : {}),
      };
    });
    const rawPrefixes = (apiResponse as { prefixes?: unknown } | undefined)?.prefixes;
    const prefixes = Array.isArray(rawPrefixes) ? rawPrefixes.filter((p): p is string => typeof p === 'string') : [];
    const cursor = (nextQuery as { pageToken?: string } | null | undefined)?.pageToken;

    return cursor ? { objects, prefixes, cursor } : { objects, prefixes };
  }

  /**
   * Copy a file within the bucket. With `makePublic`, a copy the bucket will not make public is deleted.
   */
  async copy(source: string, destination: string): Promise<WriteResult> {
    const makePublic = this.publicFor();
    const bucket = await this.getStorage();
    const actualSource = this.extractKey(source);
    const actualDest = this.extractKey(destination);

    const sourceFile = bucket.file(actualSource);
    const destFile = bucket.file(actualDest);

    await this.guard.run('copy', () => sourceFile.copy(destFile));

    if (makePublic) await this.publish(destFile, actualDest);

    const fileStat = await this.stat(actualDest);

    return {
      key: actualDest,
      url: this.getPublicUrl(actualDest),
      size: fileStat.size,
    };
  }

  /**
   * Move a file to a new location (copy + delete)
   */
  async move(source: string, destination: string): Promise<WriteResult> {
    const result = await this.copy(source, destination);
    await this.delete(source);
    return result;
  }

  /**
   * Get a temporary signed URL for reading a private file
   */
  async getSignedUrl(key: string, expiresIn = 3600): Promise<string> {
    const bucket = await this.getStorage();
    const actualKey = this.extractKey(key);
    const file = bucket.file(actualKey);

    const [url] = await file.getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: Date.now() + expiresIn * 1000,
    });

    return url;
  }

  /**
   * Signed read URL with pinned response headers (V4 `response-content-type` /
   * `response-content-disposition` query params, covered by the signature).
   */
  async getSignedReadUrl(key: string, expiresIn: number, options: SignedReadOptions): Promise<string> {
    const bucket = await this.getStorage();
    const file = bucket.file(this.extractKey(key));
    const [url] = await file.getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: Date.now() + expiresIn * 1000,
      ...(options.responseType ? { responseType: options.responseType } : {}),
      ...(options.responseDisposition ? { responseDisposition: options.responseDisposition } : {}),
    });
    return url;
  }

  /**
   * Get a presigned URL for direct client-side uploads (PUT)
   */
  async getSignedUploadUrl(key: string, contentType: string, expiresIn = 3600): Promise<PresignedUploadResult> {
    const bucket = await this.getStorage();
    const actualKey = this.extractKey(key);
    const file = bucket.file(actualKey);

    const [uploadUrl] = await file.getSignedUrl({
      version: 'v4',
      action: 'write',
      expires: Date.now() + expiresIn * 1000,
      contentType,
    });

    return {
      uploadUrl,
      key: actualKey,
      publicUrl: this.getPublicUrl(actualKey),
      expiresIn,
      headers: { 'Content-Type': contentType },
    };
  }
  // ============================================
  // RESUMABLE UPLOAD (chunked, resume-after-failure)
  // ============================================

  /**
   * Create a resumable upload session.
   * Returns a session URI — client sends chunks to this URI with Content-Range headers.
   *
   * Client chunk protocol:
   *   PUT [sessionUri]
   *   Content-Range: bytes 0-262143/1048576
   *   [chunk data]
   *   → 308 Resume Incomplete (more chunks needed)
   *   → 200/201 (upload complete on final chunk)
   */
  async createResumableUpload(
    key: string,
    contentType: string,
    options?: { size?: number },
  ): Promise<ResumableUploadSession> {
    const bucket = await this.getStorage();
    const actualKey = this.extractKey(key);
    const file = bucket.file(actualKey);

    const [uploadUrl] = await file.createResumableUpload({
      metadata: { contentType },
      ...(options?.size && { contentLength: options.size }),
    });

    return {
      uploadUrl,
      key: actualKey,
      publicUrl: this.getPublicUrl(actualKey),
      minChunkSize: GCS_RESUMABLE_QUANTUM,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
    };
  }

  /**
   * Abort a resumable upload session.
   * Sends DELETE to the session URI to cancel and clean up.
   */
  async abortResumableUpload(sessionUri: string): Promise<void> {
    try {
      await metadataFetch(sessionUri, { method: 'DELETE' });
    } catch {
      // Session may already be expired/completed — ignore
    }
  }

  /**
   * Query resumable upload status — how many bytes GCS has received.
   * Useful for resume-after-failure: start next chunk at uploadedBytes offset.
   * Returns -1 for uploadedBytes if upload is already complete.
   */
  async getResumableUploadStatus(sessionUri: string): Promise<{ uploadedBytes: number }> {
    try {
      const response = await metadataFetch(sessionUri, {
        method: 'PUT',
        headers: {
          'Content-Length': '0',
          'Content-Range': 'bytes */*',
        },
      });

      if (response.status === 308) {
        return { uploadedBytes: committedOf(response) };
      }

      if (response.status === 200 || response.status === 201) {
        // Upload already complete
        return { uploadedBytes: -1 };
      }

      return { uploadedBytes: 0 };
    } catch {
      return { uploadedBytes: 0 };
    }
  }
}

/** A 308's committed byte count: `Range: bytes=0-N` means N + 1; no Range means none. */
function committedOf(res: Response): number {
  const match = res.headers.get('range')?.match(/bytes=(\d+)-(\d+)/);
  return match ? parseInt(match[2]!, 10) + 1 : 0;
}
