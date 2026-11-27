/**
 * The usage bridge answers a BATCH: `usageOf`, `assertUnused`, `unusedCandidates` and `hardDeleteMany`
 * read the rows once and ask the bridge once, whatever the number of assets, and an asset the bridge
 * leaves unanswered is refused, never read as "unused".
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { type Connection } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaUsageAnswer, MediaUsageAsset } from '../../src/bridges/usage.bridge.js';
import type { MediaEngine } from '../../src/engine/engine-types.js';
import { MEDIA_USAGE_MAX_IDS } from '../../src/index.js';
import { bindMediaFlat } from '../helpers/create-test-engine.js';
import { MemoryStorageDriver } from '../helpers/memory-driver.js';

let mongo: MongoMemoryServer;
let connection: Connection;
let engine: MediaEngine;
let driver: MemoryStorageDriver;
/** Every command the driver sent, by name, since the last `commands.length = 0`. */
const commands: string[] = [];
/** Asset ids a record still cites. */
const referenced = new Set<string>();
/** Asset ids the bridge leaves out of its answer. */
const unanswered = new Set<string>();
const usageOf = vi.fn(
  async (assets: readonly MediaUsageAsset[]): Promise<MediaUsageAnswer[]> =>
    assets.filter((a) => !unanswered.has(a.mediaId)).map((a) => ({ mediaId: a.mediaId, inUse: referenced.has(a.mediaId) })),
);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  connection = await mongoose.createConnection(mongo.getUri(), { monitorCommands: true }).asPromise();
  // `createIndexes` is mongoose's background build after each rebind, not a command a verb issues.
  connection.getClient().on('commandStarted', (event) => {
    if (event.commandName !== 'createIndexes') commands.push(event.commandName);
  });
}, 120_000);

afterAll(async () => {
  await engine?.close();
  await connection?.close();
  await mongo?.stop();
});

beforeEach(async () => {
  for (const collection of (await connection.db?.collections()) ?? []) await collection.deleteMany({});
  referenced.clear();
  unanswered.clear();
  usageOf.mockClear();
  driver = new MemoryStorageDriver();
  engine = await bindMediaFlat({
    connection,
    driver,
    suppressWarnings: true,
    processing: { enabled: false },
    bridges: { usage: { usageOf } },
  });
});

async function upload(count: number): Promise<Array<{ id: string; key: string; url: string }>> {
  const out: Array<{ id: string; key: string; url: string }> = [];
  for (let i = 0; i < count; i += 1) {
    const media = await engine.repositories.media.upload({
      buffer: Buffer.from(`bytes-${i}`),
      filename: `file-${i}.txt`,
      mimeType: 'text/plain',
    });
    out.push({ id: String(media._id), key: media.key, url: media.url });
  }
  return out;
}

