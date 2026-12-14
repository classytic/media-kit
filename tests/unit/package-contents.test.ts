/**
 * Package Contents Test
 *
 * Verifies that only necessary files are included in npm package
 * and that exports/config match tsdown output conventions (.mjs / .d.mts).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

/** The catalogs in `pnpm-workspace.yaml`, keyed `default` for `catalog:`; the fleet block writes one entry per line. */
function readCatalogs(): Map<string, Map<string, string>> {
  const yaml = readFileSync(join(__dirname, '../../pnpm-workspace.yaml'), 'utf-8');
  const catalogs = new Map<string, Map<string, string>>();
  const unquote = (s: string) => s.trim().replace(/^'(.*)'$/, '$1');
  let section: 'catalog' | 'catalogs' | null = null;
  let current: Map<string, string> | undefined;
  for (const line of yaml.split(/\r?\n/)) {
    const top = /^(\S[^:]*):/.exec(line);
    if (top) {
      section = top[1] === 'catalog' || top[1] === 'catalogs' ? top[1] : null;
      current = section === 'catalog' ? new Map() : undefined;
      if (current) catalogs.set('default', current);
      continue;
    }
    if (section === 'catalogs') {
      const named = /^ {2}(\S[^:]*):\s*$/.exec(line);
      if (named) {
        current = new Map();
        catalogs.set(unquote(named[1]!), current);
        continue;
      }
    }
    const entry = /^ +('[^']+'|[^\s:]+):\s*(.+)$/.exec(line);
    if (current && entry) current.set(unquote(entry[1]!), unquote(entry[2]!));
  }
  return catalogs;
}

/** A dependency spec as `pnpm publish` writes it: `catalog:` / `catalog:<name>` resolved, anything else as is. */
function publishedRange(spec: string, name: string): string {
  if (!spec.startsWith('catalog:')) return spec;
  const catalog = spec.slice('catalog:'.length) || 'default';
  const range = readCatalogs().get(catalog)?.get(name);
  if (range === undefined) throw new Error(`${name}: ${spec} has no entry in pnpm-workspace.yaml`);
  return range;
}

describe('Package Contents', () => {
  it('should only include dist/ and README.md in npm package', () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

    expect(packageJson.files).toEqual(['dist', 'README.md', 'LICENSE']);
  });

  it('should exclude source files via files whitelist', () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

    expect(packageJson.files).not.toContain('src');
    expect(packageJson.files).not.toContain('tests');
    expect(packageJson.files).not.toContain('examples');
  });

  it('should have prepublishOnly script that runs tests', () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

    expect(packageJson.scripts.prepublishOnly).toContain('test');
    expect(packageJson.scripts.prepublishOnly).toContain('build');
    expect(packageJson.scripts.prepublishOnly).toContain('typecheck');
  });

  it('should have correct peer dependencies configuration', () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

    const peerDeps = packageJson.peerDependencies;
    const peerDepsMeta = packageJson.peerDependenciesMeta;

    // sharp, aws-sdk, gcs, mime-types should be optional
    expect(peerDepsMeta['sharp']).toEqual({ optional: true });
    expect(peerDepsMeta['@aws-sdk/client-s3']).toEqual({ optional: true });
    expect(peerDepsMeta['@aws-sdk/s3-request-presigner']).toEqual({ optional: true });
    expect(peerDepsMeta['@google-cloud/storage']).toEqual({ optional: true });
    expect(peerDepsMeta['mime-types']).toEqual({ optional: true });

    // mongoose and mongokit should be required (not optional)
    expect(peerDepsMeta['mongoose']).toBeUndefined();
    expect(peerDepsMeta['@classytic/mongokit']).toBeUndefined();

    // A kernel peer's published floor is the version this package is built and tested against
    // (its devDependency): a floor nobody runs is a promise nobody keeps. Technical minimums sit
    // below it (mongokit 3.30 `defineModels`, repo-core 0.24 `assertNoLegacyTenantKeys`).
    for (const name of ['@classytic/mongokit', '@classytic/primitives', '@classytic/repo-core']) {
      const tested = publishedRange(packageJson.devDependencies[name]!, name);
      expect(publishedRange(peerDeps[name]!, name)).toBe(`>=${tested}`);
    }
  });

  it('should have no runtime dependencies (all are peer)', () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

    const deps = Object.keys(packageJson.dependencies || {});
    expect(deps).toEqual([]);
  });

  it('should be ESM-only with tsdown output conventions', () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

    expect(packageJson.type).toBe('module');
    expect(packageJson.main).toBe('./dist/index.mjs');
    expect(packageJson.types).toBe('./dist/index.d.mts');
    expect(packageJson.module).toBe('./dist/index.mjs');
  });

  it('should export main entry points correctly', () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

    // Main export
    expect(packageJson.exports['.']).toEqual({
      types: './dist/index.d.mts',
      import: './dist/index.mjs',
    });

    // Provider exports
    expect(packageJson.exports['./providers/s3']).toEqual({
      types: './dist/providers/s3.d.mts',
      import: './dist/providers/s3.mjs',
    });

    expect(packageJson.exports['./providers/gcs']).toEqual({
      types: './dist/providers/gcs.d.mts',
      import: './dist/providers/gcs.mjs',
    });

    expect(packageJson.exports['./providers/local']).toEqual({
      types: './dist/providers/local.d.mts',
      import: './dist/providers/local.mjs',
    });

    expect(packageJson.exports['./providers/router']).toEqual({
      types: './dist/providers/router.d.mts',
      import: './dist/providers/router.mjs',
    });
  });

  it('should export transforms entry point', () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

    expect(packageJson.exports['./transforms']).toEqual({
      types: './dist/transforms.d.mts',
      import: './dist/transforms.mjs',
    });
  });

  it('should expose aggregate and focused type-only entry points', () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

    expect(packageJson.exports['./types']).toEqual({
      types: './dist/types.d.mts',
      import: './dist/types.mjs',
    });

    for (const name of ['storage', 'media', 'processing', 'uploads', 'config']) {
      expect(packageJson.exports[`./types/${name}`]).toEqual({
        types: `./dist/types/${name}.d.mts`,
        import: `./dist/types/${name}.mjs`,
      });
    }
  });

  it('should have sideEffects: false for tree shaking', () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

    expect(packageJson.sideEffects).toBe(false);
  });
});
