import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';

const source = stripTypeScriptTypes(await readFile(new URL('../../ui-src/lib/audioSync.ts', import.meta.url), 'utf8'));
const {audioSync} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('moderate drift is corrected gradually without repeated seeks', () => {
  assert.equal(audioSync(10, 9.8, 1, false).seek, null);
  assert(Math.abs(audioSync(10, 9.8, 1, false).rate - 1.04) < 1e-10);
  assert(Math.abs(audioSync(10, 10.2, 1, false).rate - 0.96) < 1e-10);
  assert.deepEqual(audioSync(10, 9.98, 1, false), {seek: null, rate: 1});
});

test('large jumps seek once, never restart an in-flight seek', () => {
  assert.equal(audioSync(10, 7, 1, false).seek, 10);
  assert.equal(audioSync(10, 7, 1, true).seek, null);
  assert.equal(audioSync(10, 7, 1.5, false).rate, 1.5);
});
