/**
 * AWS S3 Storage Driver
 *
 * Implements the StorageDriver interface for AWS S3 and S3-compatible
 * services (MinIO, Cloudflare R2, DigitalOcean Spaces, etc.)
 *
 * @example
 * ```ts
 * import { S3Provider } from '@classytic/media-kit/providers/s3';
 *
 * // The SDK's default credential chain (instance role, web identity, SSO, env): no keys in config.
 * const s3 = new S3Provider({ bucket: 'my-bucket', region: 'us-east-1' });
 *
 * // A client you built (custom credential provider, R2 endpoint): used as given.
 * const r2 = new S3Provider({ bucket: 'backups', region: 'auto', endpoint, client: new S3Client({ ... }) });
 * ```
 */

import type { S3Client, GetObjectCommandInput, PutObjectCommandInput } from '@aws-sdk/client-s3';
import type {
  StorageDriver,
  StorageWriteOptions,
  WriteResult,
  FileStat,
  PresignedUploadResult,
  SignedPartResult,
  CompletedPart,
  SignedReadOptions,
  ListPage,
  ListPageObject,
  ListPageOptions,
} from '../types/storage.js';
import { MEDIA_ERROR_CODES, mediaError } from '../errors.js';
import { withRetry, type RetryOptions } from '../utils/retry';
import { resolveListPageLimit } from '../utils/list-page.js';

export type { StorageDriver, StorageWriteOptions, WriteResult, FileStat } from '../types/storage.js';

/**
 * S3 Provider Configuration
 */
export interface S3ProviderConfig {
  /** S3 bucket name */
  bucket: string;
  /** AWS region */
  region: string;
  /**
   * A ready client (web identity, SSO, a custom credential provider), used as given: the provider
   * builds none. Not with `credentials` or `forcePathStyle`, which configure a client it builds;
   * `region` and `endpoint` still form public URLs.
   */
  client?: S3Client;
  /** Static keys. Omit to use the SDK's default credential chain (instance role, web identity, env). */
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
  };
  /** Custom endpoint (for S3-compatible services like MinIO, R2) */
  endpoint?: string;
  /** Custom public URL (CDN) */
  publicUrl?: string;
  /**
   * ACL for uploaded files. Unset (default): no ACL, objects are private unless a bucket policy says
   * otherwise. `'public-read'` is set in the same request as the write, so a bucket that refuses
   * ACLs refuses the write and no object is left.
   */
  acl?: 'private' | 'public-read' | 'authenticated-read';
  /** Force path style (for S3-compatible services) */
  forcePathStyle?: boolean;
  /**
   * Part size for stream writes (bytes, default 8 MiB, at least 5 MiB: the S3 minimum). A stream is read one part at a
   * time: one that ends inside the first part is one PutObject, a longer one a multipart upload. Each upload holds
   * one part in memory.
   */
  partSize?: number;
}

/** Default and minimum part size of a stream write (S3 refuses parts under 5 MiB, the last one excepted). */
export const DEFAULT_S3_PART_SIZE = 8 * 1024 * 1024;
export const MIN_S3_PART_SIZE = 5 * 1024 * 1024;

/**
 * AWS S3 Storage Driver
 */
export class S3Provider implements StorageDriver {
  readonly exactUploadSize = true;
  readonly name = 's3';
  private client: S3Client | null = null;
  private config: S3ProviderConfig;
  private sdkAvailable = false;
  private initError: Error | null = null;

  constructor(config: S3ProviderConfig) {
    if (config.client) {
      for (const field of ['credentials', 'forcePathStyle'] as const) {
        if (config[field] !== undefined) {
          throw mediaError(
            500,
            MEDIA_ERROR_CODES.STORAGE_CONFIG_INVALID,
            `S3Provider: ${field} configures a client the provider builds; set it on the client you pass`,
          );
        }
      }
      this.client = config.client;
      this.sdkAvailable = true;
    }
    if (config.partSize !== undefined && !(Number.isInteger(config.partSize) && config.partSize >= MIN_S3_PART_SIZE)) {
      throw mediaError(
        500,
        MEDIA_ERROR_CODES.STORAGE_CONFIG_INVALID,
        `S3Provider: partSize must be an integer >= ${MIN_S3_PART_SIZE} (5 MiB)`,
      );
    }
    this.config = {
      acl: undefined,
      ...config,
    };
    // Don't initialize immediately - let it fail gracefully on first use
  }

