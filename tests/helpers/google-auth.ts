/**
 * `OAuth2Client` from the `google-auth-library` that `@google-cloud/storage` itself loads. The library is
 * storage's dependency, not this package's, so it resolves from storage's install; that is also the copy whose
 * `GoogleAuth` wraps an injected `authClient`.
 */
import { createRequire } from 'node:module';
import type { GCSAuthClient } from '../../src/providers/gcs.provider.js';

/** The `OAuth2Client` members the GCS tests set. */
interface TestOAuth2Client {
  refreshHandler?: () => Promise<{ access_token: string; expiry_date: number }>;
  projectId?: string | null;
}

const fromTests = createRequire(import.meta.url);
const fromStorage = createRequire(fromTests.resolve('@google-cloud/storage'));

export const { OAuth2Client } = fromStorage('google-auth-library') as {
  OAuth2Client: new () => GCSAuthClient & TestOAuth2Client;
};
