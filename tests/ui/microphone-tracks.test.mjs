import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';

const source = stripTypeScriptTypes(await readFile(new URL('../../ui-src/lib/microphoneTracks.ts', import.meta.url), 'utf8'));
const {microphoneTrackUpgrade} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('enabling microphone upgrades legacy mixed audio using the chosen source', () => {
  assert.deepEqual(microphoneTrackUpgrade(true, false, [], 'device:headset.monitor', 'gsr'), {audio_tracks: ['device:headset.monitor'], audio_tracks_mix_first: true});
  assert.deepEqual(microphoneTrackUpgrade(true, false, [], '', 'auto'), {audio_tracks: ['default_output'], audio_tracks_mix_first: true});
  assert.deepEqual(microphoneTrackUpgrade(true, false, [], 'device:headset.monitor', 'ffmpeg'), {audio_tracks: ['default_output'], audio_tracks_mix_first: true});
});

test('existing custom tracks, already enabled mic, and disabling mic remain unchanged', () => {
  assert.equal(microphoneTrackUpgrade(true, false, ['app:game'], 'default_output', 'gsr'), null);
  assert.equal(microphoneTrackUpgrade(true, true, [], 'default_output', 'gsr'), null);
  assert.equal(microphoneTrackUpgrade(false, true, [], 'default_output', 'gsr'), null);
  assert.equal(microphoneTrackUpgrade(true, false, ['default_output'], 'default_output', 'gsr'), null);
});

test('enabling while desktop capture is off retains its source for later', () => {
  // The desktop toggle does not remove the stored source: the recorder filters
  // it while capture is off and uses it again when capture is enabled.
  const upgraded = microphoneTrackUpgrade(true, false, [], 'device:speakers.monitor', 'gsr');
  assert.deepEqual(upgraded.audio_tracks, ['device:speakers.monitor']);
  assert.equal(upgraded.audio_tracks_mix_first, true);
});

test('microphone is separated from legacy and custom source groups', () => {
  assert.deepEqual(microphoneTrackUpgrade(true, false, [], 'default_output|default_input', 'gsr'), {audio_tracks: ['default_output'], audio_tracks_mix_first: true});
  assert.deepEqual(microphoneTrackUpgrade(true, false, [], 'default_input', 'gsr'), {audio_tracks: ['default_input'], audio_tracks_mix_first: true});
  assert.deepEqual(microphoneTrackUpgrade(true, false, ['app:game|device:mic', 'app:chat'], '', 'gsr', 'device:mic', false), {audio_tracks: ['app:game', 'app:chat', 'device:mic'], audio_tracks_mix_first: false});
  assert.deepEqual(microphoneTrackUpgrade(true, false, ['default_output|default_input', 'default_input'], '', 'gsr', 'default_input', true), {audio_tracks: ['default_output', 'default_input'], audio_tracks_mix_first: true});
});