  private async initClient(): Promise<void> {
    if (this.sdkAvailable) return;
    if (this.initError) throw this.initError;

    // Lazy load AWS SDK to keep it optional
    try {
      const { S3Client } = await import('@aws-sdk/client-s3');

      this.client = new S3Client({
        region: this.config.region,
        credentials: this.config.credentials,
        endpoint: this.config.endpoint,
        forcePathStyle: this.config.forcePathStyle,
      });

      this.sdkAvailable = true;
    } catch {
      this.initError = new Error(
        '@aws-sdk/client-s3 is required for S3Provider. Install it with: npm install @aws-sdk/client-s3',
      );
      throw this.initError;
    }
  }

  private async getClient(): Promise<S3Client> {
    if (!this.client) {
      await this.initClient();
    }
    return this.client!;
  }

  /**
   * Get retry options for S3 operations
   */
  private getRetryOptions(): RetryOptions {
    return {
      maxRetries: 3,
      baseDelay: 100,
      maxDelay: 5000,
      backoffMultiplier: 2,
    };
  }

  /**
   * Write data to S3 with automatic retry on transient failures.
   * Accepts Buffer or ReadableStream. The key is provided by the caller.
   *
   * A Buffer is one PutObject, retried (it is re-readable). A stream is read
   * one part at a time (`partSize`, default 8 MiB), so its length need not be
   * known: a stream that ends inside the first part becomes one PutObject of
   * that Buffer; a longer one a multipart upload whose parts are Buffers, each
   * retried on its own; any failure aborts the upload (no partial object).
   * The source stream is never re-read.
   *
   * `options.acl` sets a per-object ACL (e.g. 'private' for
   * `visibility: 'private'` uploads), overriding the provider-level `acl`
   * config for this write only. Note: buckets with Object Ownership
   * "Bucket owner enforced" reject ACLs entirely — leave both unset and use
   * a private bucket + bucket policy instead (recommended).
   */
  async write(
    key: string,
    data: Buffer | NodeJS.ReadableStream,
    contentType: string,
    options?: StorageWriteOptions,
  ): Promise<WriteResult> {
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();

    const effectiveAcl = options?.acl ?? this.config.acl;
    const put = (body: Buffer) =>
      withRetry(
        () =>
          client.send(
            new PutObjectCommand({
              Bucket: this.config.bucket,
              Key: key,
              Body: body as PutObjectCommandInput['Body'],
              ContentType: contentType,
              ...(effectiveAcl && { ACL: effectiveAcl }),
            }),
          ),
        this.getRetryOptions(),
      );

    // A stream of unknown length cannot be one PutObject (the SDK needs its length for the signature and
    // checksum): it goes one part at a time.
    let size: number;
    if (Buffer.isBuffer(data)) {
      await put(data);
      size = data.length;
    } else {
      size = await this.writeStream(key, data, contentType, effectiveAcl, put);
    }

    return {
      key,
      url: this.getPublicUrl(key),
      size,
      metadata: { bucket: this.config.bucket },
    };
  }

