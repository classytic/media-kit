import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

function projects(flag?: string) {
  const env = { ...process.env };
  if (flag === undefined) delete env.MEDIA_KIT_LIVE_NETWORK;
  else env.MEDIA_KIT_LIVE_NETWORK = flag;
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    globalThis.__dirname = process.cwd();
    const { default: config } = await import('./vitest.config.ts');
    console.log('PROJECTS=' + JSON.stringify(config.test.projects.map(project => project.test.name)));
  `], { env, encoding: 'utf8' });
}

describe('live provider test opt-in', () => {
  it('excludes the live project by default and explains how to opt in', () => {
    const result = projects();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('PROJECTS=["unit","integration"]');
    expect(result.stdout).toContain('MEDIA_KIT_LIVE_NETWORK=1');
  });

  it('includes the live project only when explicitly enabled', () => {
    const result = projects('1');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('PROJECTS=["unit","integration","e2e"]');
  });

  it('rejects an unrecognised flag value', () => {
    const result = projects('yes');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('MEDIA_KIT_LIVE_NETWORK must be 0 or 1');
  });
});
