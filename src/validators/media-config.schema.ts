/**
 * Zod v4 schema for media shape validation.
 *
 * Validates the serializable subset of the media shape passed to defineMedia().
 * Arc auto-converts Zod schemas to OpenAPI via z.toJSONSchema().
 */

import { z } from 'zod';
import { isAllowedMimeType } from '../utils/mime.js';

/**
 * Tenant config schema — mirrors the canonical `TenantConfig` from
 * `@classytic/repo-core/tenant` (strategy omitted here; callers that need
 * custom / none pass explicit config and bypass zod).
 */
export const tenantSchema = z.union([
  z.boolean(),
  z.object({
    enabled: z.boolean().optional(),
    tenantField: z.string().optional(),
    fieldType: z.enum(['objectId', 'string']).optional(),
    ref: z.string().optional(),
    contextKey: z.string().optional(),
    required: z.boolean().optional(),
  }),
]);

export const softDeleteSchema = z.object({
  enabled: z.boolean(),
  ttlDays: z.number().int().min(0).optional().default(30),
  // Opt-in Mongo TTL index on deletedAt — deletes DOCUMENTS without hooks,
  // orphaning storage blobs. Default false; purgeDeleted() cron is the
  // supported cleanup path.
  ttlIndex: z.boolean().optional().default(false),
});

/** One purpose's override; an empty `allowed` is refused (it would mean "any" to the matcher). */
const filePolicyOverrideSchema = z.strictObject({
  allowed: z.array(z.string()).min(1).optional(),
  maxSize: z.number().int().min(1).optional(),
});

export const fileTypesSchema = z
  .object({
    allowed: z.array(z.string()).min(1),
    maxSize: z.number().int().min(1).optional(),
    /** Without this key the parse stripped it and `verifyContent` never reached the engine. */
    verifyContent: z.boolean().optional(),
    byContentType: z.record(z.string(), filePolicyOverrideSchema).optional(),
  })
  .superRefine((value, ctx) => {
    // A purpose narrows the engine-wide policy; a type or a cap it adds would widen it silently.
    for (const [purpose, policy] of Object.entries(value.byContentType ?? {})) {
      if (policy.maxSize !== undefined && value.maxSize !== undefined && policy.maxSize > value.maxSize) {
        ctx.addIssue({
          code: 'custom',
          path: ['byContentType', purpose, 'maxSize'],
          message: `${policy.maxSize} exceeds fileTypes.maxSize (${value.maxSize}); a purpose may only narrow it`,
        });
      }
      for (const type of policy.allowed ?? []) {
        if (!isAllowedMimeType(type, value.allowed)) {
          ctx.addIssue({
            code: 'custom',
            path: ['byContentType', purpose, 'allowed'],
            message: `'${type}' is not in fileTypes.allowed; a purpose may only narrow the engine-wide list`,
          });
        }
      }
    }
  });

export const folderSchema = z.object({
  keyPrefix: z.string().optional(),
  defaultFolder: z.string().optional().default('general'),
  contentTypeMap: z.record(z.string(), z.array(z.string())).optional().default({}),
  enableSubfolders: z.boolean().optional().default(true),
  rewriteKeys: z.boolean().optional().default(true),
});

export const deduplicationSchema = z.object({
  enabled: z.boolean(),
  returnExisting: z.boolean().optional().default(true),
  algorithm: z.enum(['md5', 'sha256']).optional().default('sha256'),
});

export const concurrencySchema = z.object({
  maxConcurrent: z.number().int().min(1).optional().default(5),
  /** Admission control: bound the waiting queue (default unbounded). */
  maxQueue: z.number().int().min(0).optional(),
  /** Admission control: max wait for a slot in ms (default: wait forever). */
  acquireTimeoutMs: z.number().int().min(0).optional(),
});

const visibilityConfigSchema = z.object({
  default: z.enum(['public', 'private']).optional(),
  byFolder: z.record(z.string(), z.enum(['public', 'private'])).optional(),
});

/**
 * HMAC signing config. Exactly one of `keys` / `secret`; `servePath` is
 * required — it prefixes every URL `getSignedAssetUrl()` mints.
 */
const signingConfigSchema = z
  .object({
    keys: z.record(z.string().min(1), z.string().min(1)).optional(),
    secret: z.string().min(1).optional(),
    currentKid: z.string().min(1).optional(),
    defaultTtl: z.number().int().min(1).optional(),
    servePath: z.string().min(1),
  })
  .refine((v) => (v.keys === undefined) !== (v.secret === undefined), {
    message: 'signing requires exactly one of `keys` or `secret`',
  });

/**
 * External (reference-only) media policy. `allowedOrigins` entries must be
 * absolute URLs — they are origin-normalized at check time
 * (`new URL(entry).origin`), so a path suffix is tolerated but pointless.
 */
const externalConfigSchema = z.object({
  allowedOrigins: z.array(z.url()).optional(),
  probe: z
    .custom<(url: string, timeoutMs?: number) => Promise<{ mimeType: string }>>((value) => typeof value === 'function')
    .optional(),
});

export const schemaOptionsSchema = z
  .object({
    extraFields: z.record(z.string(), z.unknown()).optional(),
    extraIndexes: z.array(z.record(z.string(), z.union([z.literal(1), z.literal(-1), z.literal('text')]))).optional(),
    collection: z.string().optional().default('media'),
    optimizedIndexes: z.boolean().optional().default(false),
  })
  .optional();

/**
 * Top-level config schema.
 *
 * Only validates serializable fields — connection, driver, eventTransport,
 * plugins, cache, processing, and logger are validated by type system only.
 */
export const mediaConfigSchema = z.object({
  tenant: tenantSchema.optional(),
  softDelete: softDeleteSchema.optional(),
  fileTypes: fileTypesSchema.optional(),
  folders: folderSchema.optional(),
  deduplication: deduplicationSchema.optional(),
  concurrency: concurrencySchema.optional(),
  schemaOptions: schemaOptionsSchema,
  suppressWarnings: z.boolean().optional().default(false),
  visibility: visibilityConfigSchema.optional(),
  signing: signingConfigSchema.optional(),
  external: externalConfigSchema.optional(),
});

export type MediaConfigValidated = z.infer<typeof mediaConfigSchema>;
