import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION, type OutcomeTally, type SnapshotManifest } from '@classolek/shared';
import { MemoryObjectStore, getJson } from '../checkpoint/object-store.js';
import type { ModWeightsSummary } from '../crafting/mod-weights.js';
import { CraftingStepError, type CraftingSummary } from '../crafting/crafting-data.js';
import {
  writeCraftingDataFailure,
  writeCraftingDataStatus,
  writeModWeightsFailure,
  writeModWeightsStatus,
  writeEconomyStatus,
  writeRosterStatus,
  writeSnapshotStatus,
  writeTradeListsStatus,
  type StatusContext,
} from './status.js';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();

function setup(): { ctx: StatusContext; at: (minutes: number) => StatusContext; logs: string[] } {
  const store = new MemoryObjectStore();
  const logs: string[] = [];
  const at = (minutes: number): StatusContext => ({
    store,
    game: 'poe1',
    now: () => T0 + minutes * 60_000,
    runId: '42',
    log: (message) => logs.push(message),
  });
  return { ctx: at(0), at, logs };
}

function manifest(ok: number, overrides: Partial<SnapshotManifest> = {}): SnapshotManifest {
  const outcomes: OutcomeTally = {
    pending: 100 - ok,
    ok,
    private: 0,
    dead: 0,
    retryable: 0,
    skipped: 0,
  };
  return {
    schemaVersion: SCHEMA_VERSION,
    snapshotId: 's1',
    league: 'Standard',
    depth: 100,
    phase: 'collecting',
    ladderCapturedAt: iso(0),
    totalCharacters: 100,
    outcomes,
    ...overrides,
  };
}

const read = (ctx: StatusContext, name: string) =>
  getJson<Record<string, unknown>>(ctx.store, `status/poe1/${name}.json`);

describe('writeSnapshotStatus', () => {
  it('moves `at` only when a run resolved characters', async () => {
    const { at } = setup();
    await writeSnapshotStatus(at(0), manifest(10));
    await writeSnapshotStatus({ ...at(10), runId: '43' }, manifest(10));
    expect(await read(at(0), 'snapshots')).toMatchObject({
      at: iso(0),
      checkedAt: iso(10),
      added: 10,
      resolved: 10,
      runId: '42',
    });
    await writeSnapshotStatus(at(40), manifest(25));
    expect(await read(at(0), 'snapshots')).toMatchObject({ at: iso(40), added: 15, resolved: 25 });
  });

  it('counts a new snapshot from zero, and not as progress while it is empty', async () => {
    const { at } = setup();
    await writeSnapshotStatus(at(0), manifest(90));
    await writeSnapshotStatus(at(10), manifest(0, { snapshotId: 's2' }));
    expect(await read(at(0), 'snapshots')).toMatchObject({
      at: iso(0),
      snapshotId: 's2',
      added: 0,
    });
    await writeSnapshotStatus(at(20), manifest(4, { snapshotId: 's2' }));
    expect(await read(at(0), 'snapshots')).toMatchObject({ at: iso(20), added: 4 });
  });

  it('writes nothing without a snapshot, or before the first result', async () => {
    const { ctx } = setup();
    await writeSnapshotStatus(ctx, undefined);
    await writeSnapshotStatus(ctx, manifest(0));
    expect(await read(ctx, 'snapshots')).toBeUndefined();
  });
});

describe('the other statuses', () => {
  it('a roster capture that stopped early is not a result', async () => {
    const { ctx } = setup();
    const summary = { requests: 1, rosterSize: 5, rosterAdded: 0, rosterRefreshed: 0 };
    await writeRosterStatus(ctx, 'Standard', { ...summary, stopReason: 'aborted' });
    expect(await read(ctx, 'roster')).toBeUndefined();
    await writeRosterStatus(ctx, 'Standard', { ...summary, stopReason: 'built' });
    expect(await read(ctx, 'roster')).toMatchObject({ at: iso(0), characters: 5 });
  });

  it('an economy pass counts only when every league was written', async () => {
    const { ctx } = setup();
    const league = (name: string, written: boolean) => ({
      league: name,
      categoriesFetched: 1,
      failures: [],
      written,
    });
    await writeEconomyStatus(ctx, {
      requestCount: 2,
      leagues: [league('A', true), league('B', false)],
    });
    expect(await read(ctx, 'economy')).toBeUndefined();
    await writeEconomyStatus(ctx, { requestCount: 1, leagues: [league('A', true)] });
    expect(await read(ctx, 'economy')).toMatchObject({ leagues: ['A'] });
  });

  it('a league without prices does not hold the economy status back', async () => {
    const { ctx } = setup();
    const none = { categoriesFetched: 0, failures: [], written: false };
    await writeEconomyStatus(
      { ...ctx, game: 'poe2' },
      {
        requestCount: 3,
        leagues: [
          { ...none, league: 'A', written: true },
          { ...none, league: 'B', empty: true },
        ],
      },
    );
    expect(await getJson(ctx.store, 'status/poe2/economy.json')).toMatchObject({ leagues: ['A'] });
    expect(await read(ctx, 'economy')).toBeUndefined();
  });

  it('trade lists count their entries, and a paused run is not a result', async () => {
    const { ctx } = setup();
    await writeTradeListsStatus(ctx, { paused: true });
    expect(await read(ctx, 'trade-lists')).toBeUndefined();
    await writeTradeListsStatus(ctx, { paused: false, filters: 2, stats: 3 });
    expect(await read(ctx, 'trade-lists')).toEqual({
      at: iso(0),
      runId: '42',
      filters: 2,
      stats: 3,
    });
  });

  it('a failed write is logged and does not fail the run', async () => {
    const { ctx, logs } = setup();
    ctx.store.put = () => Promise.reject(new Error('R2 down'));
    await writeEconomyStatus(ctx, {
      requestCount: 1,
      leagues: [{ league: 'A', categoriesFetched: 1, failures: [], written: true }],
    });
    expect(logs).toEqual(['status/poe1/economy.json not written: unexpected Error']);
  });
});

describe('writeCraftingDataStatus', () => {
  const summary = { version: 'v1', changed: true } as CraftingSummary;

  it('keeps the last good result beside a failure, until a run works again', async () => {
    const { at } = setup();
    await writeCraftingDataStatus(at(0), summary);
    const failed = { ...at(10), runId: '43' };
    await writeCraftingDataFailure(failed, new CraftingStepError('icons', new Error('no')));
    expect(await read(at(0), 'crafting-data')).toEqual({
      at: iso(0),
      runId: '42',
      version: 'v1',
      changed: true,
      lastFailure: { at: iso(10), runId: '43', step: 'icons', error: 'no' },
    });
    await writeCraftingDataStatus(at(20), summary);
    expect(await read(at(0), 'crafting-data')).not.toHaveProperty('lastFailure');
  });

  it('has no `at` before the first good run', async () => {
    const { ctx } = setup();
    await writeCraftingDataFailure(ctx, new Error('no'));
    expect(await read(ctx, 'crafting-data')).toEqual({
      lastFailure: { at: iso(0), runId: '42', step: null, error: 'no' },
    });
  });
});

describe('writeModWeightsStatus', () => {
  it('keeps the last good result, and names only what is meant for everybody', async () => {
    const { at } = setup();
    await writeModWeightsStatus(at(0), { version: 'v1' } as ModWeightsSummary);
    await writeModWeightsFailure(at(10), new Error('text of the source'));
    expect(await read(at(0), 'mod-weights')).toEqual({
      at: iso(0),
      runId: '42',
      version: 'v1',
      lastFailure: { at: iso(10), runId: '42', error: 'unexpected Error' },
    });
  });
});
