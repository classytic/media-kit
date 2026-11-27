import type { MediaContext } from '../engine/engine-types.js';

/** One asset a usage question names: its id and every URL it is served under (main and variants). */
export interface MediaUsageAsset {
  mediaId: string;
  urls: readonly string[];
}

/** The bridge's answer for one asset. Every asset asked gets exactly one. */
export interface MediaUsageAnswer {
  mediaId: string;
  inUse: boolean;
}

/** Assets one `usageOf` call carries at most; the repository chunks a larger question. */
export const MEDIA_USAGE_BRIDGE_BATCH = 100;

/** Ids one repository usage question (`usageOf`, `hardDeleteMany`) accepts; a larger call is refused, never truncated. */
export const MEDIA_USAGE_MAX_IDS = 1000;

/**
 * Refuse destruction while a domain still references an asset or one of its URLs.
 * Answers a whole batch in one call (one query, not one per asset); the repository refuses an
 * answer that omits or repeats an asset, because "no answer" is never "unused".
 */
export interface MediaUsageBridge {
  usageOf(assets: readonly MediaUsageAsset[], context: MediaContext): Promise<readonly MediaUsageAnswer[]>;
}
