import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
const source = stripTypeScriptTypes(await readFile(new URL('../../ui-src/lib/startup.ts', import.meta.url), 'utf8'));
const {retryFailedLists, listErrorMessage, clearListError} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('failed startup lists retry independently', async () => {
  const events = [];
  await retryFailedLists(['clips', 'images', 'playlists'], {
    clips: async () => { throw new Error('offline'); },
    images: async () => ['image'], playlists: async () => [],
    onList: (kind, list) => events.push([kind, list]),
    onError: (kind, error) => events.push(['error', kind, error.message]),
  });
  assert.deepEqual(events, [['error', 'clips', 'offline'], ['images', ['image']], ['playlists', []]]);
});

test('list errors remain visible until each failed list recovers', () => {
  const errors = {clips: 'offline', images: 'unavailable'};
  assert.equal(listErrorMessage(errors), 'clips: offline; images: unavailable');
  const remaining = clearListError(errors, 'clips');
  assert.equal(listErrorMessage(remaining), 'images: unavailable');
  assert.equal(listErrorMessage(clearListError(remaining, 'images')), null);
  assert.deepEqual(errors, {clips: 'offline', images: 'unavailable'});
});

test('a stale null retry result does not report recovery', async () => {
  const events = [];
  await retryFailedLists(['images'], {
    clips: async () => [], images: async () => null, playlists: async () => [],
    onList: kind => events.push(kind), onError: kind => events.push(kind),
  });
  assert.deepEqual(events, []);
});