  /** A stream, part by part: under one part = one PutObject, else a multipart upload (aborted on any failure). */
  private async writeStream(
    key: string,
    data: NodeJS.ReadableStream,
    contentType: string,
    acl: S3ProviderConfig['acl'],
    put: (body: Buffer) => Promise<unknown>,
  ): Promise<number> {
    const {
      CreateMultipartUploadCommand,
      UploadPartCommand,
      CompleteMultipartUploadCommand,
      AbortMultipartUploadCommand,
    } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();
    const partSize = this.config.partSize ?? DEFAULT_S3_PART_SIZE;
    const bucket = this.config.bucket;
    let held: Buffer[] = [];
    let heldBytes = 0;
    let total = 0;
    let uploadId: string | undefined;
    const parts: Array<{ ETag?: string; PartNumber: number }> = [];

    const flush = async (body: Buffer) => {
      if (!uploadId) {
        const created = await withRetry(
          () =>
            client.send(
              new CreateMultipartUploadCommand({
                Bucket: bucket,
                Key: key,
                ContentType: contentType,
                ...(acl && { ACL: acl }),
              }),
            ),
          this.getRetryOptions(),
        );
        uploadId = created.UploadId;
      }
      const PartNumber = parts.length + 1;
      const r = await withRetry(
        () =>
          client.send(new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber, Body: body })),
        this.getRetryOptions(),
      );
      parts.push({ ETag: r.ETag, PartNumber });
    };

    try {
      for await (const chunk of data as AsyncIterable<Buffer | string>) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        held.push(b);
        heldBytes += b.length;
        total += b.length;
        while (heldBytes >= partSize) {
          const all = Buffer.concat(held);
          const rest = all.subarray(partSize);
          await flush(all.subarray(0, partSize));
          held = [rest];
          heldBytes = rest.length;
        }
      }
      const rest = Buffer.concat(held);
      if (!uploadId) {
        await put(rest); // the whole stream fit in one part
        return total;
      }
      if (rest.length) await flush(rest);
      await withRetry(
        () =>
          client.send(
            new CompleteMultipartUploadCommand({
              Bucket: bucket,
              Key: key,
              UploadId: uploadId,
              MultipartUpload: { Parts: parts },
            }),
          ),
        this.getRetryOptions(),
      );
      return total;
    } catch (err) {
      if (uploadId)
        await client
          .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
          .catch(() => undefined);
      throw err;
    }
  }

  /**
   * Read a file as a stream. Supports optional byte-range for partial reads
   * (useful for video streaming / Range header support).
   */
  async read(key: string, range?: { start: number; end: number }): Promise<NodeJS.ReadableStream> {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();

    const actualKey = this.extractKey(key);

    const commandInput: GetObjectCommandInput = {
      Bucket: this.config.bucket,
      Key: actualKey,
    };

    if (range) {
      commandInput.Range = `bytes=${range.start}-${range.end}`;
    }

    const command = new GetObjectCommand(commandInput);

    const response = await withRetry(() => client.send(command), this.getRetryOptions());
    return response.Body as unknown as NodeJS.ReadableStream;
  }

  /**
   * Delete file from S3 with automatic retry
   */
  async delete(key: string): Promise<boolean> {
    const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();

    const actualKey = this.extractKey(key);

    const command = new DeleteObjectCommand({
      Bucket: this.config.bucket,
      Key: actualKey,
    });

    await withRetry(() => client.send(command), this.getRetryOptions());
    return true;
  }

  /**
   * Check if file exists
   */
  async exists(key: string): Promise<boolean> {
    const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();

    const actualKey = this.extractKey(key);

    try {
      await client.send(
        new HeadObjectCommand({
          Bucket: this.config.bucket,
          Key: actualKey,
        }),
      );
      return true;
    } catch (err: unknown) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) {
        return false;
      }
      throw err;
    }
  }

  /**
   * Get file metadata without downloading
   */
  async stat(key: string): Promise<FileStat> {
    const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();

    const actualKey = this.extractKey(key);
    const response = await withRetry(
      () =>
        client.send(
          new HeadObjectCommand({
            Bucket: this.config.bucket,
            Key: actualKey,
          }),
        ),
      this.getRetryOptions(),
    );

    return {
      size: response.ContentLength || 0,
      contentType: response.ContentType || 'application/octet-stream',
      lastModified: response.LastModified,
      etag: response.ETag,
      metadata: response.Metadata,
    };
  }

  /**
   * List files under a prefix (async generator for memory efficiency).
   * Yields storage keys matching the given prefix.
   */
  async *list(prefix: string): AsyncIterable<string> {
    const { ListObjectsV2Command } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();

    let continuationToken: string | undefined;

    do {
      const command = new ListObjectsV2Command({
        Bucket: this.config.bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      });

      const response = await withRetry(() => client.send(command), this.getRetryOptions());

      if (response.Contents) {
        for (const object of response.Contents) {
          if (object.Key) {
            yield object.Key;
          }
        }
      }

      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);
  }

  /**
   * One `ListObjectsV2` page: objects with size, modified, etag and storage class,
   * plus common prefixes when a delimiter is given.
   */
  async listPage(prefix: string, options?: ListPageOptions): Promise<ListPage> {
    const limit = resolveListPageLimit(options);
    const { ListObjectsV2Command } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();

    const command = new ListObjectsV2Command({
      Bucket: this.config.bucket,
      Prefix: prefix,
      MaxKeys: limit,
      ...(options?.delimiter ? { Delimiter: options.delimiter } : {}),
      ...(options?.cursor ? { ContinuationToken: options.cursor } : {}),
    });

    const response = await withRetry(() => client.send(command), this.getRetryOptions());

    const objects: ListPageObject[] = [];
    for (const object of response.Contents ?? []) {
      if (!object.Key) continue;
      objects.push({
        key: object.Key,
        size: object.Size ?? 0,
        ...(object.LastModified ? { lastModified: object.LastModified } : {}),
        ...(object.ETag ? { etag: object.ETag } : {}),
        ...(object.StorageClass ? { storageClass: String(object.StorageClass) } : {}),
      });
    }
    const prefixes = (response.CommonPrefixes ?? []).flatMap((p) => (p.Prefix ? [p.Prefix] : []));
    const cursor = response.IsTruncated !== false ? response.NextContinuationToken : undefined;

    return cursor ? { objects, prefixes, cursor } : { objects, prefixes };
  }

  /**
   * Copy a file to a new location within the same bucket
   */
  async copy(source: string, destination: string): Promise<WriteResult> {
    const { CopyObjectCommand } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();

    const actualSource = this.extractKey(source);
    const actualDest = this.extractKey(destination);

    const command = new CopyObjectCommand({
      Bucket: this.config.bucket,
      CopySource: `${this.config.bucket}/${actualSource}`,
      Key: actualDest,
      ...(this.config.acl && { ACL: this.config.acl }),
    });

    await withRetry(() => client.send(command), this.getRetryOptions());

    // Get the size of the copied file for the WriteResult
    const stat = await this.stat(actualDest);

    return {
      key: actualDest,
      url: this.getPublicUrl(actualDest),
      size: stat.size,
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
   * Build public URL for a storage key
   */
  getPublicUrl(key: string): string {
    if (this.config.publicUrl) return `${this.config.publicUrl}/${key}`;
    if (this.config.endpoint) return `${this.config.endpoint}/${this.config.bucket}/${key}`;
    return `https://${this.config.bucket}.s3.${this.config.region}.amazonaws.com/${key}`;
  }

  /**
   * Get signed URL for private files
   */
  async getSignedUrl(key: string, expiresIn = 3600): Promise<string> {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    const client = await this.getClient();

    const actualKey = this.extractKey(key);

    const command = new GetObjectCommand({
      Bucket: this.config.bucket,
      Key: actualKey,
    });

    return getSignedUrl(client, command, { expiresIn });
  }

  /** Signed read URL with pinned response headers (`ResponseContentType` / `ResponseContentDisposition`). */
  async getSignedReadUrl(key: string, expiresIn: number, options: SignedReadOptions): Promise<string> {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    const client = await this.getClient();
    const command = new GetObjectCommand({
      Bucket: this.config.bucket,
      Key: this.extractKey(key),
      ...(options.responseType ? { ResponseContentType: options.responseType } : {}),
      ...(options.responseDisposition ? { ResponseContentDisposition: options.responseDisposition } : {}),
    });
    return getSignedUrl(client, command, { expiresIn });
  }

  /**
   * Get presigned URL for direct browser uploads (PUT)
   */
  async getSignedUploadUrl(
    key: string,
    contentType: string,
    expiresIn = 3600,
    options?: { size: number },
  ): Promise<PresignedUploadResult> {
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    const client = await this.getClient();

    const actualKey = this.extractKey(key);

    const command = new PutObjectCommand({
      Bucket: this.config.bucket,
      Key: actualKey,
      ContentType: contentType,
      ...(options ? { ContentLength: options.size } : {}),
      ...(this.config.acl && { ACL: this.config.acl }),
    });

    const uploadUrl = await getSignedUrl(client, command, {
      expiresIn,
      ...(options ? { signableHeaders: new Set(['content-length']) } : {}),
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
  // MULTIPART UPLOAD (presigned per-part uploads)
  // ============================================

  /**
   * Initiate a multipart upload session.
   * Returns an uploadId used to sign parts and complete/abort the upload.
   */
  async createMultipartUpload(key: string, contentType: string): Promise<{ uploadId: string }> {
    const { CreateMultipartUploadCommand } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();
    const actualKey = this.extractKey(key);

    const command = new CreateMultipartUploadCommand({
      Bucket: this.config.bucket,
      Key: actualKey,
      ContentType: contentType,
      ...(this.config.acl && { ACL: this.config.acl }),
    });

    const response = await client.send(command);
    return { uploadId: response.UploadId! };
  }

  /**
   * Generate a presigned URL for uploading a single part.
   * Client PUTs the chunk data to the returned URL, then sends back the ETag from the response.
   */
  async signUploadPart(key: string, uploadId: string, partNumber: number, expiresIn = 3600): Promise<SignedPartResult> {
    const { UploadPartCommand } = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    const client = await this.getClient();
    const actualKey = this.extractKey(key);

    const command = new UploadPartCommand({
      Bucket: this.config.bucket,
      Key: actualKey,
      UploadId: uploadId,
      PartNumber: partNumber,
    });

    const uploadUrl = await getSignedUrl(client, command, { expiresIn });
    return { uploadUrl, partNumber, expiresIn };
  }

  /**
   * Complete a multipart upload by assembling all parts.
   * Parts are sorted by partNumber before assembly.
   */
  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedPart[],
  ): Promise<{ etag: string; size: number }> {
    const { CompleteMultipartUploadCommand } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();
    const actualKey = this.extractKey(key);

    const command = new CompleteMultipartUploadCommand({
      Bucket: this.config.bucket,
      Key: actualKey,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: parts
          .sort((a, b) => a.partNumber - b.partNumber)
          .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
      },
    });

    const response = await client.send(command);
    const fileStat = await this.stat(actualKey);
    return { etag: response.ETag || '', size: fileStat.size };
  }

  /**
   * Abort a multipart upload and clean up all uploaded parts.
   */
  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const { AbortMultipartUploadCommand } = await import('@aws-sdk/client-s3');
    const client = await this.getClient();
    const actualKey = this.extractKey(key);

    const command = new AbortMultipartUploadCommand({
      Bucket: this.config.bucket,
      Key: actualKey,
      UploadId: uploadId,
    });

    await client.send(command);
  }

  /**
   * Extract storage key from URL or key.
   * Handles full URLs (amazonaws.com, custom endpoint, CDN) and plain keys.
   */
  private extractKey(keyOrUrl: string): string {
    // If it's a full URL, extract the key
    if (keyOrUrl.startsWith('http')) {
      // Handle amazonaws.com URLs
      const amazonMatch = keyOrUrl.match(/\.amazonaws\.com\/(.+)$/);
      if (amazonMatch) return decodeURIComponent(amazonMatch[1]!);

      // Handle custom public URL
      if (this.config.publicUrl && keyOrUrl.startsWith(this.config.publicUrl)) {
        return decodeURIComponent(keyOrUrl.replace(`${this.config.publicUrl}/`, ''));
      }

      // Handle endpoint URLs
      if (this.config.endpoint && keyOrUrl.startsWith(this.config.endpoint)) {
        const path = keyOrUrl.replace(`${this.config.endpoint}/${this.config.bucket}/`, '');
        return decodeURIComponent(path);
      }
    }

    return keyOrUrl;
  }
}
