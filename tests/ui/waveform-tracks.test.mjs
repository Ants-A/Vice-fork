import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';

const source = stripTypeScriptTypes(await readFile(new URL('../../ui-src/lib/waveformTracks.ts', import.meta.url), 'utf8'));
const {trimWaveformTracks} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('trim prefers the compatibility mix and otherwise includes every source', () => {
  assert.deepEqual(trimWaveformTracks([]), []);
  assert.deepEqual(trimWaveformTracks([{index: 0, title: 'Device'}, {index: 1, title: 'Microphone'}]), [0, 1]);
  assert.deepEqual(trimWaveformTracks([{index: 0, title: ' Mix '}, {index: 1, title: 'Device'}, {index: 2, title: 'Microphone'}]), [0]);
  assert.deepEqual(trimWaveformTracks([{index: 0, title: 'Mix'}]), [0]);
  assert.deepEqual(trimWaveformTracks([{index: 0, title: 'Mix'}, {index: 1, title: 'Microphone'}]), [0, 1]);
  assert.deepEqual(trimWaveformTracks([{index: 0, title: 'Device'}, {index: 1, title: 'Mix'}, {index: 2, title: 'Microphone'}]), [0, 1, 2]);
  assert.deepEqual(trimWaveformTracks([{index: 0, title: 'Mixer'}, {index: 1, title: 'Microphone'}]), [0, 1]);
});
