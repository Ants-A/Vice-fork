import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const boot = readFileSync('vice/ui/scripts/boot.js', 'utf8');
function run(theme, response, status = 200) {
  const values = new Map([['vice-theme', theme], ['vice-custom-base', '#123456']]);
  class XMLHttpRequest {
    open() {}
    send() { this.status = status; this.responseText = JSON.stringify(response); }
  }
  runInNewContext(boot, {XMLHttpRequest, localStorage: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  }});
  return values;
}
test('boot refreshes Matugen colors before the app starts', () => {
  const values = run('matugen', {color: '#ff0000'});
  assert.equal(values.get('vice-custom-accent'), '#ff0000');
  assert.match(values.get('vice-custom-bg'), /^#[0-9a-f]{6}$/i);
  assert.notEqual(values.get('vice-custom-base'), '#123456');
});
test('boot preserves cached colors when Matugen is unavailable or not selected', () => {
  assert.equal(run('matugen', {}, 500).get('vice-custom-base'), '#123456');
  assert.equal(run('custom', {color: '#ff0000'}).get('vice-custom-base'), '#123456');
});
