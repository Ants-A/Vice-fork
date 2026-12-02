import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
const source = stripTypeScriptTypes(await readFile(new URL('../../ui-src/lib/startup.ts', import.meta.url), 'utf8'));
const startup = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => {resolve = a; reject = b;}); return {promise, resolve, reject}; };

test('startup opens the shell before slow library requests finish and applies each result independently', async () => {
  const clips = deferred(), images = deferred(), playlists = deferred();
  const events = [];
  const done = startup.loadInitialState({
    config: async () => 'config', status: async () => 'status',
    clips: () => clips.promise, images: () => images.promise, playlists: () => playlists.promise,
    onReady: (config, status) => events.push(['ready', config, status]),
    onList: (kind, list) => events.push([kind, list]),
    onError: (kind, error) => events.push(['error', kind, error.message]),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, [['ready', 'config', 'status']]);
  images.resolve(['image']); clips.reject(new Error('offline')); playlists.resolve(['playlist']);
  await done;
  assert.deepEqual(events, [['ready', 'config', 'status'], ['images', ['image']], ['error', 'clips', 'offline'], ['playlists', ['playlist']]]);
});

test('a failed shell request reports the error without suppressing library data', async () => {
  const events = [];
  await startup.loadInitialState({
    config: async () => { throw new Error('config unavailable'); }, status: async () => 'status',
    clips: async () => ['clip'], images: async () => null, playlists: async () => [],
    onReady: () => events.push('ready'),
    onList: kind => events.push(kind),
    onError: (kind, error) => events.push(`${kind}: ${error.message}`),
  });
  assert.ok(events.includes('shell: config unavailable'));
  assert.ok(events.includes('clips'));
  assert.ok(events.includes('playlists'));
  assert.ok(!events.includes('ready'));
  assert.ok(!events.includes('images'));
});
