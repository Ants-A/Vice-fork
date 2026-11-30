#!/usr/bin/env python3
"""Exercise synthetic playback in WebKitGTK, routed to a private null sink."""
import json
import os
import sys
import time

import gi
gi.require_version('Gtk', '3.0')
gi.require_version('WebKit2', '4.1')
from gi.repository import GLib, Gtk, WebKit2

level = int(os.environ.get('VICE_TEST_LEVEL', '100'))
rapid = os.environ.get('VICE_TEST_RAPID') == '1'
manager = WebKit2.UserContentManager()
instrument = """
const originalGain = AudioContext.prototype.createGain;
AudioContext.prototype.createGain = function() {
  const gain = originalGain.call(this), connect = gain.connect.bind(gain);
  const analyser = this.createAnalyser(); analyser.fftSize = 2048;
  gain.connect = function(destination) {
    connect(analyser); analyser.connect(destination);
    window.testAnalyser = analyser; window.testGain = gain;
    return destination;
  };
  return gain;
};
localStorage.setItem('vice_tutorial_shown', '1');
localStorage.setItem('vice_whats_new_seen', '2.17.0');
localStorage.setItem('vice-muted', '0');
localStorage.setItem('vice-volume', '1');
"""
manager.add_script(WebKit2.UserScript.new(instrument, WebKit2.UserContentInjectedFrames.TOP_FRAME,
                                        WebKit2.UserScriptInjectionTime.START, None, None))
view = WebKit2.WebView.new_with_user_content_manager(manager)
view.set_is_muted(False)
window = Gtk.Window(title='Vice isolated native audio test')
window.set_default_size(1280, 820)
window.add(view)
script = r'''(() => {
  if (location.protocol !== 'http:') return JSON.stringify({stage: 0});
  const s = window.__audioTest ??= {stage: 0, samples: []};
  if (s.stage === 0) {
    const nav = Array.from(document.querySelectorAll('.nav-item')).find(b => b.textContent.toLowerCase().includes('all clips'));
    if (nav && !document.querySelector('.tutorial')) { nav.click(); s.stage = 1; }
  }
  if (s.stage === 1) {
    const card = Array.from(document.querySelectorAll('.screen-keepalive:not([hidden]) .clip-card'))
      .find(c => c.querySelector('.clip-name')?.textContent === 'Vice_Clip_1');
    if (card) { card.querySelector('.clip-thumb').click(); s.stage = 2; }
  }
  const video = document.querySelector('.viewer-video');
  if (s.stage === 2 && video?.readyState >= 2 && video.currentTime > .5) {
    const wave = document.querySelector('.viewer-source-wave svg');
    const seek = document.querySelector('.viewer-source-wave input[type=range]');
    if (seek && !seek.disabled && wave?.querySelectorAll('rect').length === 160) {
      const rect = wave.getBoundingClientRect();
      s.waveform = {bars: wave.querySelectorAll('rect').length, width: rect.width, height: rect.height,
        stroke: getComputedStyle(wave.querySelector('rect')).stroke};
      video.pause();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(seek, '4');
      seek.dispatchEvent(new Event('input', {bubbles: true}));
      s.stage = 2.5;
    }
  }
  if (s.stage === 2.5 && video?.paused && Math.abs(video.currentTime - 4) < .15) {
    const wrapper = document.querySelector('.viewer-source-wave'), marker = wrapper.querySelector('.viewer-source-playhead');
    const bounds = wrapper.getBoundingClientRect(), point = marker.getBoundingClientRect();
    const offset = Math.abs(point.left + point.width / 2 - bounds.left - bounds.width * .25);
    if (offset < 2) {
      const probe = document.createElement('span'); probe.style.color = 'var(--color-accent)'; wrapper.append(probe);
      const accent = getComputedStyle(probe).color; probe.remove();
      s.seek = {paused: video.paused, offset, color: getComputedStyle(marker).backgroundColor, fill: getComputedStyle(wrapper.querySelector('svg rect')).fill, accent, background: getComputedStyle(wrapper).backgroundImage};
      const input = document.querySelector('.viewer-source-percent input');
      const set = value => { input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', {bubbles: true})); input.blur(); };
      set(__LEVEL__);
      if (__RAPID__) setTimeout(() => set('99'), 10);
      void video.play().catch(() => {});
      s.started = performance.now(); s.stage = 3;
    }
  }
  if (s.stage === 3 && video) {
    const data = new Float32Array(2048);
    window.testAnalyser?.getFloatTimeDomainData(data);
    s.samples.push({time: video.currentTime, rms: Math.sqrt(data.reduce((sum, x) => sum + x*x, 0) / data.length)});
    s.gain = window.testGain?.gain.value;
    s.rangeValue = document.querySelector('.viewer-source-percent input')?.value;
    s.percentValue = document.querySelector('.viewer-source-percent input')?.value;
    if (performance.now() - s.started > 7000) s.stage = 4;
  }
  return JSON.stringify(s);
})()'''.replace('__LEVEL__', json.dumps(str(level))).replace('__RAPID__', 'true' if rapid else 'false')

started = time.monotonic()
busy = False
result = {'error': 'timed out'}
def evaluated(webview, task, _data):
    global busy, result
    busy = False
    try:
        result = json.loads(webview.evaluate_javascript_finish(task).to_string())
        if result.get('stage') == 4:
            Gtk.main_quit()
    except Exception as error:
        result = {'error': str(error)}
        Gtk.main_quit()

def poll():
    global busy
    if time.monotonic() - started > 35:
        Gtk.main_quit()
        return False
    if not busy:
        busy = True
        view.evaluate_javascript(script, -1, None, None, None, evaluated, None)
    return True

view.load_uri(sys.argv[1])
window.show_all()
GLib.timeout_add(150, poll)
Gtk.main()
window.destroy()
print(json.dumps(result))
samples = result.get('samples', [])
frozen = sum(b['time'] - a['time'] < .05 for a, b in zip(samples, samples[1:]))
gain_ok = level != 400 or rapid or (result.get('gain') == 4 and sum(x['rms'] > .01 for x in samples[3:]) >= len(samples[3:]) * .9)
expected = '99' if rapid else str(level)
wave = result.get('waveform', {})
seek = result.get('seek', {})
sys.exit(0 if seek.get('paused') and seek.get('offset', 99) < 2 and seek.get('color') == 'rgb(255, 255, 255)' and seek.get('fill') == seek.get('accent') and seek.get('background', '').startswith('linear-gradient(') and wave.get('stroke') == 'rgb(0, 0, 0)' and result.get('rangeValue') == expected and result.get('percentValue') == expected and wave.get('bars') == 160 and wave.get('width', 0) > 100 and wave.get('height', 0) > 0 and result.get('stage') == 4 and len(samples) >= 10 and frozen <= 1 and gain_ok else 1)
