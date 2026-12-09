/**
 * Bounded sweeps for uploads that will never complete. A row stuck in `processing` past its timeout becomes `error`
 * with a failure reason; an `error` row marked as a failure (`metadata.failure`) older than the retention is purged with
 * its files; a row quarantined by a malware scan (`metadata.quarantine`) is never purged, and an `error` row carrying
 * neither marker is kept and counted, never guessed at. On a host without a storage budget, an object a presigned
 * upload wrote and nothing confirmed is removed after the same retention. Every sweep caps its work at `limit` and
 * reports what it did, or with `dryRun` what it would do. Pinned by `tests/integration/failed-uploads.test.ts`.
 */
import { assertAndClaim } from '@classytic/primitives/state-machine';
import type { MediaContext } from '../engine/engine-types.js';
import { MEDIA_MACHINE } from '../models/media-state-machine.js';
import type { MediaRepository } from '../repositories/media.repository.js';
import { assertGeneratedKeyShape } from './helpers.js';

export interface FailedUploadSweepOptions {
  /** `processing` rows last touched before this become `error`. */
  processingBefore: Date;
  /** Failure rows, and unconfirmed objects, last touched before this are purged. */
  failedBefore: Date;
  /** Most rows (or objects) each sweep acts on in one call. Default 100. */
  limit?: number;
  /** Report what would happen; change nothing. */
  dryRun?: boolean;
  /**
   * `rows`: the tenant-scoped row sweeps only; `objects`: the unconfirmed-object sweep only (it is not per tenant);
   * default both.
   */
  only?: 'rows' | 'objects';
}

export interface FailedUploadSweepReport {
  dryRun: boolean;
  stuckProcessing: { found: number; marked: number };
  failed: { found: number; purged: number; errors: number };
  /** Quarantined by a scan: kept for an operator. */
  quarantinedKept: number;
  /** `error` rows with no failure or quarantine marker (written before the markers): kept, never guessed at. */
  unclassifiedKept: number;
  unconfirmed:
    | { supported: false; reason: string }
    | { supported: true; scanned: number; found: number; purged: number; errors: number };
}

/** Marks a failed upload so the sweep can tell it from a quarantined one. */
export const failureMarker = (reason: string, at = new Date()) => ({ 'metadata.failure': { reason, at } });
/** Marks a scan-quarantined upload: kept for review until an operator acts. */
export const quarantineMarker = (reason: string, at = new Date()) => ({ 'metadata.quarantine': { reason, at } });

const FAILED_FILTER = {
  status: 'error',
  'metadata.failure': { $exists: true },
  'metadata.quarantine': { $exists: false },
};

/** A presigned primary or derivative key this engine minted (`<folder>/[t_x/]<generated>[__name].<ext>`). */
function isMintedKey(key: string): boolean {
  for (const candidate of [key, key.replace(/__[a-z0-9_-]+(\.[a-z0-9]+)$/, '$1')]) {
    try {
      assertGeneratedKeyShape(candidate);
      return true;
    } catch {
      /* not this shape */
    }
  }
  return false;
}

export async function sweepFailedUploads(
  repo: MediaRepository,
  options: FailedUploadSweepOptions,
  context?: MediaContext,
): Promise<FailedUploadSweepReport> {
  const limit = options.limit ?? 100;
  const dryRun = options.dryRun === true;
  const scoped = repo._tenantOpts(context) as Record<string, unknown>;
  const report: FailedUploadSweepReport = {
    dryRun,
    stuckProcessing: { found: 0, marked: 0 },
    failed: { found: 0, purged: 0, errors: 0 },
    quarantinedKept: 0,
    unclassifiedKept: 0,
    unconfirmed: { supported: false, reason: 'not run' },
  };

  if (options.only === 'objects') {
    report.unconfirmed = await sweepUnconfirmedObjects(repo, options.failedBefore, limit, dryRun);
    return report;
  }
  const stuck = await repo.findAll({ status: 'processing', updatedAt: { $lt: options.processingBefore } }, {
    ...scoped,
    sort: { updatedAt: 1 },
    limit,
    lean: true,
  } as Record<string, unknown>);
  report.stuckProcessing.found = stuck.length;
  for (const row of stuck) {
    if (dryRun) continue;
    const marked = await assertAndClaim(MEDIA_MACHINE, repo, String(row._id), {
      from: 'processing',
      to: 'error',
      patch: { errorMessage: 'Processing timed out', ...failureMarker('processing timed out') },
      options: scoped,
    });
    if (marked) report.stuckProcessing.marked += 1;
  }

  const failed = await repo.findAll({ ...FAILED_FILTER, updatedAt: { $lt: options.failedBefore } }, {
    ...scoped,
    sort: { updatedAt: 1 },
    limit,
    lean: true,
  } as Record<string, unknown>);
  report.failed.found = failed.length;
  for (const row of failed) {
    if (dryRun) continue;
    try {
      if (await repo.hardDelete(String(row._id), context)) report.failed.purged += 1;
    } catch (error) {
      report.failed.errors += 1;
      repo._log('error', 'Failed upload purge failed; retried next sweep', { id: String(row._id), error });
    }
  }

  const old = { status: 'error', updatedAt: { $lt: options.failedBefore } };
  report.quarantinedKept = await repo.count({ ...old, 'metadata.quarantine': { $exists: true } }, scoped);
  report.unclassifiedKept = await repo.count(
    { ...old, 'metadata.quarantine': { $exists: false }, 'metadata.failure': { $exists: false } },
    scoped,
  );

  if (options.only !== 'rows')
    report.unconfirmed = await sweepUnconfirmedObjects(repo, options.failedBefore, limit, dryRun);
  return report;
}

/** Objects a presigned upload wrote and nothing confirmed, on a host whose storage budget does not already own them. */
async function sweepUnconfirmedObjects(
  repo: MediaRepository,
  before: Date,
  limit: number,
  dryRun: boolean,
): Promise<FailedUploadSweepReport['unconfirmed']> {
  if (repo.storageBudget) return { supported: false, reason: 'the storage budget sweeps abandoned uploads' };
  const driver = repo.registry.defaultDriver;
  if (typeof driver.list !== 'function')
    return { supported: false, reason: `driver '${driver.name}' cannot list objects` };
  const result = { supported: true as const, scanned: 0, found: 0, purged: 0, errors: 0 };
  // Scanning is bounded too: a large bucket is covered across ticks, never in one.
  const scanCap = limit * 20;
  for await (const key of driver.list(repo.mediaConfig.folders?.keyPrefix ?? '')) {
    if (result.scanned >= scanCap || result.found >= limit) break;
    result.scanned += 1;
    if (!isMintedKey(key)) continue;
    const stat = await driver.stat(key).catch(() => null);
    if (!stat?.lastModified || stat.lastModified >= before) continue;
    if (await repo.isStorageKeyReferenced(key)) continue;
    result.found += 1;
    if (dryRun) continue;
    try {
      await driver.delete(key);
      result.purged += 1;
    } catch (error) {
      result.errors += 1;
      repo._log('error', 'Unconfirmed upload delete failed; retried next sweep', { key, error });
    }
  }
  return result;
}
