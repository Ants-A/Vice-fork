import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';

const source = stripTypeScriptTypes(await readFile(new URL('../../ui-src/lib/favoriteFilter.ts', import.meta.url), 'utf8'));
const {filterFavorites} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('favorite selection preserves order and returns the original list when disabled', () => {
  const items = [{slug: 'a', favorite: true}, {slug: 'b', favorite: false}, {slug: 'c', favorite: true}];
  assert.equal(filterFavorites(items, false), items);
  assert.deepEqual(filterFavorites(items, true), [items[0], items[2]]);
});

test('favorite selection reads each item only once, even for large libraries', () => {
  let reads = 0;
  const items = Array.from({length: 5000}, (_, i) => ({get favorite() { reads++; return i % 2 === 0; }}));
  assert.equal(filterFavorites(items, true).length, 2500);
  assert.equal(reads, items.length);
});
