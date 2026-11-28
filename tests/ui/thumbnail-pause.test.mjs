import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
const source = stripTypeScriptTypes(await readFile(new URL('../../ui-src/lib/thumbnailPause.ts', import.meta.url), 'utf8'));
const {ThumbnailPause} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('one cooldown pauses retries until the player has been closed for 250ms', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const pause = new ThumbnailPause();
  const states = [];
  const unsubscribe = pause.subscribe(() => states.push(pause.getSnapshot()));
  pause.setPaused(true);
  pause.setPaused(false);
  t.mock.timers.tick(200);
  pause.setPaused(true);
  t.mock.timers.tick(1000);
  assert.deepEqual(states, [true]);
  pause.setPaused(false);
  t.mock.timers.tick(249);
  assert.equal(pause.getSnapshot(), true);
  t.mock.timers.tick(1);
  assert.deepEqual(states, [true, false]);
  unsubscribe();
  pause.setPaused(true);
  assert.deepEqual(states, [true, false]);
  pause.dispose();
});
