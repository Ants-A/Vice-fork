import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';

const source = stripTypeScriptTypes(await readFile(new URL('../../ui-src/lib/types.ts', import.meta.url), 'utf8'));
const {imageTitle} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('image titles strip supported extensions case-insensitively', () => {
  for (const ext of ['PNG', 'JPEG', 'JPG', 'WEBP', 'GIF', 'BMP', 'AVIF']) {
    assert.equal(imageTitle({name: `Holiday.photo.${ext}`}), 'Holiday.photo');
  }
  assert.equal(imageTitle({name: 'notes.svg'}), 'notes.svg');
});
