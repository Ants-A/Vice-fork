import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';

const source = stripTypeScriptTypes(await readFile(new URL('../../ui-src/lib/audioSync.ts', import.meta.url), 'utf8'));
const {previewNeedsSeek} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('ordinary playback tolerates small drift and spaces out corrections', () => {
  assert.equal(previewNeedsSeek(0.2, false, 2000), false);
  assert.equal(previewNeedsSeek(-0.2, false, 2000), false);
  assert.equal(previewNeedsSeek(0.5, false, 100), false);
  assert.equal(previewNeedsSeek(-0.5, false, 2000), true);
});

test('a user-initiated seek immediately aligns the preview when needed', () => {
  assert.equal(previewNeedsSeek(-0.1, true, 10), true);
  assert.equal(previewNeedsSeek(0.02, true, Infinity), false);
});
