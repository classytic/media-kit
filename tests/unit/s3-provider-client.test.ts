/**
 * S3Provider with an injected `client`: used as given (the provider builds none), refused beside the
 * fields that only configure a client it would build, and objects stay private unless an ACL is chosen.
 */
import { S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { S3Provider } from '../../src/providers/s3.provider.js';

function injectedClient() {
  const client = new S3Client({
    region: 'auto',
    endpoint: 'http://127.0.0.1:1',
    credentials: { accessKeyId: 'injected', secretAccessKey: 'injected' },
  });
  const inputs: Array<Record<string, unknown>> = [];
  const send = vi.spyOn(client, 'send').mockImplementation((async (command: { input: Record<string, unknown> }) => {
    inputs.push(command.input);
    return { ContentLength: 3, ContentType: 'text/plain' };
  }) as never);
  return { client, send, inputs };
}

describe('S3Provider: injected client (MK1)', () => {
  it('uses the given client and constructs none', async () => {
    const { client, send, inputs } = injectedClient();
    const s3 = new S3Provider({ bucket: 'backups', region: 'auto', client });

    await s3.write('a.txt', Buffer.from('abc'), 'text/plain');
    expect((await s3.stat('a.txt')).size).toBe(3);

    expect(send).toHaveBeenCalledTimes(2);
    expect(inputs[0]).toMatchObject({ Bucket: 'backups', Key: 'a.txt', ContentType: 'text/plain' });
    expect((s3 as unknown as { client: unknown }).client).toBe(client);
  });

  it.each([
    ['credentials', { credentials: { accessKeyId: 'a', secretAccessKey: 'b' } }],
    ['forcePathStyle', { forcePathStyle: true }],
  ])('refuses client with %s at construction', (_label, extra) => {
    const { client } = injectedClient();
    expect(() => new S3Provider({ bucket: 'b', region: 'auto', client, ...extra })).toThrow(
      expect.objectContaining({ code: 'media.storage.config_invalid' }),
    );
  });
});

describe('S3Provider: public is an explicit choice (MK2)', () => {
  it('writes no ACL by default; public-read only when configured', async () => {
    const quiet = injectedClient();
    await new S3Provider({ bucket: 'b', region: 'auto', client: quiet.client }).write('a', Buffer.from('x'), 'text/plain');
    expect(quiet.inputs[0]).not.toHaveProperty('ACL');

    const open = injectedClient();
    await new S3Provider({ bucket: 'b', region: 'auto', client: open.client, acl: 'public-read' }).write(
      'a',
      Buffer.from('x'),
      'text/plain',
    );
    expect(open.inputs[0]).toMatchObject({ ACL: 'public-read' });
  });
});
