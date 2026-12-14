/** Shared `listPage` option checks, so every driver refuses the same bad input the same way. */

import { MEDIA_ERROR_CODES, mediaError } from '../errors.js';
import type { ListPageOptions } from '../types/storage.js';

export const DEFAULT_LIST_PAGE_LIMIT = 100;
export const MAX_LIST_PAGE_LIMIT = 1000;

/** The page size to ask for: `limit` when it is an integer 1..1000, the default when absent, a 400 otherwise. */
export function resolveListPageLimit(options?: ListPageOptions): number {
  const limit = options?.limit;
  if (limit === undefined) return DEFAULT_LIST_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_PAGE_LIMIT) {
    throw mediaError(
      400,
      MEDIA_ERROR_CODES.STORAGE_LIST_INVALID,
      `listPage limit must be an integer from 1 to ${MAX_LIST_PAGE_LIMIT}, got ${String(limit)}`,
    );
  }
  return limit;
}
