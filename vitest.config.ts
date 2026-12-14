import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
import { config as loadEnv } from 'dotenv';

// Every suite runs on this MongoDB (the commerce floor, be-prod MONGODB_FLOOR.testBinary), never mongodb-memory-server's own default.
process.env.MONGOMS_VERSION = '9.0.4';

const liveFlag = process.env.MEDIA_KIT_LIVE_NETWORK;
if (liveFlag !== undefined && liveFlag !== '0' && liveFlag !== '1') {
  throw new Error('MEDIA_KIT_LIVE_NETWORK must be 0 or 1');
}
const liveNetwork = liveFlag === '1';
if (liveNetwork) loadEnv({ path: resolve(__dirname, 'tests/.env') });
else console.info('[media-kit tests] Live providers excluded. Opt in with MEDIA_KIT_LIVE_NETWORK=1 pnpm run test:e2e.');

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    coverage: {
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts'],
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          testTimeout: 10_000,
          hookTimeout: 10_000,
          // Group 0 — pure functions, parallel-safe.
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          // One worker, files in series: each file's memory server and connection never race.
          // Isolated, so a file's `vi.mock` reaches modules another file already loaded
          // (tests/integration/url-import-scan.test.ts). A `maxWorkers` unlike `unit`'s needs
          // its own groupOrder.
          maxWorkers: 1,
          isolate: true,
          sequence: { groupOrder: 1 },
        },
      },
      ...(liveNetwork ? [{
        extends: true,
        test: {
          name: 'e2e',
          include: ['tests/e2e/**/*.test.ts'],
          testTimeout: 120_000,
          hookTimeout: 60_000,
          maxWorkers: 1,
          isolate: true,
          sequence: { groupOrder: 2 },
        },
      }] : []),
    ],
  },
  resolve: {
    alias: [
      /**
       * EXACT match only.
       *
       * As a plain object key this was a PREFIX alias, so every subpath import
       * — `@classytic/mongokit/kernel-conformance`, `/adapter`, `/outbox` —
       * resolved to `dist/index.mjs/<subpath>` and failed with a
       * "Cannot find package" that names the subpath and not the alias.
       * The regex anchors it, leaving subpaths to node's own exports map.
       */
      {
        find: /^@classytic\/mongokit$/,
        replacement: resolve(__dirname, 'node_modules/@classytic/mongokit/dist/index.mjs'),
      },
    ],
  },
});
