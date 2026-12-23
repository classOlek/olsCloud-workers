import { expect, it } from 'vitest';
import { gamePrefix } from '@classolek/shared';
import { MemoryObjectStore, listKeys, prefixedStore } from './object-store.js';

const body = new Uint8Array([1]);

it('keeps the games apart where their keys are the same', async () => {
  const bucket = new MemoryObjectStore();
  const poe1 = prefixedStore(bucket, gamePrefix('poe1'));
  const poe2 = prefixedStore(bucket, gamePrefix('poe2'));
  await poe1.put('state/Standard/roster.json', body);
  await poe2.put('state/Standard/roster.json', body);
  await poe2.put('state/Dawn/roster.json', body);

  expect(bucket.keys()).toEqual([
    'state/Standard/roster.json',
    'poe2/state/Standard/roster.json',
    'poe2/state/Dawn/roster.json',
  ]);
  expect(await listKeys(poe1, 'state/')).toEqual(['state/Standard/roster.json']);
  expect(await listKeys(poe2, 'state/')).toEqual([
    'state/Standard/roster.json',
    'state/Dawn/roster.json',
  ]);
  await poe2.delete('state/Standard/roster.json');
  expect(await poe2.get('state/Standard/roster.json')).toBeUndefined();
  expect(await poe1.get('state/Standard/roster.json')).toEqual(body);
});