describe('usage bridge batch', () => {
  it('usageOf answers every id asked, in order, with one read and one bridge call', async () => {
    const assets = await upload(3);
    referenced.add(assets[1]!.id);
    const missing = String(new mongoose.Types.ObjectId());
    commands.length = 0;

    const rows = await engine.repositories.media.usageOf([assets[2]!.id, missing, assets[1]!.id, assets[0]!.id]);

    expect(rows).toEqual([
      { id: assets[2]!.id, outcome: 'unused' },
      { id: missing, outcome: 'missing' },
      { id: assets[1]!.id, outcome: 'in_use' },
      { id: assets[0]!.id, outcome: 'unused' },
    ]);
    expect(commands).toEqual(['find']);
    expect(usageOf).toHaveBeenCalledTimes(1);
    // The bridge is asked with each asset's own URLs.
    const asked = usageOf.mock.calls[0]![0];
    expect(asked.map((a) => [a.mediaId, a.urls]).sort()).toEqual(assets.map((a) => [a.id, [a.url]]).sort());
  });

  it('issues the same commands and one bridge call for 3 assets and for 40', async () => {
    const few = await upload(3);
    const many = await upload(40);
    const run = async (ids: string[]) => {
      commands.length = 0;
      usageOf.mockClear();
      const rows = await engine.repositories.media.usageOf(ids);
      expect(rows.every((row) => row.outcome === 'unused')).toBe(true);
      return { commands: [...commands], bridgeCalls: usageOf.mock.calls.length };
    };

    const forFew = await run(few.map((a) => a.id));
    const forMany = await run(many.map((a) => a.id));

    expect(forMany).toEqual(forFew);
    expect(forFew).toEqual({ commands: ['find'], bridgeCalls: 1 });
  });

  it('assertUnused is usageOf with one id: 409 media.in_use while cited, silent otherwise', async () => {
    const [cited, free] = await upload(2);
    referenced.add(cited!.id);

    await expect(engine.repositories.media.assertUnused(cited!.id)).rejects.toMatchObject({ status: 409, code: 'media.in_use' });
    await expect(engine.repositories.media.assertUnused(free!.id)).resolves.toBeUndefined();
    expect(usageOf).toHaveBeenCalledTimes(2);
  });

  it('hardDeleteMany reads and asks once, deletes the unused, and reports each asset it kept', async () => {
    const assets = await upload(4);
    referenced.add(assets[1]!.id);
    const missing = String(new mongoose.Types.ObjectId());

    const result = await engine.repositories.media.hardDeleteMany([assets[0]!.id, assets[1]!.id, missing, assets[2]!.id, assets[3]!.id]);

    expect(usageOf).toHaveBeenCalledTimes(1);
    expect([...result.success].sort()).toEqual([assets[0]!.id, assets[2]!.id, assets[3]!.id].sort());
    expect(result.failed).toEqual(
      expect.arrayContaining([
        { id: assets[1]!.id, reason: 'Media is still referenced by a catalog or historical record.', code: 'media.in_use' },
        { id: missing, reason: 'Not found', code: 'media.asset.not_found' },
      ]),
    );
    expect(result.failed).toHaveLength(2);
    // The cited asset keeps its row and its bytes; the others lost both.
    expect(await driver.exists(assets[1]!.key)).toBe(true);
    expect(await driver.exists(assets[0]!.key)).toBe(false);
    expect(await engine.repositories.media.findAll({}, {})).toHaveLength(1);
  });

  it('an asset the bridge leaves unanswered is refused, and nothing is deleted', async () => {
    const assets = await upload(3);
    unanswered.add(assets[1]!.id);

    await expect(engine.repositories.media.usageOf(assets.map((a) => a.id))).rejects.toMatchObject({
      code: 'media.usage.unanswered',
      message: expect.stringContaining(assets[1]!.id),
    });
    await expect(engine.repositories.media.hardDeleteMany(assets.map((a) => a.id))).rejects.toMatchObject({ code: 'media.usage.unanswered' });
    await expect(engine.repositories.media.hardDelete(assets[1]!.id)).rejects.toMatchObject({ code: 'media.usage.unanswered' });
    for (const asset of assets) expect(await driver.exists(asset.key)).toBe(true);
    expect(await engine.repositories.media.findAll({}, {})).toHaveLength(3);
  });

  it('unusedCandidates checks its page with one bridge call and drops the cited assets', async () => {
    const assets = await upload(5);
    referenced.add(assets[0]!.id);
    referenced.add(assets[3]!.id);

    const page = await engine.repositories.media.unusedCandidates({ before: new Date(Date.now() + 60_000), limit: 5 }, {});

    expect(usageOf).toHaveBeenCalledTimes(1);
    expect(page.data.map((m) => String(m._id)).sort()).toEqual([assets[1]!.id, assets[2]!.id, assets[4]!.id].sort());
    expect(page.next).toBeNull();
  });

  it('refuses a question over the maximum or naming an id twice, before any read', async () => {
    const [asset] = await upload(1);
    commands.length = 0;
    const ids = Array.from({ length: MEDIA_USAGE_MAX_IDS + 1 }, () => String(new mongoose.Types.ObjectId()));

    await expect(engine.repositories.media.usageOf(ids)).rejects.toThrow(/at most 1000/);
    await expect(engine.repositories.media.hardDeleteMany(ids)).rejects.toThrow(/at most 1000/);
    await expect(engine.repositories.media.usageOf([asset!.id, asset!.id])).rejects.toThrow(/same id twice/);
    expect(commands).toEqual([]);
    expect(usageOf).not.toHaveBeenCalled();
  });

  it('bind refuses a usage bridge that only has the single-asset inUse', async () => {
    await expect(
      bindMediaFlat({
        connection,
        driver,
        suppressWarnings: true,
        processing: { enabled: false },
        bridges: { usage: { inUse: async () => false } as never },
      }),
    ).rejects.toThrow(/usageOf\(assets, context\)/);
  });
});
