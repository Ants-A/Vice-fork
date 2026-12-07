#!/usr/bin/env node
// Real UI -> isolated Rust daemon -> FFmpeg WebM preview -> Chromium playback.
// Requires Node 22+, FFmpeg, a built vice binary/UI, and Chromium, Brave or Helium.
// Unexpected browser-initiated reloads are failures with CDP diagnostics, never
// retried: some Helium headless builds reload new tabs during browser startup.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const binary = path.resolve(process.env.VICE_SMOKE_BINARY || path.join(repo, 'target/debug/vice'));
const browserBinary = process.env.VICE_SMOKE_BROWSER || ['chromium', 'chromium-browser', 'google-chrome', 'brave', 'brave-browser', 'helium-browser'].find(name => spawnSync('which', [name]).status === 0);
assert(browserBinary, 'Set VICE_SMOKE_BROWSER to a Chromium-compatible browser executable.');
await fs.access(binary);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vice-player-smoke-'));
const screenshot = process.env.VICE_SMOKE_SCREENSHOT || path.join(os.tmpdir(), 'vice-player-smoke.png');
let daemon, browser, cdp;
let daemonLog = '', browserLog = '';
const diagnostics = [];
const continuitySmoke = process.env.VICE_SMOKE_AUDIO_CONTINUITY === '1';
const original = continuitySmoke || ["auto", "original"].includes(process.env.VICE_SMOKE_MODE);
const autoPreview = original;
const forceWebm = !autoPreview && process.env.VICE_SMOKE_MODE !== "small";
const previewQuery = forceWebm ? "webm" : "small";
const activity = [];
let mainNavigations = 0;
let viewerOpened = false;
let unexpectedReload = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function until(fn, message, timeout = 30000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    if (unexpectedReload) throw new Error('Browser unexpectedly reloaded the main document during playback');
    try { const value = await fn(); if (value) return value; } catch (error) { last = error; }
    await delay(100);
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
}
class CDP {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.next = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = once(this.socket, 'open');
    this.socket.addEventListener('message', ({data}) => {
      const packet = JSON.parse(String(data));
      if (packet.id) {
        const pending = this.pending.get(packet.id);
        if (!pending) return;
        this.pending.delete(packet.id);
        clearTimeout(pending.timer);
        if (packet.error) pending.reject(new Error(JSON.stringify(packet.error)));
        else pending.resolve(packet.result);
      } else for (const handler of this.listeners.get(packet.method) || []) handler(packet.params);
    });
  }
  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(handler);
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }, 45000);
      this.pending.set(id, {resolve, reject, timer});
      this.socket.send(JSON.stringify({id, method, params}));
    });
  }
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }
  close() {
    this.socket.close();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('CDP closed')); }
    this.pending.clear();
  }
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([once(child, 'exit').catch(() => {}), delay(5000)]);
  if (child.exitCode === null) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
}
try {
  for (const name of ['run', 'clips', 'images', 'bin', 'tmp']) await fs.mkdir(path.join(root, name));
  const supplied = process.env.VICE_SMOKE_MEDIA;
  const audioSmoke = process.env.VICE_SMOKE_AUDIO === '1';
  const fixtureArgs = audioSmoke ? ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000', '-t', '8', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-filter:a:0', "volume='if(lt(mod(t,4),2),0.15,1)':eval=frame", '-filter:a:1', "volume='if(lt(mod(t,4),2),1,0.15)':eval=frame", '-metadata:s:a:0', 'title=Device', '-metadata:s:a:1', 'title=Microphone', '-movflags', '+faststart'] : supplied && process.env.VICE_SMOKE_REMOTE_SOURCE === '1'
    ? ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15', '-t', '8', '-c:v', 'libx265', '-x265-params', 'pools=none:frame-threads=1:log-level=error', '-threads', '1', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']
    : supplied ? ['-i', supplied, '-t', '8', '-map', '0:v:0', '-c', 'copy', '-movflags', '+faststart']
    : ['-f', 'lavfi', '-i', `testsrc2=size=${original ? '1280x720:rate=60' : '320x180:rate=15'}`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', process.env.VICE_NATIVE_AUDIO_TEST === '1' ? '16' : continuitySmoke ? '30' : '8', '-c:v', 'libx264', '-preset', 'ultrafast', ...(original && !continuitySmoke ? ['-b:v', '45M', '-minrate', '45M', '-maxrate', '45M', '-bufsize', '90M', '-x264-params', 'nal-hrd=cbr:force-cfr=1'] : []), '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart'];
  if (process.env.VICE_SMOKE_AUDIO_MIX === '1') {
    assert(audioSmoke, 'mixed audio smoke needs VICE_SMOKE_AUDIO=1');
    const index = fixtureArgs.indexOf('2:a');
    fixtureArgs.splice(index, 1, '1:a', '-map', '2:a');
    fixtureArgs[fixtureArgs.indexOf('title=Device')] = 'title=Mix';
    fixtureArgs[fixtureArgs.indexOf('title=Microphone')] = 'title=Device';
    fixtureArgs.push('-metadata:s:a:2', 'title=Microphone',
      '-metadata:s:a:0', 'handler_name=Mix', '-metadata:s:a:1', 'handler_name=Device',
      '-metadata:s:a:2', 'handler_name=Microphone');
    if (process.env.VICE_SMOKE_MIX_NONDEFAULT === '1') {
      fixtureArgs.push('-disposition:a:0', '0', '-disposition:a:1', 'default');
    }
  }
  const fixture = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...fixtureArgs, '-y', path.join(root, 'clips/smoke.mp4')], {encoding: 'utf8'});
  assert.equal(fixture.status, 0, fixture.stderr);
  if (process.env.VICE_SMOKE_AUDIO_RAPID === '1') await fs.copyFile(path.join(root, 'clips/smoke.mp4'), path.join(root, 'clips/second.mp4'));
  if (autoPreview && !supplied && !continuitySmoke && process.env.VICE_SMOKE_NO_PADDING !== '1') {
    const file = await fs.open(path.join(root, 'clips/smoke.mp4'), 'r+');
    await file.truncate(70 * 1024 * 1024);
    await file.close();
  }
  // This executable only answers capability probes and sleeps. It captures
  // no screen, audio, or input, and is never installed outside the temp tree.
  await fs.writeFile(path.join(root, 'bin/gpu-screen-recorder'), `#!/bin/sh
case "$1" in
--info) printf 'section=video_codecs\\nh264\\n'; exit 0;;
--help) printf '%s\\n' '-w -f -r -c -a -o'; exit 0;;
--list-*) exit 0;;
esac
trap 'printf partial > "$VICE_SMOKE_CLIPS/2026-replay.mp4"; sleep 2; cp "$VICE_SMOKE_FIXTURE" "$VICE_SMOKE_CLIPS/2026-replay.mp4"' USR1
trap 'exit 0' INT TERM
while :; do sleep 0.1 & wait $!; done
`, {mode: 0o755});
  const ffmpegBinary = spawnSync('which', ['ffmpeg'], {encoding: 'utf8'}).stdout.trim();
  // Slow only preview encodes to real time. Playback must start while the
  // output is still incomplete, rather than passing from a completed cache.
  await fs.writeFile(path.join(root, 'bin/ffmpeg'), `#!/bin/sh
case "$*" in
  *".vice-stream-"*) exec '${ffmpegBinary.replaceAll("'", "'\\''")}' -re "$@" ;;
  *) exec '${ffmpegBinary.replaceAll("'", "'\\''")}' "$@" ;;
esac
`, {mode: 0o755});
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const realLibrary = process.env.VICE_SMOKE_REAL_LIBRARY;
  const config = `[recording]\nbackend="gsr"\ngsr_source="native"\nbitrate_mode="fixed"\ncapture_audio=false\n${process.env.VICE_SMOKE_MIC_UPGRADE === '1' ? 'capture_microphone=false\naudio_tracks=[]\naudio_tracks_mix_first=false\n' : ''}[output]\ndirectory=${JSON.stringify(realLibrary || path.join(root, 'clips'))}\nimage_directory=${JSON.stringify(path.join(root, 'images'))}\nauto_playlist_by_game=false\ntag_clips_with_game=false\n[sharing]\nenabled=false\ncloudflare_tunnel=false\nport=${port}\n[discord]\nenabled=false\n[updates]\ncheck_on_start=false\n[hotkeys]\nclip=""\n[notifications]\nsound_volume=0.0\n${process.env.VICE_SMOKE_THUMBNAILS === '1' ? '[ui]\nthumbnail_quality="medium"\n' : ''}`;
  await fs.writeFile(path.join(root, 'config.toml'), config);
  if (process.env.VICE_SMOKE_LIVE_TAGS === '1') {
    await fs.mkdir(path.join(root,'data'), {recursive:true});
    await fs.writeFile(path.join(root,'data/playlists.json'), JSON.stringify({version:1,dismissed_auto:[],playlists:[{
      id:'auto:live-tag',kind:'auto',name:'Live tag game',game:'Live tag game',emoji:'',icon:'',edited:true,
      color1:'#ff5722',color2:'#111111',clip_slugs:[],created_at:'2026-01-01T00:00:00'
    }]}));
  }
  const env = {...process.env, VICE_SMOKE_FIXTURE: path.join(root, 'clips/smoke.mp4'), VICE_SMOKE_CLIPS: path.join(root, 'clips'), VICE_CONFIG: path.join(root, 'config.toml'), VICE_DATA_DIR: path.join(root, 'data'), VICE_CACHE_DIR: path.join(root, 'cache'), VICE_RESOURCE_DIR: path.join(repo, 'vice'), XDG_RUNTIME_DIR: path.join(root, 'run'), TMPDIR: path.join(root, 'tmp'), PATH: `${path.join(root, 'bin')}:${process.env.PATH}`};
  delete env.INVOCATION_ID; delete env.JOURNAL_STREAM;
  daemon = spawn(binary, ['start', '--no-open-ui'], {env, detached: true, stdio: ['ignore', 'pipe', 'pipe']});
  daemon.stdout.on('data', data => { daemonLog += data; }); daemon.stderr.on('data', data => { daemonLog += data; });
  await until(async () => {
    if (daemon.exitCode !== null) throw new Error(`daemon exited ${daemon.exitCode}: ${daemonLog}`);
    const response = await fetch(`${base}/api/status`); return response.ok && (await response.json()).ready;
  }, 'isolated daemon did not become ready', realLibrary ? 120000 : 30000);
  if (process.env.VICE_SMOKE_ACTIVE_SESSION_SETTINGS === '1') {
    const socket = net.createConnection(path.join(root, 'run/vice.sock'));
    await once(socket, 'connect');
    socket.write('session\n');
    const [reply] = await once(socket, 'data');
    assert.equal(String(reply).trim(), 'OK', 'synthetic session failed to start');
    socket.end();
    await until(async () => (await (await fetch(`${base}/api/status`)).json()).session_active, 'session did not start');
    const before = await (await fetch(`${base}/api/config`)).json();
    const diskBefore = await fs.readFile(path.join(root, 'config.toml'), 'utf8');
    const response = await fetch(`${base}/api/config`, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({recording:{capture_microphone:!before.recording.capture_microphone}})});
    assert.equal(response.status, 400, 'recorder changes should be rejected while a session is active');
    assert((await response.text()).includes('active recording session'), 'rejection should explain why settings could not be saved');
    assert.equal(await fs.readFile(path.join(root, 'config.toml'), 'utf8'), diskBefore, 'rejected settings must not reach disk');
    const after = await (await fetch(`${base}/api/config`)).json();
    assert.equal(after.recording.capture_microphone, before.recording.capture_microphone, 'rejected recording settings must not persist');
    assert((await (await fetch(`${base}/api/status`)).json()).session_active, 'saving settings stopped the active session');
    const unrelated = await fetch(`${base}/api/config`, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({ui:{theme:before.ui.theme === 'dark' ? 'light' : 'dark'}})});
    assert(unrelated.ok, 'unrelated settings should remain editable during a session');
    assert((await (await fetch(`${base}/api/status`)).json()).session_active, 'unrelated settings stopped the active session');
    // The fake recorder does not write a media file, so ending its session reports
    // an expected verification error while still releasing the active session.
    const stop = net.createConnection(path.join(root, 'run/vice.sock'));
    await once(stop, 'connect'); stop.write('session\n'); await once(stop, 'data'); stop.end();
    await until(async () => !(await (await fetch(`${base}/api/status`)).json()).session_active, 'session did not end');
    const retry = await fetch(`${base}/api/config`, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({recording:{capture_microphone:!before.recording.capture_microphone}})});
    assert(retry.ok, 'recording settings should save once the session ends');
    console.log(JSON.stringify({ok:true, sessionSettings:true}));
  } else   if (realLibrary) {
    assert(process.env.VICE_NATIVE_TARGET, 'real library test requires VICE_NATIVE_TARGET');
    const clips = (await (await fetch(`${base}/api/clips`)).json()).clips;
    assert(clips.some(clip => clip.name.replace(/\.[^.]+$/, '') === process.env.VICE_NATIVE_TARGET), 'target clip missing from isolated index');
    const native = spawnSync('/usr/bin/python3', [path.join(repo, 'tools/ci/native-library-smoke.py'), base], {
      encoding:'utf8', timeout:60000, env:{...process.env, GDK_BACKEND:'x11'},
    });
    assert.equal(native.status, 0, `native WebKit test failed: ${native.stdout}\n${native.stderr}`);
    console.log(JSON.stringify({ok:true, libraryCount:clips.length, nativePlayback:JSON.parse(native.stdout.trim())}, null, 2));
  } else {
  await until(async () => {
    const response = await fetch(`${base}/api/clips/smoke`); const clip = await response.json();
    return clip.duration > 7 && clip.vcodec === (supplied ? 'hevc' : 'h264');
  }, 'generated clip metadata did not become available');
  if (process.env.VICE_SMOKE_NATIVE_ONLY === '1') {
    await Promise.all(Array.from({length: 200}, (_, i) => fs.link(path.join(root, 'clips/smoke.mp4'), path.join(root, `clips/gallery-${i}.mp4`))));
    assert((await fetch(`${base}/api/library/rescan`, {method:'POST'})).ok);
    assert((await fetch(`${base}/api/trigger`, {method:'POST'})).ok);
    await until(async () => (await (await fetch(`${base}/api/clips`)).json()).clips.some(c=>c.name === 'Vice_Clip_1.mp4' && c.duration > 7), 'new clip not published', 60000);
    const native = spawnSync('/usr/bin/python3', [path.join(repo, process.env.VICE_NATIVE_AUDIO_TEST === '1' ? 'tools/ci/native-audio-smoke.py' : 'tools/ci/native-library-smoke.py'), base], {
      encoding: 'utf8', timeout: process.env.VICE_NATIVE_TRIM === '1' ? 70000 : process.env.VICE_NATIVE_WAIT === '1' ? 90000 : 45000, env: {...process.env, GDK_BACKEND:'x11', VICE_NATIVE_FIXTURE:path.join(root, 'clips/smoke.mp4'), XDG_DATA_HOME:path.join(root, 'native-data'), XDG_CACHE_HOME:path.join(root, 'native-cache'), PULSE_SERVER:process.env.VICE_NATIVE_AUDIO_TEST === '1' ? process.env.PULSE_SERVER : 'unix:/nonexistent/vice-test-muted'},
    });
    assert.equal(native.status, 0, `native WebKit test failed: ${native.stdout}\n${native.stderr}`);
    console.log(JSON.stringify({ok:true, nativePlayback:JSON.parse(native.stdout.trim())}, null, 2));
  } else {
  const browserPort = await freePort();
  browser = spawn(browserBinary, ['--headless', '--mute-audio', '--disable-gpu', '--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-default-browser-check', ...(process.env.VICE_SMOKE_EXTENSIONS === '1' ? [] : ['--disable-extensions', '--disable-component-extensions-with-background-pages']), '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${browserPort}`, `--user-data-dir=${path.join(root, 'browser')}`, 'about:blank'], {detached: true, stdio: ['ignore', 'pipe', 'pipe']});
  browser.stdout.on('data', data => { browserLog += data; }); browser.stderr.on('data', data => { browserLog += data; });
  await until(async () => (await fetch(`http://127.0.0.1:${browserPort}/json/version`)).ok, 'headless browser did not start');
  const target = await (await fetch(`http://127.0.0.1:${browserPort}/json/new?about:blank`, {method: 'PUT'})).json();
  cdp = new CDP(target.webSocketDebuggerUrl);
  await Promise.all([cdp.send('Page.enable'), cdp.send('Runtime.enable'), cdp.send('Network.enable'), cdp.send('Inspector.enable'), cdp.send('Log.enable')]);
  cdp.on('Runtime.exceptionThrown', value => diagnostics.push(value));
  cdp.on('Page.frameRequestedNavigation', value => activity.push({requestedNavigation:value}));
  cdp.on('Page.frameStartedNavigating', value => activity.push({startedNavigation:value}));
  cdp.on('Inspector.targetCrashed', value => activity.push({crash:value}));
  cdp.on('Page.frameNavigated', ({frame}) => {
    activity.push({navigation:frame.url,parent:frame.parentId,loader:frame.loaderId});
    if(!frame.parentId){mainNavigations++;if(viewerOpened&&mainNavigations>1)unexpectedReload=true;}
  });
  cdp.on('Log.entryAdded', ({entry})=>{if(entry.level==='error'||entry.level==='warning')activity.push({browserLog:entry});});
  cdp.on('Runtime.consoleAPICalled', event => {if(event.type==='error'||event.type==='warning')activity.push({console:event.type,args:event.args.map(v=>v.value||v.description)});});
  const requests = [];
  cdp.on('Network.requestWillBeSent', ({request,type,initiator,loaderId}) => {requests.push(request.url);if(type==='Document')activity.push({documentRequest:request.url,initiator,loader:loaderId});if(request.url.includes('/v/'))activity.push({mediaRequest:request.url});});
  cdp.on('Network.requestWillBeSentExtraInfo', value=>{if(value.headers['Sec-Fetch-Dest']==='document')activity.push({documentHeaders:value.headers});});
  cdp.on('Network.loadingFailed', value=>activity.push({requestFailed:value}));
  cdp.on('Network.responseReceived', ({response})=>{if(response.url.includes('/v/'))activity.push({mediaResponse:response.status,type:response.mimeType,url:response.url});});
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {source: `
    const originalCanPlay = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = function(type) {return ${forceWebm ? '/mp4|avc1|hvc1|hev1/i.test(type)' : 'false'} ? '' : originalCanPlay.call(this, type);};
    localStorage.setItem('vice_tutorial_shown','1');localStorage.setItem('vice_whats_new_seen','2.17.0');localStorage.setItem('vice-muted','1');
    window.__viceSmoke={bufferObserved:false,audio:[],audioGraphInputs:[],previewRateChanges:0};
    const audioSrc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'src');
    Object.defineProperty(HTMLMediaElement.prototype,'src',{
      ...audioSrc,
      set(value) {
        if (this instanceof HTMLAudioElement && String(value).includes('/audio-preview?') &&
            !window.__viceSmoke.audio.includes(this)) {
          window.__viceSmoke.audio.push(this);
          this.addEventListener('ratechange',()=>window.__viceSmoke.previewRateChanges++);
        }
        audioSrc.set.call(this,value);
      }
    });
    if (${process.env.VICE_SMOKE_AUDIO_PENDING === '1'}) {
      const originalPlay = HTMLMediaElement.prototype.play;
      window.__viceSmoke.holdAudioPlay = true;
      HTMLMediaElement.prototype.play = function() {
        if (this instanceof HTMLAudioElement && this.src.includes('/audio-preview?') && window.__viceSmoke.holdAudioPlay) return new Promise(() => {});
        return originalPlay.call(this);
      };
    }
    const originalSource = AudioContext.prototype.createMediaElementSource;
    AudioContext.prototype.createMediaElementSource = function(element) { window.__viceSmoke.audioGraphInputs.push(element); return originalSource.call(this, element); };
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args) { super(...args); window.__viceSmoke.socket = this; }
    };
    new MutationObserver(()=>{const bar=document.querySelector('.viewer-buffered');if(bar&&bar.getBoundingClientRect().width>0)window.__viceSmoke.bufferObserved=true;}).observe(document,{childList:true,subtree:true,attributes:true});
  `});
  // Make the waiting state reproducible even on a fast CPU and local disk.
  let thumbnailFailures = 0;
  let pausedDeletion = null;
  let failMedia = process.env.VICE_SMOKE_MEDIA_FAILURE === '1';
  const fetchPatterns = [{urlPattern: `*proxy=${previewQuery}*`, requestStage: 'Request'}];
  if (process.env.VICE_SMOKE_THUMBNAILS === '1') fetchPatterns.push({urlPattern: `${base}/t/*`, requestStage: 'Request'});
  if (process.env.VICE_SMOKE_DELETE === '1') fetchPatterns.push({urlPattern: `${base}/api/clips/*`, requestStage: 'Request'});
  if (process.env.VICE_SMOKE_SESSION_DELAY === '1') fetchPatterns.push({urlPattern: `${base}/api/clips/*/playback-session`, requestStage: 'Request'});
  if (process.env.VICE_SMOKE_NO_SESSION === '1') fetchPatterns.push({urlPattern: `${base}/api/clips/*/playback-session`, requestStage: 'Request'});
  if (process.env.VICE_SMOKE_MEDIA_DELAY === '1') fetchPatterns.push({urlPattern: `${base}/v/*`, requestStage: 'Request'});
  if (process.env.VICE_SMOKE_AUDIO_DELAY === '1' || process.env.VICE_SMOKE_AUDIO_FAILURE === '1' || process.env.VICE_SMOKE_AUDIO_RAPID === '1') fetchPatterns.push({urlPattern: `${base}/api/clips/*/audio-preview?*`, requestStage: 'Request'});
  await cdp.send('Fetch.enable', {patterns: fetchPatterns});
  cdp.on('Fetch.requestPaused', ({requestId, request}) => {
    if (process.env.VICE_SMOKE_AUDIO_FAILURE === '1' && request.url.includes('/audio-preview?')) {
      void cdp.send('Fetch.failRequest', {requestId, errorReason:'Failed'}).catch(() => {});
      return;
    }
    if ((process.env.VICE_SMOKE_AUDIO_DELAY === '1' || process.env.VICE_SMOKE_AUDIO_RAPID === '1') && request.url.includes('/audio-preview?')) {
      void delay(4000).then(() => cdp.send('Fetch.continueRequest', {requestId})).catch(() => {});
      return;
    }
    if (process.env.VICE_SMOKE_MEDIA_DELAY === '1' && request.url.startsWith(`${base}/v/`)) {
      void delay(2500).then(() => cdp.send('Fetch.continueRequest', {requestId})).catch(() => {});
      return;
    }
    if (process.env.VICE_SMOKE_NO_SESSION === '1' && request.url.endsWith('/playback-session')) {
      void cdp.send('Fetch.fulfillRequest', {requestId, responseCode:503, body:''}).catch(() => {});
      return;
    }
    if (failMedia && request.url.includes('/v/')) {
      void cdp.send('Fetch.failRequest', {requestId, errorReason: 'Failed'}).catch(() => {});
      return;
    }
    if (process.env.VICE_SMOKE_SESSION_DELAY === '1' && request.url.endsWith('/playback-session')) {
      void delay(8000).then(() => cdp.send('Fetch.continueRequest', {requestId})).catch(() => {});
      return;
    }
    if (process.env.VICE_SMOKE_DELETE === '1' && request.url.startsWith(`${base}/api/clips/`)) {
      if (request.method === 'DELETE') pausedDeletion = requestId;
      else void cdp.send('Fetch.continueRequest', {requestId}).catch(()=>{});
      return;
    }
    if (process.env.VICE_SMOKE_THUMBNAILS === '1' && request.url.startsWith(`${base}/t/`)) {
      if (thumbnailFailures++ < 2) {
        void cdp.send('Fetch.fulfillRequest', {requestId, responseCode: 503, responseHeaders: [{name:'Cache-Control',value:'no-store'}], body:''}).catch(()=>{});
      } else void cdp.send('Fetch.continueRequest', {requestId}).catch(()=>{});
    } else void delay(800).then(() => cdp.send('Fetch.continueRequest', {requestId})).catch(() => {});
  });
  await cdp.send('Page.bringToFront');
  await cdp.send('Page.navigate', {url: base});
  await until(() => cdp.evaluate(`Boolean(document.querySelector('.clip-card .clip-duration')?.textContent && !document.querySelector('.tutorial'))`), 'clip card and duration did not render');
  if (process.env.VICE_SMOKE_MIC_UPGRADE === '1') {
    const recording = async () => (await (await fetch(`${base}/api/config`)).json()).recording;
    await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='Home').click()`);
    await until(() => cdp.evaluate(`Boolean(Array.from(document.querySelectorAll('.tile')).find(b=>b.querySelector('b')?.textContent==='Microphone'))`), 'microphone tile missing');
    const mic = `Array.from(document.querySelectorAll('.tile')).find(b=>b.querySelector('b')?.textContent==='Microphone')`;
    await cdp.evaluate(`${mic}.click()`);
    await until(async () => (await recording()).capture_microphone === true, 'Home mic enable did not persist');
    let current = await recording();
    assert.deepEqual(current.audio_tracks, ['default_output']);
    assert.equal(current.audio_tracks_mix_first, true);
    assert.equal(current.capture_audio, false, 'desktop capture preference changed');
    await until(() => cdp.evaluate(`${mic}.getAttribute('aria-pressed')==='true'`), 'Home mic did not turn on');
    await cdp.evaluate(`${mic}.click()`);
    await until(async () => (await recording()).capture_microphone === false, 'Home mic disable did not persist');
    current = await recording();
    assert.deepEqual(current.audio_tracks, ['default_output']);
    const custom = await fetch(`${base}/api/config`, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({recording:{audio_tracks:['app:Example'],audio_tracks_mix_first:false}})});
    assert(custom.ok, 'custom track setup failed');
    await cdp.send('Page.reload');
    await until(() => cdp.evaluate(`Boolean(Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='Settings'))`), 'navigation did not reload');
    await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='Settings').click()`);
    const setting = `document.querySelector('[role=switch][aria-label="Capture microphone"]')`;
    await until(() => cdp.evaluate(`Boolean(${setting})`), 'Settings microphone switch missing');
    await cdp.evaluate(`${setting}.click()`);
    await until(async () => (await recording()).capture_microphone === true, 'Settings mic enable did not persist');
    current = await recording();
    assert.deepEqual(current.audio_tracks, ['app:Example']);
    assert.equal(current.audio_tracks_mix_first, false);
    await until(() => cdp.evaluate(`${setting}.getAttribute('aria-checked')==='true'`), 'Settings mic did not turn on');
    await cdp.evaluate(`${setting}.click()`);
    await until(async () => (await recording()).capture_microphone === false, 'Settings mic disable did not persist');
    assert.deepEqual((await recording()).audio_tracks, ['app:Example']);
    throw new Error('MIC_UPGRADE_SMOKE_PASSED');
  }
  if (forceWebm) assert.equal(await cdp.evaluate(`document.createElement('video').canPlayType('video/mp4; codecs="avc1.640028"')`), '');
  assert.notEqual(await cdp.evaluate(`document.createElement('video').canPlayType('video/webm; codecs="vp8, opus"')`), '');
  if (original && process.env.VICE_SMOKE_NO_THROTTLE !== '1') {
    // A large file over a link with latency must stay original and avoid any
    // conversion work. This catches the previous automatic 720p regression.
    await cdp.send('Network.emulateNetworkConditions', {offline: false, latency: 60, downloadThroughput: 12_500_000, uploadThroughput: 12_500_000});
  }
  let thumbnailRecovery = null;
  if (process.env.VICE_SMOKE_THUMBNAILS === '1') {
    await cdp.evaluate(`document.querySelector('.clip-card').scrollIntoView({block:'center'})`);
    const began = Date.now();
    await until(() => cdp.evaluate(`(()=>{const image=document.querySelector('.clip-thumb img');return image?.complete&&image.naturalWidth>0;})()`), 'thumbnail did not recover from transient busy responses', 5000);
    const dimensions = await cdp.evaluate(`(()=>{const image=document.querySelector('.clip-thumb img');return {width:image.naturalWidth,height:image.naturalHeight};})()`);
    assert(dimensions.width <= 320 && dimensions.height <= 180, `thumbnail remains oversized: ${JSON.stringify(dimensions)}`);
    assert(thumbnailFailures >= 3, 'two busy thumbnail responses should have been retried');
    thumbnailRecovery = {ms:Date.now()-began,...dimensions};
  }
  viewerOpened=true;
  const openedAt = Date.now();
  await cdp.evaluate(`document.querySelector('.clip-card .clip-thumb').click()`);
  const activePreview = `window.__viceSmoke.audio.at(-1)`;
  const onlyPreviewPlaying = `window.__viceSmoke.audio.filter(a=>!a.paused&&!a.muted).length===1 && !${activePreview}?.muted && !${activePreview}?.paused`;
  const previewGraphInputs = () => cdp.evaluate('window.__viceSmoke.audioGraphInputs.length');
  if (process.env.VICE_SMOKE_AUDIO_MIX === '1') {
    if (process.env.VICE_SMOKE_MIX_NONDEFAULT === '1') {
      await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
      await until(() => cdp.evaluate(`${onlyPreviewPlaying} && document.querySelectorAll('.viewer-source-percent input:not(:disabled)').length===2`), 'non-default Mix must use one native preview', 30000);
      assert.equal(await previewGraphInputs(), 0, 'preview must bypass the Web Audio graph');
      throw new Error('AUDIO_MIX_NONDEFAULT_SMOKE_PASSED');
    }
    await until(() => cdp.evaluate(`document.querySelectorAll('.viewer-source-percent input:not(:disabled)').length === 2`), 'mix source controls did not become ready');
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').paused && !document.querySelector('.viewer-video').muted`), 'native mix did not play');
    assert.equal(await cdp.evaluate(`window.__viceSmoke.audio.length`), 0, 'default mix must play directly from the video');
    await cdp.evaluate(`{const v=document.querySelector('.viewer-video');v.currentTime=2;}`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').seeking && document.querySelector('.viewer-video').currentTime >= 2`), 'native mix did not continue after seeking');
    await cdp.evaluate(`{const input=document.querySelector('.viewer-source-percent input');input.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'50');input.dispatchEvent(new Event('input',{bubbles:true}));input.blur();}`);
    await until(() => cdp.evaluate(`${onlyPreviewPlaying} && document.querySelector('.viewer-video').muted`), 'the adjusted native mix did not take over', 30000);
    assert.equal(await cdp.evaluate(`window.__viceSmoke.audio.length`), 1, 'adjusting one source must play one mixed stream');
    assert.equal(await previewGraphInputs(), 0, 'preview must bypass the Web Audio graph');
    assert.equal(await cdp.evaluate(`window.__viceSmoke.previewRateChanges`), 0, 'preview must not stretch audio to track the video clock');
    assert.equal(requests.filter(url => /\/audio\/\d/.test(new URL(url).pathname)).length, 0, 'preview must not request independent tracks');
    const previewUrl = new URL(await cdp.evaluate(`${activePreview}.currentSrc`));
    assert.deepEqual(JSON.parse(previewUrl.searchParams.get('levels')), {'1':0.5});
    const previewRange = await fetch(previewUrl, {headers:{Range:'bytes=0-63'}});
    assert.equal(previewRange.status, 206, 'preview must support random access');
    assert.match(previewRange.headers.get('content-range') || '', /^bytes 0-63\//);
    assert.equal((await previewRange.arrayBuffer()).byteLength, 64);
    const unsavedClip = await (await fetch(`${base}/api/clips/smoke`)).json();
    assert.equal(previewUrl.searchParams.get('v'), new URL(unsavedClip.video_url, base).searchParams.get('v'), 'preview must leave the clip revision unchanged');
    const previewPath = path.join(root, 'mixed-preview.m4a');
    const renderedPreview = await fetch(previewUrl);
    assert.equal(renderedPreview.status, 200);
    await fs.writeFile(previewPath, Buffer.from(await renderedPreview.arrayBuffer()));
    await cdp.evaluate(`document.querySelector('.viewer-video').currentTime=4`);
    await until(() => cdp.evaluate(`(() => {
      const video=document.querySelector('.viewer-video'),audio=${activePreview};
      return video.currentTime>=4 && !video.seeking && !audio.seeking &&
        !audio.paused && Math.abs(audio.currentTime-video.currentTime)<.2;
    })()`), 'the preview did not follow a video seek');
    assert.equal(await cdp.evaluate(`window.__viceSmoke.previewRateChanges`), 0);
    await cdp.evaluate(`{const input=document.querySelector('.viewer-source-percent input');input.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'100');input.dispatchEvent(new Event('input',{bubbles:true}));input.blur();}`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').muted && window.__viceSmoke.audio.every(a=>a.paused)`), 'reset levels did not restore native mix');
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
    assert(await cdp.evaluate(`document.querySelector('.viewer-video').muted`), 'master mute did not mute native mix');
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
    assert(await cdp.evaluate(`!document.querySelector('.viewer-video').muted`), 'master unmute did not restore native mix');
    await cdp.evaluate(`{const input=document.querySelector('.player-volume-range');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'0.5');input.dispatchEvent(new Event('input',{bubbles:true}));}`);
    await until(() => cdp.evaluate(`Math.abs(document.querySelector('.viewer-video').volume-0.5)<0.001`), 'master volume did not control native mix');
    const beforeSave = await (await fetch(`${base}/api/clips/smoke`)).json();
    await cdp.evaluate(`{
      const video=document.querySelector('.viewer-video');
      video.pause();
      video.currentTime=2;
      const input=document.querySelector('.viewer-source-percent input');
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'50');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    }`);
    const savePoint = await cdp.evaluate(`{
      const button=document.querySelector('.viewer-source-actions button');
      button.scrollIntoView({block:'center'});
      const rect=button.getBoundingClientRect();
      ({x:rect.left+rect.width/2,y:rect.top+rect.height/2});
    }`);
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...savePoint});
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',...savePoint,button:'left',clickCount:1});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',...savePoint,button:'left',clickCount:1});
    await until(async () => {
      const updated = await (await fetch(`${base}/api/clips/smoke`)).json();
      return updated.video_url !== beforeSave.video_url;
    }, 'saving audio did not replace the clip file');
    await until(() => cdp.evaluate(`(() => {
      const video=document.querySelector('.viewer-video');
      const inputs=Array.from(document.querySelectorAll('.viewer-source-percent input'));
      return video.readyState >= 2 && !video.seeking && video.paused && Math.abs(video.currentTime-2)<0.15 &&
        inputs.length===2 && inputs.every(input=>input.value==='100');
    })()`), 'saved audio did not reload at the paused playhead with fresh levels');
    const decodeMix = input => {
      const result = spawnSync(ffmpegBinary, ['-v', 'error', '-i', input, '-map', '0:a:0', '-vn',
        '-ss', '0.5', '-t', '3', '-ar', '48000', '-ac', '2', '-f', 'f32le', '-'], {maxBuffer: 2 * 1024 * 1024});
      assert.equal(result.status, 0, String(result.stderr));
      return result.stdout;
    };
    const previewSamples = decodeMix(previewPath);
    const savedSamples = decodeMix(path.join(root, 'clips/smoke.mp4'));
    assert.equal(previewSamples.length, 3 * 48000 * 2 * 4);
    assert.equal(previewSamples.length, savedSamples.length);
    let mixEnergy = 0;
    let errorEnergy = 0;
    for (let offset=0; offset<savedSamples.length; offset+=4) {
      const saved = savedSamples.readFloatLE(offset);
      mixEnergy += saved ** 2;
      errorEnergy += (previewSamples.readFloatLE(offset) - saved) ** 2;
    }
    assert(mixEnergy > 1, 'saved mix must contain audio');
    assert(Math.sqrt(errorEnergy / mixEnergy) < 0.02, 'the preview and saved mix have different audio');
    throw new Error('AUDIO_MIX_SMOKE_PASSED');
  }
  if (process.env.VICE_SMOKE_AUDIO_PENDING === '1') {
    await until(() => cdp.evaluate(`document.querySelectorAll('.viewer-source-percent input:not(:disabled)').length === 2`), 'audio sources did not buffer', 30000);
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').paused`), 'video did not play');
    await delay(500);
    assert(await cdp.evaluate(`!document.querySelector('.viewer-video').muted`), 'video audio muted before the preview had started');
    await until(() => cdp.evaluate(`${activePreview}?.paused && ${activePreview}?.muted`), 'pending preview may not overlap the original audio');
    await cdp.evaluate(`window.__viceSmoke.holdAudioPlay=false`);
    await cdp.evaluate(`void ${activePreview}.play().catch(()=>{})`);
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').muted && ${onlyPreviewPlaying}`), 'mixed preview did not take over after playback started');
    throw new Error('AUDIO_PENDING_SMOKE_PASSED');
  }
  if (process.env.VICE_SMOKE_AUDIO_GUIDE === '1') {
    await until(() => cdp.evaluate(`Boolean(document.querySelector('.viewer-source-help button'))`), 'single-track guidance did not appear');
    await cdp.evaluate(`document.querySelector('.viewer-source-help button').click()`);
    await until(() => cdp.evaluate(`Boolean(document.querySelector('#settings-audio') && document.querySelector('.settings-rail button[aria-current="true"]')?.textContent.includes('Audio'))`), 'guidance did not open Audio settings');
    assert(await cdp.evaluate(`{const card=document.querySelector('#settings-audio').getBoundingClientRect();const body=document.querySelector('.settings-body').getBoundingClientRect();card.top>=body.top-5&&card.top<body.bottom}`), 'Audio settings did not scroll into view');
    throw new Error('AUDIO_GUIDE_SMOKE_PASSED');
  }
  if (process.env.VICE_SMOKE_AUDIO_DELAY === '1') {
    await until(() => cdp.evaluate(`document.querySelector('.viewer-sources [role=status]')?.textContent.includes('Preparing audio')`), 'audio loading status did not appear');
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
    assert(await cdp.evaluate(`!document.querySelector('.viewer-video').muted`), 'native audio must remain available while source requests are delayed');
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
  }
  if (process.env.VICE_SMOKE_MEDIA_DELAY === '1') {
    await until(() => cdp.evaluate(`document.querySelector('.viewer-timebadge')?.textContent.includes('Buffering video')`), 'slow playback did not show its loading status', 2500);
    assert(await cdp.evaluate(`!document.querySelector('.viewer-head .modal-close').disabled`), 'loading must leave the close control usable');
  }
  if (failMedia) {
    await until(() => cdp.evaluate(`Boolean(document.querySelector('.viewer-stage .video-overlay'))`), 'failed video did not show an error', 15000);
    await cdp.evaluate(`document.querySelector('.viewer-head .modal-close').click()`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video')`), 'viewer did not close after video failure');
    failMedia = false;
    await cdp.evaluate(`document.querySelector('.clip-card .clip-thumb').click()`);
  }
  if (!forceWebm && !autoPreview) {
    await until(() => cdp.evaluate(`Boolean(Array.from(document.querySelectorAll('.viewer-foot-btns button')).find(b=>b.textContent==='Smaller preview'))`), 'smaller preview control did not render');
    await cdp.evaluate(`window.__viceSmoke.bufferObserved=false;Array.from(document.querySelectorAll('.viewer-foot-btns button')).find(b=>b.textContent==='Smaller preview').click()`);
  }
  if (!original) await until(() => cdp.evaluate(`window.__viceSmoke.bufferObserved`), 'buffered timeline never became visible');
  assert.equal(await cdp.evaluate(`document.querySelectorAll('.video-buffering').length`), 0, 'buffering overlay must be absent');
  await until(() => cdp.evaluate(`(()=>{const v=document.querySelector('.viewer-video');return Boolean(v&&${original ? "!v.currentSrc.includes('proxy=')" : "v.currentSrc.includes('proxy=" + previewQuery + "')"}&&v.videoWidth>0&&v.currentTime>0&&!v.paused&&!v.error);})()`), 'WebM fallback never reached active video playback', 60000);
  const firstFrameMs = Date.now() - openedAt;
  const initialCache = !original ? await fs.readdir(path.join(root, 'cache/proxies')) : [];
  if (process.env.VICE_SMOKE_AUDIO_RAPID === '1') {
    await until(() => cdp.evaluate(`document.querySelector('.viewer-source-percent input') && !document.querySelector('.viewer-source-percent input').disabled`), 'single source control missing');
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'400');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`window.__viceSmoke.audio.length===1`), 'boost extraction did not start');
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'99');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').muted && Math.abs(document.querySelector('.viewer-video').volume-0.99)<0.001`), 'rapid return did not restore native audio');
    await delay(4500);
    assert(await cdp.evaluate(`!document.querySelector('.viewer-video').muted && !document.querySelector('.viewer-video').paused && window.__viceSmoke.audio[0].paused`), 'late extraction interrupted native audio or leaked playback');
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'0');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').volume===0`), 'first clip did not reach zero volume');
    const oldSource = await cdp.evaluate(`document.querySelector('.viewer-video').getAttribute('src')`);
    await cdp.evaluate(`document.querySelector('button[aria-label="Next clip"]').click()`);
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').getAttribute('src')!==${JSON.stringify(oldSource)} && document.querySelector('.viewer-source-percent input')?.value==='100'`), 'next clip did not reset the source level');
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').volume===1`), 'previous clip volume leaked into the next clip');
    await cdp.evaluate(`document.querySelector('button[aria-label="Previous clip"]').click()`);
    await until(() => cdp.evaluate(`new URL(document.querySelector('.viewer-video').getAttribute('src'),location.href).pathname===new URL(${JSON.stringify(oldSource)},location.href).pathname && document.querySelector('.viewer-source-percent input')?.value==='100'`), 'returning to the first clip restored a stale source level');
    throw new Error('AUDIO_RAPID_SMOKE_PASSED');
  }
  if (process.env.VICE_SMOKE_AUDIO_FAILURE === '1') {
    await until(() => cdp.evaluate(`document.querySelector('.viewer-source-percent input') && !document.querySelector('.viewer-source-percent input').disabled`), 'single source control missing');
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'400');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`document.querySelector('.viewer-sources [role=status]')?.textContent.includes('unavailable')`), 'source extraction failure was not reported');
    assert(await cdp.evaluate(`!document.querySelector('.viewer-source-percent input').disabled`), 'single source control must remain editable after failure');
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'99');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`Math.abs(document.querySelector('.viewer-video').volume-0.99)<0.001`), 'single source could not return to native volume after failure');
    throw new Error('AUDIO_FAILURE_SMOKE_PASSED');
  }
  if (process.env.VICE_SMOKE_AUDIO_CONTINUITY === '1') {
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-source-percent input')?.disabled`), 'single audio control did not become ready');
    assert.equal(await cdp.evaluate(`window.__viceSmoke.audio.length`), 0, 'single track should use video audio directly');
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
    await cdp.evaluate(`{const v=document.querySelector('.viewer-video');v.currentTime=1;window.__viceSmoke.audioPauses=0;window.__viceSmoke.audioSeeks=0;window.__viceSmoke.rateChanges=0;v.addEventListener('pause',()=>window.__viceSmoke.audioPauses++);v.addEventListener('seeking',()=>window.__viceSmoke.audioSeeks++);v.addEventListener('ratechange',()=>window.__viceSmoke.rateChanges++);v.play();}`);
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').currentTime>1.2 && !document.querySelector('.viewer-video').seeking`), 'video did not begin playback');
    const start = await cdp.evaluate(`document.querySelector('.viewer-video').currentTime`);
    const before = await cdp.evaluate(`({pauses:window.__viceSmoke.audioPauses,seeks:window.__viceSmoke.audioSeeks,rates:window.__viceSmoke.rateChanges})`);
    const waveform = await cdp.evaluate(`new Promise(resolve=>{const v=document.querySelector('.viewer-video'),ctx=new AudioContext(),source=ctx.createMediaStreamSource(v.captureStream()),analyser=ctx.createAnalyser(), data=new Float32Array(2048), samples=[];analyser.fftSize=2048;source.connect(analyser);ctx.resume();const timer=setInterval(()=>{analyser.getFloatTimeDomainData(data);samples.push(Math.sqrt(data.reduce((sum,x)=>sum+x*x,0)/data.length));if(samples.length===400){clearInterval(timer);ctx.close();resolve(samples)}},50)})`);
    assert(waveform.filter(level => level < 0.002).length <= 5, `audio waveform dropped out: ${JSON.stringify(waveform)}`);
    const result = await cdp.evaluate(`({time:document.querySelector('.viewer-video').currentTime,paused:document.querySelector('.viewer-video').paused,pauses:window.__viceSmoke.audioPauses,seeks:window.__viceSmoke.audioSeeks,rates:window.__viceSmoke.rateChanges})`);
    assert(!result.paused && result.pauses===before.pauses && result.seeks===before.seeks && result.rates===before.rates && result.time-start>19, `native audio lost continuity: ${JSON.stringify(result)}`);
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'99');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`Math.abs(document.querySelector('.viewer-video').volume-0.99)<0.001`), '99% must use native video volume');
    assert.equal(await cdp.evaluate(`window.__viceSmoke.audio.length`), 0, '99% must not create a media source graph');
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'0');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').volume===0`), '0% must silence native video');
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'100');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').volume===1`), '100% must restore native video');
    assert.equal(await cdp.evaluate(`window.__viceSmoke.audio.length`), 0, '0–100% must not create a media source graph');
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'99');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`Math.abs(document.querySelector('.viewer-video').volume-0.99)<0.001`), '99% must restore native video');
    await cdp.evaluate(`{const slider=document.querySelector('.player-volume-range');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'0.5');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`Math.abs(document.querySelector('.viewer-video').volume-0.495)<0.001`), 'master and source volume must multiply');
    await cdp.evaluate(`{const slider=document.querySelector('.player-volume-range');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'1');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'400');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`window.__viceSmoke.audio.length===1 && ${onlyPreviewPlaying} && document.querySelector('.viewer-video').muted`), 'boost did not switch to the native mix');
    assert.equal(await previewGraphInputs(), 0, 'boost must bypass the Web Audio graph');
    const gainParams = new URL(await cdp.evaluate(`${activePreview}.currentSrc`)).searchParams;
    assert.deepEqual(JSON.parse(gainParams.get('levels')), {'0':4});
    await cdp.evaluate(`{const slider=document.querySelector('.viewer-source-percent input');slider.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'99');slider.dispatchEvent(new Event('input',{bubbles:true}));if(slider.closest('.viewer-source-percent'))slider.blur();}`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').muted && Math.abs(document.querySelector('.viewer-video').volume-0.99)<0.001 && window.__viceSmoke.audio[0].paused`), 'returning to 99% must restore native audio');
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
    assert(await cdp.evaluate(`document.querySelector('.viewer-video').muted`), 'master mute must silence native video');
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
    assert(await cdp.evaluate(`!document.querySelector('.viewer-video').muted`), 'master unmute must restore native video');
    throw new Error('AUDIO_CONTINUITY_SMOKE_PASSED');
  }
  if (audioSmoke) {
    await until(() => cdp.evaluate(`document.querySelectorAll('.viewer-source-percent input:not(:disabled)').length === 2`), 'separate audio streams did not become ready', 30000);
    await until(() => cdp.evaluate(`Array.from(document.querySelectorAll('.viewer-source-wave svg')).length === 2 && Array.from(document.querySelectorAll('.viewer-source-wave svg')).every(svg=>svg.querySelectorAll('rect').length===160)`), 'per-track waveforms did not load', 30000);
    const waves = await cdp.evaluate(`Array.from(document.querySelectorAll('.viewer-source-wave svg')).map(svg=>Array.from(svg.querySelectorAll('rect')).map(rect=>Number(rect.getAttribute('height'))))`);
    assert(waves.every(wave => Math.max(...wave) > Math.min(...wave) * 1.5), 'waveform must depict changing source amplitude');
    assert(waves[0][20] < waves[0][60] && waves[1][20] > waves[1][60], 'waveforms must represent their own source tracks');
    const metadataClip = await (await fetch(`${base}/api/clips/smoke`)).json();
    await cdp.evaluate(`{const original=window.fetch;window.__viceSmoke.waveformRequests=0;window.__viceSmoke.restoreWaveformFetch=()=>window.fetch=original;window.fetch=(url,init)=>{const u=String(url);if(u.includes('/waveform/'))window.__viceSmoke.waveformRequests++;if(u.endsWith('/api/clips/smoke'))return new Promise(()=>{});return original(url,init)};window.__viceSmoke.socket.onmessage({data:JSON.stringify({type:'clip_saved',clip:{...${JSON.stringify(metadataClip)},metadata_pending:true}})});}`);
    await until(() => cdp.evaluate(`document.querySelectorAll('.viewer-source-wave svg').length===0`), 'pending metadata did not clear old waveforms');
    assert.equal(await cdp.evaluate(`window.__viceSmoke.waveformRequests`), 0, 'waveform must wait for metadata');
    await cdp.evaluate(`window.__viceSmoke.socket.onmessage({data:JSON.stringify({type:'clip_saved',clip:${JSON.stringify(metadataClip)}})})`);
    await until(() => cdp.evaluate(`document.querySelectorAll('.viewer-source-wave svg').length===2`), 'waveforms did not load when metadata became ready', 30000);
    assert.equal(await cdp.evaluate(`window.__viceSmoke.waveformRequests`), 2, 'one waveform request per track should follow metadata readiness');
    await cdp.evaluate(`window.__viceSmoke.restoreWaveformFetch()`);
    await cdp.evaluate(`document.querySelector('.viewer-video').pause()`);
    const wavePoint = await cdp.evaluate(`{const r=document.querySelector('.viewer-source-wave').getBoundingClientRect();({x:r.left+r.width*.75,y:r.top+r.height/2})}`);
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...wavePoint});
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',...wavePoint,button:'left',clickCount:1});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',...wavePoint,button:'left',clickCount:1});
    await until(() => cdp.evaluate(`Math.abs(document.querySelector('.viewer-video').currentTime-6)<.15`), 'waveform click did not seek video');
    assert(await cdp.evaluate(`document.querySelector('.viewer-video').paused`), 'waveform seek must preserve pause');
    await until(() => cdp.evaluate(`{const w=document.querySelector('.viewer-source-wave'),r=w.getBoundingClientRect(),m=w.querySelector('.viewer-source-playhead').getBoundingClientRect();Math.abs((m.left+m.width/2)-(r.left+r.width*.75))<2}`), 'waveform playhead did not follow paused seek');
    const visual = await cdp.evaluate(`{const w=document.querySelector('.viewer-source-wave'),p=w.querySelector('.viewer-source-playhead'),r=w.getBoundingClientRect(),m=p.getBoundingClientRect(),bar=w.querySelector('rect'),probe=document.createElement('span');probe.style.color='var(--color-accent)';w.append(probe);const result={offset:Math.abs((m.left+m.width/2)-(r.left+r.width*.75)),marker:getComputedStyle(p).backgroundColor,bar:getComputedStyle(bar).fill,accent:getComputedStyle(probe).color,stroke:getComputedStyle(bar).stroke,background:getComputedStyle(w).backgroundImage};probe.remove();result}`);
    assert(visual.offset < 2 && visual.marker === 'rgb(255, 255, 255)' && visual.bar === visual.accent && visual.stroke === 'rgb(0, 0, 0)' && visual.background.startsWith('linear-gradient('), `waveform colors or playhead incorrect: ${JSON.stringify(visual)}`);
    if (process.env.VICE_SMOKE_WAVEFORM_SCREENSHOT) { const image = await cdp.send('Page.captureScreenshot', {format:'png'}); await fs.writeFile(process.env.VICE_SMOKE_WAVEFORM_SCREENSHOT, Buffer.from(image.data, 'base64')); }
    await cdp.evaluate(`document.querySelector('.viewer-source-wave input[type=range]').focus()`);
    await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Home',code:'Home',windowsVirtualKeyCode:36});
    await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Home',code:'Home',windowsVirtualKeyCode:36});
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').currentTime < .1`), 'waveform Home key did not seek to start');
    assert(await cdp.evaluate(`document.querySelector('.viewer-video').paused`), 'keyboard seek must preserve pause');
    await cdp.evaluate(`void document.querySelector('.viewer-video').play().catch(()=>{})`);


    const initialLevels = await cdp.evaluate(`Array.from(document.querySelectorAll('.viewer-source-percent input')).map(i=>Number(i.value))`);
    assert.deepEqual(initialLevels, [100, 100], 'audio sources should start at 100%');
    await cdp.evaluate(`{const inputs=document.querySelectorAll('.viewer-source-percent input');for(const [i,value] of [[0,400],[1,50]]){inputs[i].focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(inputs[i],value);inputs[i].dispatchEvent(new Event('input',{bubbles:true}));inputs[i].blur();}}`);
    await until(() => cdp.evaluate(`Array.from(document.querySelectorAll('.viewer-source-percent input')).map(i=>Number(i.value)).join(',')==='400,50'`), 'independent source levels did not update');
    const percent = `.viewer-source-percent input`;
    await cdp.evaluate(`document.querySelectorAll('.viewer-source-percent')[1].click()`);
    assert(await cdp.evaluate(`document.activeElement === document.querySelectorAll('${percent}')[1]`), 'clicking the percentage must focus the editor');
    await cdp.send('Input.insertText', {text:'999'});
    await cdp.send('Input.dispatchKeyEvent', {type:'keyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13});
    await cdp.send('Input.dispatchKeyEvent', {type:'keyUp', key:'Enter', code:'Enter', windowsVirtualKeyCode:13});
    await until(() => cdp.evaluate(`document.querySelectorAll('.viewer-source-percent input')[1].value==='400'`), 'typed volume did not clamp to 400%');
    await cdp.evaluate(`document.querySelectorAll('${percent}')[1].focus()`);
    await cdp.send('Input.insertText', {text:'50'});
    await cdp.send('Input.dispatchKeyEvent', {type:'keyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13});
    await cdp.send('Input.dispatchKeyEvent', {type:'keyUp', key:'Enter', code:'Enter', windowsVirtualKeyCode:13});
    await until(() => cdp.evaluate(`document.querySelectorAll('.viewer-source-percent input')[1].value==='50'`), 'typed percentage did not update level');
    const audioClip = await (await fetch(`${base}/api/clips/smoke`)).json();
    await until(() => cdp.evaluate(`${activePreview}?.src && new URL(${activePreview}.src).searchParams.get('levels') === '{"0":4,"1":0.5}'`), 'edited gain levels were not sent to the mixer');
    const audioCount = await cdp.evaluate(`window.__viceSmoke.audio.length`);
    await cdp.evaluate(`window.__viceSmoke.socket.onmessage({data:JSON.stringify({type:'clip_saved',clip:{...${JSON.stringify(audioClip)},views:999}})})`);
    await delay(400);
    assert.equal(await cdp.evaluate(`window.__viceSmoke.audio.length`), audioCount, 'metadata updates must not recreate the preview');
    await cdp.evaluate(`{const video=document.querySelector('.viewer-video');video.currentTime=1;void video.play().catch(()=>{});}`);
    await until(() => cdp.evaluate(`${activePreview} && !${activePreview}.paused`), 'preview did not start', 8000);
    await cdp.evaluate(`document.querySelector('.viewer-video').dispatchEvent(new Event('waiting'))`);
    await until(() => cdp.evaluate(`${activePreview}.paused`), 'preview did not pause on buffering');
    await cdp.evaluate(`document.querySelector('.viewer-video').dispatchEvent(new Event('canplay'))`);
    await until(() => cdp.evaluate(`!${activePreview}.paused`), 'preview did not resume after buffering', 5000);
    await cdp.evaluate(`document.querySelector('.player-volume button').click()`);
    await cdp.evaluate(`{const a=window.__viceSmoke.audio.at(-1);Object.defineProperty(a,'readyState',{configurable:true,get:()=>2});a.dispatchEvent(new Event('waiting'));}`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').muted && ${activePreview}.muted`), 'audio stall did not fall back without double playback');
    await delay(300);
    assert(await cdp.evaluate(`!document.querySelector('.viewer-video').muted`), 'fallback must persist while source is not ready');
    await cdp.evaluate(`{const a=${activePreview};delete a.readyState;a.dispatchEvent(new Event('canplay'));a.dispatchEvent(new Event('playing'));}`);
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').muted && ${onlyPreviewPlaying}`), 'preview did not recover from buffering');
    await cdp.evaluate(`{const a=window.__viceSmoke.audio.at(-1);Object.defineProperty(a,'readyState',{configurable:true,get:()=>2});a.dispatchEvent(new Event('waiting'));}`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').muted`), 'second audio stall did not fall back');
    await cdp.evaluate(`{const a=window.__viceSmoke.audio.at(-1);delete a.readyState;Object.defineProperty(a,'seeking',{configurable:true,get:()=>true});const v=document.querySelector('.viewer-video');v.currentTime=2;}`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').seeking`), 'video seek did not complete');
    assert(await cdp.evaluate(`!document.querySelector('.viewer-video').muted`), 'fallback must remain audible until stalled source seek completes');
    await cdp.evaluate(`{const a=${activePreview};delete a.seeking;a.dispatchEvent(new Event('seeked'));}`);
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').muted && ${onlyPreviewPlaying}`), 'seek did not recover a stalled preview');
    await cdp.evaluate(`{const a=window.__viceSmoke.audio.at(-1);window.__viceSmoke.pendingSeeks=0;Object.defineProperties(a,{seeking:{configurable:true,get:()=>true},currentTime:{configurable:true,get:()=>0,set:()=>window.__viceSmoke.pendingSeeks++}});}`);
    await delay(350);
    assert.equal(await cdp.evaluate(`window.__viceSmoke.pendingSeeks`), 0, 'a pending source seek must not be restarted');
    await cdp.evaluate(`{const a=window.__viceSmoke.audio.at(-1);delete a.seeking;delete a.currentTime;}`);
    assert.equal(await previewGraphInputs(), 0, 'native preview must bypass the Web Audio graph');
    assert.equal(await cdp.evaluate(`window.__viceSmoke.previewRateChanges`), 0, 'native preview must use the user-selected playback rate');
    if (process.env.VICE_SMOKE_AUDIO_DELAY === '1') throw new Error('AUDIO_DELAY_SMOKE_PASSED');
  }
  if (process.env.VICE_SMOKE_MEDIA_DELAY === '1') {
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-timebadge')?.textContent.includes('Buffering video')`), 'loading status did not clear once playback started');
  }
  await cdp.evaluate(`void document.querySelector('.viewer-video').play().catch(()=>{})`);
  await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').paused`), 'video did not resume before playback control check');
  const stage = await cdp.evaluate(`(()=>{const r=document.querySelector('.viewer-stage').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...stage});
  await delay(400);
  assert.equal(await cdp.evaluate(`getComputedStyle(document.querySelector('.viewer-play')).opacity`), '0', 'central control must stay hidden during playback, even under the pointer');
  await cdp.evaluate(`document.querySelector('.viewer-video').pause()`);
  await until(() => cdp.evaluate(`Number(getComputedStyle(document.querySelector('.viewer-play')).opacity) > 0.99`), 'paused player did not show the central control');
  await cdp.evaluate(`document.querySelector('.viewer-video').play()`);

  if (original) {
    assert(firstFrameMs < (process.env.VICE_SMOKE_MEDIA_DELAY === '1' ? 15000 : 3000), `original playback took ${firstFrameMs} ms`);
    assert(!requests.some(url => /[?&]proxy=/.test(url)), 'original playback must not start a conversion');
  }
  if (original) {
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').currentTime > 6`), 'high-bitrate original did not sustain playback', 15000);
    assert.equal(await cdp.evaluate(`Array.from(document.querySelectorAll('video.clip-preview')).some(v => v.getAttribute('src'))`), false, 'hover players must release downloads when the viewer opens');
  }
  if (!original) {
    assert(initialCache.some(name => name.startsWith('.vice-stream-')), 'playback must begin before the encoder finishes');
    assert(!initialCache.some(name => !name.startsWith('.')), 'first playback must not wait for the completed preview');
    const fullDuration = await cdp.evaluate(`document.querySelector('.viewer-timebadge').textContent`);
    assert(/\/ 8(?:\.0)?s/.test(fullDuration), `preview must show full clip duration: ${fullDuration}`);
    await until(async () => (await fs.readdir(path.join(root, 'cache/proxies'))).some(name => !name.startsWith('.')), 'preview cache never completed');
    await until(() => cdp.evaluate(`(()=>{const v=document.querySelector('.viewer-video');return v && Number.isFinite(v.duration) && v.duration > 7;})()`), 'completed preview did not expose its full seekable duration');
  }
  const playbackSource = await cdp.evaluate(`document.querySelector('.viewer-video').currentSrc`);
  if (process.env.VICE_SMOKE_SESSION_DELAY === '1') {
    assert(!playbackSource.includes('playback_session='), 'a stalled session must fall back to the direct video URL');
    await delay(4000);
    assert.equal(await cdp.evaluate(`document.querySelector('.viewer-video').currentSrc`), playbackSource, 'a late session must not reload the video');
  }
  const range = await fetch(playbackSource, {headers: {Range: 'bytes=0-1023'}});
  assert.equal(range.status, 206, 'completed previews must support range requests');
  const prefix = Buffer.from(await range.arrayBuffer());
  assert.equal(prefix.byteLength, 1024);
  if (forceWebm) assert.equal(prefix.subarray(0,4).toString('hex'), '1a45dfa3', 'a viewer session must not substitute original MP4 bytes for a completed WebM preview');
  await until(() => cdp.evaluate(`Boolean(document.querySelector('.viewer-buffered')?.getBoundingClientRect().width > 0)`), 'buffered timeline never rendered');
  const result = await cdp.evaluate(`(()=>{const v=document.querySelector('.viewer-video');return {source:v.currentSrc,width:v.videoWidth,height:v.videoHeight,duration:v.duration,currentTime:v.currentTime,error:v.error,bufferObserved:window.__viceSmoke.bufferObserved,bufferedColor:getComputedStyle(document.querySelector('.viewer-buffered')).backgroundColor,cardDuration:document.querySelector('.clip-card .clip-duration').textContent,banners:document.querySelector('.banners')?.innerText||''};})()`);
  assert(original ? !result.source.includes('proxy=') : result.source.includes(`proxy=${previewQuery}`));
  assert.notEqual(result.bufferedColor, 'rgba(0, 0, 0, 0)', 'buffered timeline is invisible');
  if (!original) assert(requests.some(url => url.includes(`proxy=${previewQuery}`)), 'browser never requested the selected preview');
  assert.equal(result.banners.trim(), '', `unexpected hard warning: ${result.banners}`);
  assert.equal(diagnostics.length, 0, JSON.stringify(diagnostics));
  if (audioSmoke) await cdp.evaluate(`{const original=window.fetch;window.__viceSmoke.releaseTrimWave=null;window.__viceSmoke.restoreTrimWave=()=>window.fetch=original;window.fetch=(url,init)=>String(url).includes('/waveform/1')?new Promise(resolve=>{window.__viceSmoke.releaseTrimWave=()=>original(url,init).then(resolve)}):original(url,init);}`);
  await cdp.evaluate(`Array.from(document.querySelectorAll('.viewer-foot-btns button')).find(b=>b.textContent==='Trim').click()`);
  await until(() => cdp.evaluate(`document.querySelector('.trim-video')?.readyState >= 2`), 'trim video did not load');
  if (audioSmoke) {
    await until(() => cdp.evaluate(`document.querySelectorAll('.trim-waveform rect').length===160`), 'trim waveform did not load');
    await until(() => cdp.evaluate(`Boolean(window.__viceSmoke.releaseTrimWave)`), 'second source waveform was not requested');
    const earlyWave = await cdp.evaluate(`{const r=document.querySelectorAll('.trim-waveform rect');({quiet:Number(r[20].getAttribute('height')),loud:Number(r[60].getAttribute('height'))})}`);
    assert(earlyWave.loud > earlyWave.quiet * 1.5, `first waveform should render before a delayed source: ${JSON.stringify(earlyWave)}`);
    await cdp.evaluate(`window.__viceSmoke.releaseTrimWave()`);
    await until(() => cdp.evaluate(`Number(document.querySelectorAll('.trim-waveform rect')[20].getAttribute('height')) > 70`), 'delayed source was not combined');
    await cdp.evaluate(`window.__viceSmoke.restoreTrimWave()`);
    const trimWave = await cdp.evaluate(`{const svg=document.querySelector('.trim-waveform'),rects=svg.querySelectorAll('rect');({count:document.querySelectorAll('.trim-waveform').length,pointer:getComputedStyle(svg).pointerEvents,bounds:svg.getBoundingClientRect().toJSON(),clip:svg.parentElement.getBoundingClientRect().toJSON(),color:getComputedStyle(svg).fill,first:Number(rects[20].getAttribute('height')),second:Number(rects[60].getAttribute('height'))})}`);
    assert(trimWave.count===1 && trimWave.pointer==='none' && trimWave.first>70 && trimWave.second>70 && trimWave.bounds.height>20 && trimWave.bounds.width>100, `trim waveform must show activity from both sources without intercepting input: ${JSON.stringify(trimWave)}`);
    const handleStyle = await cdp.evaluate(`Array.from(document.querySelectorAll('.trim-handle')).map(h=>({background:getComputedStyle(h).backgroundColor,border:getComputedStyle(h).borderColor,rect:h.getBoundingClientRect().toJSON(),track:document.querySelector('.trim-timeline').getBoundingClientRect().toJSON()}))`);
    assert(handleStyle.length===2 && handleStyle.every(h=>h.background==='rgb(255, 255, 255)' && h.border==='rgb(0, 0, 0)' && h.rect.left >= h.track.left-0.1 && h.rect.right <= h.track.right+0.1), `trim handles must stay visible at both edges: ${JSON.stringify(handleStyle)}`);
    if (process.env.VICE_SMOKE_TRIM_WAVEFORM_SCREENSHOT) {await cdp.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);const image=await cdp.send('Page.captureScreenshot',{format:'png'});await fs.writeFile(process.env.VICE_SMOKE_TRIM_WAVEFORM_SCREENSHOT,Buffer.from(image.data,'base64'));}
  }

  if (process.env.VICE_SMOKE_FRAME_FALLBACK === '1') {
    await cdp.evaluate(`window.__viceSmoke.canvasToDataURL=HTMLCanvasElement.prototype.toDataURL;HTMLCanvasElement.prototype.toDataURL=function(){throw new Error('simulated unavailable canvas')}`);
  }
  await cdp.evaluate(`(()=>{const v=document.querySelector('.trim-video');window.__viceSmoke.seekEvents=[];for(const name of ['seeking','seeked','waiting','canplay','timeupdate'])v.addEventListener(name,()=>{window.__viceSmoke.seekEvents.push({name,time:v.currentTime,seeking:v.seeking,ready:v.readyState});if(window.__viceSmoke.seekEvents.length>40)window.__viceSmoke.seekEvents.shift()});})()`);
  if (process.env.VICE_SMOKE_QUEUE_ONLY !== '1') {
  const unfinishedSeek = await cdp.evaluate(`(()=>{
    const v=document.querySelector('.trim-video');let requested=null;
    Object.defineProperties(v,{currentSrc:{configurable:true,get:()=>'/v/clip?proxy=webm'},duration:{configurable:true,get:()=>Infinity},seekable:{configurable:true,get:()=>({length:1,end:()=>3})},currentTime:{configurable:true,get:()=>0,set:value=>{requested=value}}});
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
    for(const key of ['currentSrc','duration','seekable','currentTime']) delete v[key];
    v.dispatchEvent(new Event('seeked'));
    return requested;
  })()`);
  assert(Math.abs(unfinishedSeek-2.9)<0.001, `unfinished preview seek escaped the buffered range: ${unfinishedSeek}`);
  await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));`);
  await until(() => cdp.evaluate(`(()=>{const v=document.querySelector('.trim-video');return !v.seeking&&v.currentTime>7.8})()`), 'rapid trim arrow seeks did not accumulate');
  await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}));document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}));`);
  await until(() => cdp.evaluate(`(()=>{const v=document.querySelector('.trim-video');return !v.seeking&&v.currentTime<0.1})()`), 'rapid reverse trim seeks did not accumulate');
  const dragTrim = async (index, fraction) => {
    const points = await cdp.evaluate(`(()=>{const track=document.querySelector('.trim-timeline').getBoundingClientRect();const handle=document.querySelectorAll('.trim-handle')[${index}].getBoundingClientRect();return {from:{x:handle.x+handle.width/2,y:handle.y+handle.height/2},to:{x:track.x+track.width*${fraction},y:handle.y+handle.height/2}}})()`);
    await cdp.send('Input.dispatchMouseEvent', {type:'mouseMoved', ...points.from});
    await cdp.send('Input.dispatchMouseEvent', {type:'mousePressed', button:'left', clickCount:1, ...points.from});
    await cdp.send('Input.dispatchMouseEvent', {type:'mouseMoved', button:'left', buttons:1, ...points.to});
    await cdp.send('Input.dispatchMouseEvent', {type:'mouseReleased', button:'left', clickCount:1, ...points.to});
  };
  await dragTrim(0, 0.25);
  await until(() => cdp.evaluate(`Math.abs(document.querySelector('.trim-video').currentTime-2)<0.3`), 'start handle did not seek');
  if (process.env.VICE_SMOKE_SERIAL_SEEKS === '1') await until(() => cdp.evaluate(`!document.querySelector('.trim-video').seeking`), 'start seek did not settle');
  await dragTrim(1, 0.75);
  await until(() => cdp.evaluate(`Math.abs(document.querySelector('.trim-video').currentTime-6)<0.3`), 'end handle did not seek');
  if (audioSmoke) {
    await until(() => cdp.evaluate(`Math.abs(parseFloat(document.querySelector('.trim-track').style.getPropertyValue('--trim-progress'))-75)<4`), 'trim background did not follow playhead');
    if (process.env.VICE_SMOKE_TRIM_WAVEFORM_SCREENSHOT) {await cdp.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);const image=await cdp.send('Page.captureScreenshot',{format:'png'});await fs.writeFile(process.env.VICE_SMOKE_TRIM_WAVEFORM_SCREENSHOT,Buffer.from(image.data,'base64'));}
  }
  if (process.env.VICE_SMOKE_SERIAL_SEEKS === '1') await until(() => cdp.evaluate(`!document.querySelector('.trim-video').seeking`), 'end seek did not settle');
  await cdp.evaluate(`(()=>{const h=document.querySelectorAll('.trim-handle')[0];const r=h.getBoundingClientRect();h.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,clientX:r.x+r.width/2,clientY:r.y+r.height/2}));window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0}));})()`);
  await until(() => cdp.evaluate(`Math.abs(document.querySelector('.trim-video').currentTime-2)<0.3`), 'clicking the start handle did not seek');
  const clickTimeline = async fraction => {
    const point = await cdp.evaluate(`(()=>{const r=document.querySelector('.trim-timeline').getBoundingClientRect();return {x:r.x+r.width*${fraction},y:r.y+r.height/2}})()`);
    await cdp.send('Input.dispatchMouseEvent', {type:'mousePressed', button:'left', clickCount:1, ...point});
    await cdp.send('Input.dispatchMouseEvent', {type:'mouseReleased', button:'left', clickCount:1, ...point});
  };
  // Hold the media seek back to verify the playhead responds to the click
  // without waiting for the browser to decode the requested frame.
  await until(() => cdp.evaluate(`!document.querySelector('.trim-video').seeking`), 'previous trim seek did not settle');
  const immediatePlayhead = await cdp.evaluate(`new Promise(resolve=>{
    const video=document.querySelector('.trim-video');
    Object.defineProperty(video,'currentTime',{configurable:true,get:()=>2,set:()=>{}});
    const track=document.querySelector('.trim-timeline'), r=track.getBoundingClientRect();
    track.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,clientX:r.x+r.width*0.5}));
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const position=parseFloat(document.querySelector('.trim-playhead').style.left);
      delete video.currentTime;
      resolve(position);
    }));
  })`);
  assert(Math.abs(immediatePlayhead-50)<1, `playhead waited for the media seek: ${immediatePlayhead}`);
  await clickTimeline(0.5);
  await until(() => cdp.evaluate(`Math.abs(document.querySelector('.trim-video').currentTime-4)<0.3`), 'clicking the timeline did not seek');
  await clickTimeline(0.1);
  await until(() => cdp.evaluate(`Math.abs(document.querySelector('.trim-video').currentTime-2)<0.3`), 'timeline click escaped the start boundary');
  await clickTimeline(0.9);
  await until(() => cdp.evaluate(`Math.abs(document.querySelector('.trim-video').currentTime-6)<0.3`), 'timeline click escaped the end boundary');
  await cdp.evaluate(`document.querySelector('.trim-video').currentTime=0`);
  await until(() => cdp.evaluate(`document.querySelector('.trim-video').currentTime>=1.9`), 'seek escaped the start boundary');
  await cdp.evaluate(`document.querySelector('.trim-video').currentTime=7`);
  await until(() => cdp.evaluate(`document.querySelector('.trim-video').currentTime<=6.1`), 'seek escaped the end boundary');
  await cdp.evaluate(`void document.querySelector('.trim-video').play()`);
  await until(() => cdp.evaluate(`(()=>{const v=document.querySelector('.trim-video');return !v.paused&&v.currentTime>=1.9&&v.currentTime<5})()`), 'play did not restart inside the selection');
  await until(() => cdp.evaluate(`(()=>{const v=document.querySelector('.trim-video');return v.paused&&Math.abs(v.currentTime-6)<0.3})()`), 'playback did not stop at the end boundary', 10000);
  const initialViewport = await cdp.evaluate(`({width:innerWidth,height:innerHeight})`);
  for (const [width, height] of [[1920, 1080], [1280, 820], [520, 800]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
    await delay(400);
    const layout = await cdp.evaluate(`(()=>{
      const panel=document.querySelector('.trim-modal').getBoundingClientRect();
      const viewer=document.querySelector('.viewer-stack').getBoundingClientRect();
      const stage=document.querySelector('.trim-stage').getBoundingClientRect();
      const track=document.querySelector('.trim-track').getBoundingClientRect();
      const handles=Array.from(document.querySelectorAll('.trim-handle'), h=>h.getBoundingClientRect());
      return {panel:{x:panel.x,width:panel.width,right:panel.right,bottom:panel.bottom},stage:{width:stage.width,height:stage.height},viewerWidth:viewer.width,handles:handles.map(h=>h.width),trackCenter:track.y+track.height/2,handleCenters:handles.map(h=>h.y+h.height/2)};
    })()`);
    assert(layout.panel.width <= layout.viewerWidth - 30, `trim needs extra margin at ${width}px: ${JSON.stringify(layout)}`);
    assert(layout.panel.width >= layout.viewerWidth * 0.8, `trim panel is too small at ${width}px: ${JSON.stringify(layout)}`);
    assert(layout.panel.x > 0 && layout.panel.right < width, `trim panel overflows at ${width}px: ${JSON.stringify(layout)}`);
    assert(layout.panel.bottom <= height, `trim controls overflow at ${width}px: ${JSON.stringify(layout)}`);
    assert(Math.abs(layout.stage.width / layout.stage.height - 16 / 9) < 0.02, `trim stage should match the viewer aspect ratio: ${JSON.stringify(layout)}`);
    if (width === 1920) assert(layout.stage.height > height * 0.46, `trim stage should be taller: ${JSON.stringify(layout)}`);
    assert.deepEqual(layout.handles, [6, 6], 'trim handles must be thin');
    assert(layout.handleCenters.every(center=>Math.abs(center-layout.trackCenter)<1), `trim handles must align with the track: ${JSON.stringify(layout)}`);
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', {...initialViewport, deviceScaleFactor: 1, mobile: false});
  await cdp.evaluate(`document.querySelector('.trim-video').currentTime=4`);
  await until(() => cdp.evaluate(`(()=>{const v=document.querySelector('.trim-video');return !v.seeking && Math.abs(v.currentTime-4)<0.3})()`), 'trim video did not seek after resizing');
  }
  // Hold the replacement request open and feed a real socket listener a
  // progress message. The rest of the interface must remain interactive.
  if (process.env.VICE_SMOKE_RENAME_PENDING === '1') {
    await cdp.evaluate(`document.querySelector('.trim-head-name').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
    await until(() => cdp.evaluate(`Boolean(document.querySelector('.trim-rename'))`), 'trim rename input did not appear');
    await cdp.evaluate(`(()=>{const input=document.querySelector('.trim-rename');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'renamed fixture');input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await cdp.evaluate(`document.querySelector('.trim-rename').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
    await until(() => cdp.evaluate(`document.querySelector('.trim-head-name')?.textContent==='renamed fixture'`), 'trim name did not update');
  }
  await cdp.evaluate(`(()=>{
    const originalFetch=window.fetch;
    window.__viceSmoke.trimRequests=[];
    window.fetch=(url,init)=>String(url).endsWith('/trim')
      ? new Promise(resolve=>{window.__viceSmoke.trimRequests.push({id:JSON.parse(init.body).job_id,finish:()=>resolve(new Response(JSON.stringify({slug:'smoke'}),{status:200,headers:{'Content-Type':'application/json'}}))});})
      : ${process.env.VICE_SMOKE_RENAME_PENDING === '1' ? `String(url).endsWith('/rename')
      ? new Promise(resolve=>{window.__viceSmoke.finishRename=()=>resolve(new Response(JSON.stringify({slug:'smoke',name:'renamed fixture.mp4'}),{status:200,headers:{'Content-Type':'application/json'}}));})
      : String(url).endsWith('/api/clips') && window.__viceSmoke.holdRefresh
      ? new Promise(resolve=>{(window.__viceSmoke.refreshRequests??=[]).push(()=>originalFetch(url,init).then(resolve));})` : 'false ? null'}
      : originalFetch(url,init);
    window.__viceSmoke.restoreFetch=()=>{window.fetch=originalFetch;};
    Array.from(document.querySelectorAll('.trim-modal button')).find(b=>b.textContent==='Replace original').click();
  })()`);
  await until(() => cdp.evaluate(`Boolean(Array.from(document.querySelectorAll('.trim-modal button')).find(b=>b.textContent==='Replace'))`), 'replace confirmation did not appear');
  await cdp.evaluate(`Array.from(document.querySelectorAll('.trim-modal button')).find(b=>b.textContent==='Replace').click()`);
  await until(() => cdp.evaluate(`!document.querySelector('.trim-modal') && !!document.querySelector('.trim-job')`), 'replacement did not open background progress');
  await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.textContent.toLowerCase().includes('all clips')).click()`);
  await until(() => cdp.evaluate(`Boolean(document.querySelector('.screen-keepalive:not([hidden]) .clip-card[data-trimming]'))`), 'pending replacement did not appear in All Clips');
  await cdp.evaluate(`window.__viceSmoke.socket.onmessage({data:JSON.stringify({type:'trim_progress',slug:'smoke',job_id:window.__viceSmoke.trimRequests[0].id,phase:'encoding',encoder:'h264_nvenc',progress:0.42})})`);
  await until(() => cdp.evaluate(`document.querySelector('.trim-job')?.textContent.includes('42%') && document.querySelector('.trim-job')?.textContent.includes('h264_nvenc') && document.querySelector('.trim-job progress')?.value===0.42`), 'background trim progress and encoder did not update');
  const progressStyle = await cdp.evaluate(`(()=>{const p=document.querySelector('.trim-job progress');const s=getComputedStyle(p);return {height:p.getBoundingClientRect().height,radius:parseFloat(s.borderRadius)};})()`);
  assert.equal(progressStyle.height, 8, 'trim progress bar must use the themed height');
  assert(progressStyle.radius >= 4, `trim progress bar must be rounded: ${JSON.stringify(progressStyle)}`);
  const pending = await cdp.evaluate(`(()=>{const card=document.querySelector('.screen-keepalive:not([hidden]) .clip-card[data-trimming]');return {inert:card.inert,dimmed:parseFloat(getComputedStyle(card).opacity)<1,duration:card.querySelector('.clip-duration')?.textContent,preview:card.querySelector('.clip-thumb img')?.src};})()`);
  assert(pending.inert && pending.dimmed, `pending replacement must be dimmed and disabled: ${JSON.stringify(pending)}`);
  assert.equal(pending.duration, process.env.VICE_SMOKE_QUEUE_ONLY === '1' ? '8s' : '4s', 'pending card must show the selected duration');
  if (process.env.VICE_SMOKE_FRAME_FALLBACK === '1') {
    assert(pending.preview?.includes('/tf/'), 'pending card must request the selected frame from the server');
    await until(() => cdp.evaluate(`(()=>{const image=document.querySelector('.screen-keepalive:not([hidden]) .clip-card[data-trimming] .clip-thumb img');return image?.complete&&image.naturalWidth>0})()`), 'server fallback did not render the selected frame');
    await cdp.evaluate(`HTMLCanvasElement.prototype.toDataURL=window.__viceSmoke.canvasToDataURL`);
  } else assert(pending.preview?.startsWith('data:image/jpeg'), 'pending card must show a captured selected frame');
  await until(() => cdp.evaluate(`!document.querySelector('.viewer-video')`), 'viewer did not close after starting replacement');
  await cdp.evaluate(`document.querySelector('.screen-keepalive:not([hidden]) .clip-card[data-trimming] .clip-thumb').click()`);
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('.viewer-video'))`), false, 'pending clip must not open');
  const neighbour = await (await fetch(`${base}/api/clips/smoke`)).json();
  await cdp.evaluate(`window.__viceSmoke.socket.onmessage({data:JSON.stringify({type:'clip_saved',clip:{...${JSON.stringify(neighbour)},slug:'test-neighbour',name:'test-neighbour.mp4'}})})`);
  await until(() => cdp.evaluate(`Array.from(document.querySelectorAll('.screen-keepalive:not([hidden]) .clip-card')).some(c=>c.querySelector('.clip-name')?.textContent==='test-neighbour')`), 'neighbour card did not appear');
  await cdp.evaluate(`Array.from(document.querySelectorAll('.screen-keepalive:not([hidden]) .clip-card')).find(c=>c.querySelector('.clip-name')?.textContent==='test-neighbour').querySelector('.clip-thumb').click()`);
  await until(() => cdp.evaluate(`Boolean(document.querySelector('.viewer-video'))`), 'neighbour viewer did not open');
  assert(await cdp.evaluate(`(()=>{const buttons=Array.from(document.querySelectorAll('button[aria-label="Previous clip"],button[aria-label="Next clip"]'));return buttons.length>0&&buttons.every(b=>b.disabled);})()`), 'viewer must skip the pending clip');
  await cdp.evaluate(`document.querySelector('.viewer-head .modal-close').click();window.__viceSmoke.socket.onmessage({data:JSON.stringify({type:'clip_deleted',slug:'test-neighbour'})})`);
  await until(() => cdp.evaluate(`!document.querySelector('.viewer-video')`), 'neighbour viewer did not close');
  await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.textContent.includes('Settings')).click()`);
  await until(() => cdp.evaluate(`Boolean(document.querySelector('[role=combobox][aria-label="Theme"]'))`), 'navigation was blocked by background trim');
  if (process.env.VICE_SMOKE_RENAME_PENDING === '1') {
    await cdp.evaluate(`window.__viceSmoke.trimRequests.forEach(request=>request.finish())`);
    await until(() => cdp.evaluate(`Boolean(window.__viceSmoke.finishRename)`), 'rename did not start after trim completed');
    await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.textContent.toLowerCase().includes('all clips')).click()`);
    assert(await cdp.evaluate(`document.querySelector('.screen-keepalive:not([hidden]) .clip-card[data-trimming]')?.inert`), 'card became interactive during rename');
    await cdp.evaluate(`window.__viceSmoke.holdRefresh=true; window.__viceSmoke.refreshRequests=[]; window.__viceSmoke.finishRename()`);
    await until(() => cdp.evaluate(`Boolean(window.__viceSmoke.refreshRequests?.length)`), 'refresh did not start after rename');
    assert(await cdp.evaluate(`document.querySelector('.screen-keepalive:not([hidden]) .clip-card[data-trimming]')?.inert`), 'card became interactive during refresh');
    await cdp.evaluate(`window.__viceSmoke.holdRefresh=false; window.__viceSmoke.refreshRequests.forEach(finish=>finish()); window.__viceSmoke.restoreFetch()`);
  } else await cdp.evaluate(`window.__viceSmoke.restoreFetch(); window.__viceSmoke.trimRequests.forEach(request=>request.finish())`);
  await until(() => cdp.evaluate(`!document.querySelector('.trim-job')`), 'completed trim progress remained visible');
  await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.textContent.toLowerCase().includes('all clips')).click()`);
  await until(() => cdp.evaluate(`Boolean(document.querySelector('.clip-card .clip-thumb'))`), 'clip gallery did not reopen');
  await cdp.evaluate(`document.querySelector('.clip-card .clip-thumb').click()`);
  await until(() => cdp.evaluate(`document.querySelector('.viewer-video')?.readyState >= 2`), 'viewer did not reopen after background trim');
  await cdp.evaluate(`Array.from(document.querySelectorAll('.viewer-foot-btns button')).find(b=>b.textContent==='Trim').click()`);
  await until(() => cdp.evaluate(`document.querySelector('.trim-video')?.readyState >= 2`), 'trim did not reopen');
  await cdp.evaluate(`(()=>{
    const originalFetch=window.fetch;
    window.fetch=(url,init)=>String(url).endsWith('/trim')
      ? new Promise(resolve=>{window.__viceSmoke.failTrim=()=>resolve(new Response(JSON.stringify({error:'GPU unavailable'}),{status:500,headers:{'Content-Type':'application/json'}}));})
      : originalFetch(url,init);
    window.__viceSmoke.restoreFetch=()=>{window.fetch=originalFetch;};
    Array.from(document.querySelectorAll('.trim-modal button')).find(b=>b.textContent==='Replace original').click();
  })()`);
  await until(() => cdp.evaluate(`Boolean(Array.from(document.querySelectorAll('.trim-modal button')).find(b=>b.textContent==='Replace'))`), 'failure test confirmation did not appear');
  await cdp.evaluate(`Array.from(document.querySelectorAll('.trim-modal button')).find(b=>b.textContent==='Replace').click()`);
  await until(() => cdp.evaluate(`Boolean(document.querySelector('.trim-job'))`), 'failure test did not start a background job');
  await cdp.evaluate(`window.__viceSmoke.restoreFetch(); window.__viceSmoke.failTrim()`);
  await until(() => cdp.evaluate(`!document.querySelector('.trim-job') && document.body.textContent.includes('GPU unavailable')`), 'trim failure was not reported or job did not clear');
  await cdp.evaluate(`document.querySelector('.clip-card .clip-thumb').click()`);
  await until(() => cdp.evaluate(`document.querySelector('.viewer-video')?.readyState >= 2`), 'viewer did not reopen after failed trim');
  let discordEncoderShown = null;
  if (process.env.VICE_SMOKE_DISCORD_PROGRESS === '1') {
    await cdp.evaluate(`
      window.__viceDiscordEncoder=null;
      new MutationObserver(()=>{
        const label=document.querySelector('.share-sheet')?.innerText.match(/(?:h264|hevc)_(?:nvenc|vaapi|qsv|vulkan)|libx(?:264|265)/);
        if(label)window.__viceDiscordEncoder=label[0];
      }).observe(document.body,{childList:true,subtree:true,characterData:true});
      Array.from(document.querySelectorAll('.viewer-foot-btns button')).find(b=>b.textContent==='Share').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
    `);
    await until(() => cdp.evaluate(`window.__viceDiscordEncoder`), 'Discord conversion never displayed its actual encoder');
    await until(() => cdp.evaluate(`Boolean(document.querySelector('.share-copy-file:not(:disabled)'))`), 'Discord conversion did not publish a completed copy', 60000);
    discordEncoderShown = await cdp.evaluate(`window.__viceDiscordEncoder`);
  }
  const viewerLayouts = [];
  if (original) {
    for (const [width, height] of [[1920, 1080], [1280, 820], [800, 600]]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
      await delay(400);
      const layout = await cdp.evaluate(`(()=>{
        const rect=selector=>{const r=document.querySelector(selector).getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,right:r.right};};
        return {stack:rect('.viewer-stack'),video:rect('.viewer-stage'),picture:rect('.viewer-video'),controls:rect('.player-bar'),actions:rect('.viewer-foot-btns'),close:rect('.viewer-head .modal-close'),padding:parseFloat(getComputedStyle(document.querySelector('.video-viewer-scrim')).paddingLeft)};
      })()`);
      const margin = Math.max(layout.padding, (width - 880) / 4);
      assert(Math.abs(layout.stack.x - margin) < 1, `viewer should halve its old side margins at ${width}px: ${JSON.stringify(layout)}`);
      for (const key of ['stack','video','controls','actions','close']) {
        assert(layout[key].y >= layout.padding - 1 && layout[key].bottom <= height - layout.padding + 1, `${key} is clipped at ${width}x${height}: ${JSON.stringify(layout)}`);
      }
      assert(layout.video.height > 80, 'the enlarged viewer must retain visible video');
      assert(Math.abs(layout.picture.x - layout.video.x) < 1 && Math.abs(layout.picture.y - layout.video.y) < 1 && Math.abs(layout.picture.width - layout.video.width) < 1 && Math.abs(layout.picture.height - layout.video.height) < 1, `video must fit the stage at ${width}x${height}: ${JSON.stringify(layout)}`);
      viewerLayouts.push({width, height, margin: layout.stack.x, videoWidth: layout.video.width, videoHeight: layout.video.height});
      if (width === 1920) {
        const large = await cdp.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
        await fs.writeFile('/tmp/vice-viewer-large.png', Buffer.from(large.data, 'base64'));
      }
    }
  }
  let lifecycle = null;
  if (process.env.VICE_SMOKE_LIFECYCLE === '1') {
    await cdp.evaluate(`document.querySelector('.viewer-head .modal-close').click()`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video')`), 'viewer did not close');
    await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='All Clips').click()`);
    await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='Home').click()`);
    await Promise.all(Array.from({length: 200}, (_, i) => fs.link(path.join(root, 'clips/smoke.mp4'), path.join(root, `clips/gallery-${i}.mp4`))));
    assert((await fetch(`${base}/api/library/rescan`, {method: 'POST'})).ok);
    await until(() => cdp.evaluate(`document.querySelector('.nav-count')?.textContent==='201'`), 'gallery did not refresh');
    await delay(800);
    const hiddenCards = await cdp.evaluate(`document.querySelector('.screen-keepalive[hidden]')?.querySelectorAll('.clip-card').length`);
    assert(hiddenCards <= 96, `hidden gallery expanded itself to ${hiddenCards} cards`);
    assert.equal(await cdp.evaluate(`document.querySelectorAll('.clip-preview').length`), 0, 'idle cards must not allocate video players');
    const navigationTimes = [];
    for (const label of ['Settings', 'All Clips', 'Home', 'All Clips', 'Settings', 'All Clips']) {
      const elapsed = await cdp.evaluate(`new Promise(resolve=>{const start=performance.now();Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent===${JSON.stringify(label)}).click();requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(performance.now()-start)));})`);
      navigationTimes.push({label, ms: Math.round(elapsed)});
    }

    const galleryLayouts = [];
    for (const [width, expectedColumns] of [[1920,4],[960,2],[2560,4],[1280,2],[520,1]]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {width, height: 900, deviceScaleFactor: 1, mobile: false});
      await delay(100);
      const grid = await cdp.evaluate(`(()=>{const node=document.querySelector('.screen-keepalive .clip-grid');const card=node.querySelector('.clip-card');return {columns:getComputedStyle(node).gridTemplateColumns.split(' ').length,cardWidth:card.getBoundingClientRect().width,scrollWidth:document.documentElement.scrollWidth,viewport:innerWidth};})()`);
      assert.equal(grid.columns, expectedColumns, `gallery at ${width}px: ${JSON.stringify(grid)}`);
      assert(grid.scrollWidth <= grid.viewport, 'gallery must not introduce horizontal scrolling');
      galleryLayouts.push({width,...grid});
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 1280, height: 820, deviceScaleFactor: 1, mobile: false});
    for (let i = 0; i < 5; i++) {
      await cdp.evaluate(`{const pane=document.querySelector('.frame-content');pane.scrollTop=pane.scrollHeight;pane.dispatchEvent(new Event('scroll'));}`);
      await delay(200);
    }
    await until(() => cdp.evaluate(`document.querySelectorAll('.screen-keepalive .clip-card').length === 201`), 'scrolling stopped at the first page');
    const oldOpenMs = await cdp.evaluate(`new Promise(resolve=>{const start=performance.now();document.querySelector('.screen-keepalive .clip-card .clip-thumb').click();requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(performance.now()-start)));})`);
    assert(oldOpenMs < 2000, `opening an existing clip blocked rendering for ${oldOpenMs}ms`);
    await until(() => cdp.evaluate(`Boolean(document.querySelector('.viewer-video'))`), 'old clip viewer did not open');
    await cdp.evaluate(`document.querySelector('.viewer-head .modal-close').click()`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video')`), 'old clip viewer did not close');
    assert((await fetch(`${base}/api/trigger`, {method: 'POST'})).ok);
    await until(async () => {try {return (await fs.stat(path.join(root, 'clips/2026-replay.mp4'))).size === 7;} catch {return false;}}, 'fake replay never began writing');
    const statusStarted = Date.now();
    assert((await fetch(`${base}/api/status`)).ok);
    const statusMs = Date.now() - statusStarted;
    assert(statusMs < 500, `saving a replay blocked status for ${statusMs}ms`);
    assert((await fetch(`${base}/api/library/rescan`, {method: 'POST'})).ok);
    const during = await (await fetch(`${base}/api/clips`)).json();
    assert.equal(during.clips.length, 201, 'unfinished replay leaked into the library');
    await until(() => cdp.evaluate(`Array.from(document.querySelectorAll('.clip-name')).some(n=>n.textContent==='Vice_Clip_1')`), 'saved replay did not reach the gallery');
    const clips = (await (await fetch(`${base}/api/clips`)).json()).clips;
    const saved = clips.find(c => c.name === 'Vice_Clip_1.mp4');
    assert(saved && saved.duration > 7, 'published replay must have its finalized duration');
    let nativePlayback = null;
    if (process.env.VICE_SMOKE_NATIVE === '1') {
      const native = spawnSync('/usr/bin/python3', [path.join(repo, 'tools/ci/native-library-smoke.py'), base], {
        encoding: 'utf8', timeout: 45000, env: {...process.env, GDK_BACKEND:'x11'},
      });
      assert.equal(native.status, 0, `native WebKit test failed: ${native.stdout}\n${native.stderr}`);
      nativePlayback = JSON.parse(native.stdout.trim());
    }
    const newOpenMs = await cdp.evaluate(`new Promise(resolve=>{const card=Array.from(document.querySelectorAll('.clip-card')).find(c=>c.querySelector('.clip-name')?.textContent==='Vice_Clip_1');const start=performance.now();card.querySelector('.clip-thumb').click();requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(performance.now()-start)));})`);
    assert(newOpenMs < 2000, `opening a new clip blocked rendering for ${newOpenMs}ms`);
    await until(() => cdp.evaluate(`{const v=document.querySelector('.viewer-video');v&&v.currentTime>0.2&&v.videoWidth>0&&!v.error}`), 'new replay stuck buffering', 30000);
    await cdp.evaluate(`document.querySelector('.viewer-video').pause()`);
    const after = saved.video_url;
    const renamed = await (await fetch(`${base}/api/clips/${saved.slug}/rename`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:' .Exact name! #1?  '})})).json();
    assert.equal(renamed.name, ' .Exact name! #1?  .mp4');
    assert.equal(renamed.slug, saved.slug);
    await delay(500);
    assert(await cdp.evaluate(`document.querySelector('.viewer-video').paused`), 'metadata/rename update restarted paused playback');
    const trimSocket = new WebSocket(`${base.replace('http:', 'ws:')}/ws`);
    await once(trimSocket, 'open');
    const trimEvents = [];
    trimSocket.addEventListener('message', event=>{const msg=JSON.parse(String(event.data));if(msg.type==='trim_progress'&&msg.slug===saved.slug)trimEvents.push(msg);});
    const trimStarted = Date.now();
    const replaced = await fetch(`${base}/api/clips/${saved.slug}/trim`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({start:0.25,end:1.75,copy:false})});
    assert(replaced.ok, await replaced.text());
    const trimmed = await (await fetch(`${base}/api/clips/${saved.slug}`)).json();
    assert(Math.abs(trimmed.duration - 1.5) < 0.15, JSON.stringify(trimmed));
    assert.equal(trimmed.created_at, renamed.created_at, 'replacement must preserve the displayed date');
    const trimMs = Date.now() - trimStarted;
    await until(() => trimEvents.some(event=>event.phase==='uploading'&&event.progress===1), 'trim upload progress never completed');
    trimSocket.close();
    assert(trimEvents.some(event=>event.phase==='encoding'&&event.encoder), 'trim must report its actual encoder');
    const noOpStarted = Date.now();
    assert((await fetch(`${base}/api/clips/${saved.slug}/trim`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({start:0,end:trimmed.duration,copy:false})})).ok);
    const noOpMs = Date.now() - noOpStarted;
    assert(noOpMs < 500, `unchanged trim took ${noOpMs}ms`);
    assert.notEqual(trimmed.video_url, after, 'replace must invalidate the old playback revision');
    lifecycle = {statusMs, hiddenCards, navigationTimes, oldOpenMs, newOpenMs, nativePlayback, galleryLayouts, galleryCards: 202, trimMs, trimEncoder:trimEvents.find(event=>event.phase==='encoding')?.encoder, noOpMs, literalName: renamed.name};
    await cdp.evaluate(`document.querySelector('.viewer-head .modal-close').click()`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video')`), 'viewer did not close after trim');
    await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='Settings').click()`);
    await until(() => cdp.evaluate(`Boolean(document.querySelector('[role=combobox][aria-label="Theme"]'))`), 'appearance selector missing');
    assert.equal(await cdp.evaluate(`document.documentElement.dataset.appearance`), 'light');
    await cdp.evaluate(`document.querySelector('[role=combobox][aria-label="Theme"]').click();Array.from(document.querySelectorAll('[role=option]')).find(o=>o.textContent==='Dark').click()`);
    await until(() => cdp.evaluate(`document.documentElement.dataset.appearance==='dark'&&getComputedStyle(document.documentElement).getPropertyValue('--vice-bg').trim()==='#040506'`), 'dark theme did not apply');
    await until(async () => (await (await fetch(`${base}/api/config`)).json()).ui?.theme === 'dark', 'dark theme was not persisted');
    const icon = await cdp.evaluate(`(()=>{const canvas=document.createElement('canvas');canvas.width=canvas.height=96;const ctx=canvas.getContext('2d');ctx.fillStyle='#ff5722';ctx.fillRect(0,0,96,96);return canvas.toDataURL('image/png');})()`);
    const playlistResponse = await fetch(`${base}/api/playlists`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Artwork test',emoji:'',icon})});
    assert(playlistResponse.ok, await playlistResponse.text());
    await until(() => cdp.evaluate(`Array.from(document.querySelectorAll('.playlist-icon-image')).some(img=>img.src.startsWith('data:image/png')&&img.complete&&img.naturalWidth===96)`), 'uploaded playlist image did not render');
    await cdp.evaluate(`Array.from(document.querySelectorAll('.sidenav-playlists .nav-item')).find(b=>b.querySelector('.nav-label')?.textContent==='Artwork test').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:80,clientY:160}))`);
    await until(() => cdp.evaluate(`Boolean(Array.from(document.querySelectorAll('.ctx-item')).find(b=>b.textContent.includes('Edit playlist')))`), 'playlist editor action missing');
    await cdp.evaluate(`Array.from(document.querySelectorAll('.ctx-item')).find(b=>b.textContent.includes('Edit playlist')).click()`);
    await until(() => cdp.evaluate(`Boolean(document.querySelector('.npl-icon-options input[type="file"]'))`), 'playlist icon upload option missing');
    await cdp.evaluate(`(()=>{const canvas=document.createElement('canvas');canvas.width=canvas.height=128;const ctx=canvas.getContext('2d');ctx.fillStyle='#02ff40';ctx.fillRect(0,0,128,128);const bytes=Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]),c=>c.charCodeAt(0));const transfer=new DataTransfer();transfer.items.add(new File([bytes],'custom-icon.png',{type:'image/png'}));const input=document.querySelector('.npl-icon-options input[type="file"]');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await until(() => cdp.evaluate(`(()=>{const img=document.querySelector('.npl-preview .playlist-icon-image');return img?.complete&&img.naturalWidth===96&&document.querySelector('.modal-foot button:last-child')?.disabled===false;})()`), 'uploaded icon did not finish resizing');
    await cdp.evaluate(`document.querySelector('.modal-foot button:last-child').click()`);
    await until(() => cdp.evaluate(`!document.querySelector('.npl-icon-options')`), 'playlist icon edit did not save');
    const persistedPlaylists = (await (await fetch(`${base}/api/playlists`)).json()).playlists;
    assert(persistedPlaylists.find(p=>p.name==='Artwork test')?.icon.startsWith('data:image/png;base64,'));
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 1280, height: 820, deviceScaleFactor: 1, mobile: false});
    const darkPng = await cdp.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
    await fs.writeFile('/tmp/vice-dark-theme.png', Buffer.from(darkPng.data, 'base64'));
    lifecycle.darkTheme = true; lifecycle.playlistIcon = true;
  }
  let liveTags = false;
  if (process.env.VICE_SMOKE_LIVE_TAGS === '1') {
    const sourceBeforeTags = await cdp.evaluate(`document.querySelector('.viewer-video').getAttribute('src')`);
    assert((await fetch(`${base}/api/playlists/auto%3Alive-tag/clips`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({slug:'smoke'})})).ok);
    await until(() => cdp.evaluate(`document.querySelector('.clip-game')?.textContent==='Live tag game'&&document.querySelector('.player-titles .mono')?.textContent==='Live tag game'`), 'adding a game tag did not update the card and open viewer immediately', 2000);
    assert.equal(await cdp.evaluate(`document.querySelector('.viewer-video').getAttribute('src')`), sourceBeforeTags, 'a tag update must not reload the video');
    assert((await fetch(`${base}/api/playlists/auto%3Alive-tag/clips/smoke`, {method:'DELETE'})).ok);
    await until(() => cdp.evaluate(`Boolean(document.querySelector('.clip-game[data-untagged]'))&&document.querySelector('.player-titles .mono')?.textContent===''`), 'removing a tag left stale labels', 2000);
    assert.equal(await cdp.evaluate(`document.querySelector('.viewer-video').getAttribute('src')`), sourceBeforeTags, 'removing a tag must not reload the video');
    liveTags = true;
  }
  let keyboardSeek = false;
  if (process.env.VICE_SMOKE_KEYS === '1') {
    assert(original, 'precise arrow-key assertions use an original complete recording');
    const initial = await cdp.evaluate(`document.querySelector('.viewer-video').getAttribute('src')`);
    await cdp.evaluate(`{const video=document.querySelector('.viewer-video');video.pause();video.currentTime=1;}`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').seeking`), 'setup seek did not complete');
    const press = async key => {await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key,code:key});await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key,code:key});};
    await press('ArrowRight');
    await until(() => cdp.evaluate(`Math.abs(document.querySelector('.viewer-video').currentTime-6)<0.15`), 'Right arrow did not seek five seconds');
    assert.equal(await cdp.evaluate(`document.querySelector('.viewer-video').getAttribute('src')`), initial, 'arrow key switched clips');
    assert(await cdp.evaluate(`document.querySelector('.viewer-video').paused`), 'seeking should preserve pause');
    await press('ArrowLeft');
    await until(() => cdp.evaluate(`Math.abs(document.querySelector('.viewer-video').currentTime-1)<0.15`), 'Left arrow did not seek back five seconds');
    await press('ArrowLeft');
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').currentTime<0.05`), 'Left arrow did not clamp to zero');
    await cdp.evaluate(`document.querySelector('.viewer-video').currentTime=7`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video').seeking`), 'end setup seek did not complete');
    await press('ArrowRight');
    await until(() => cdp.evaluate(`{const v=document.querySelector('.viewer-video');v.currentTime<=v.duration&&v.currentTime>v.duration-0.15}`), 'Right arrow did not clamp to end');
    await cdp.evaluate(`document.querySelector('.viewer-heading h2').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
    await until(() => cdp.evaluate(`Boolean(document.querySelector('.viewer-rename'))`), 'rename input did not open');
    const before = await cdp.evaluate(`document.querySelector('.viewer-video').currentTime`);
    await press('ArrowLeft');
    assert.equal(await cdp.evaluate(`document.querySelector('.viewer-video').currentTime`), before, 'editing a name must not seek the video');
    await press('Escape');
    keyboardSeek = true;
  }
  let replayCache = false;
  if (process.env.VICE_SMOKE_REPLAY_CACHE === '1') {
    assert(original, 'replay cache regression uses original media');
    const source = await cdp.evaluate(`document.querySelector('.viewer-video').currentSrc`);
    const session = new URL(source).searchParams.get('playback_session');
    assert(session, 'viewer did not acquire a playback session');
    const cacheRoot = path.join(root, 'cache/playback');
    const entry = (await fs.readdir(cacheRoot, {recursive:true})).find(name => path.basename(name) === session + '.cache');
    assert(entry, 'playback cache file is missing');
    const spool = path.join(cacheRoot, entry);
    assert((await fs.stat(spool)).size > 0, 'downloaded video has no session spool');
    await cdp.evaluate(`{const v=document.querySelector('.viewer-video');v.currentTime=v.duration-0.25;v.play();}`);
    await until(() => cdp.evaluate(`document.querySelector('.viewer-video').ended`), 'clip never reached EOS');
    assert((await fs.stat(spool)).size > 0, 'EOS released the cached recording');
    assert((await fetch(`${base}/api/playback/${session}/touch`, {method:'POST'})).ok, 'EOS released the playback session');
    await cdp.evaluate(`{const v=document.querySelector('.viewer-video');v.currentTime=0;v.play();}`);
    await until(() => cdp.evaluate(`{const v=document.querySelector('.viewer-video');v.currentTime>0.1&&!v.paused&&!v.error}`), 'cached clip did not replay', 3000);
    assert.equal(await cdp.evaluate(`document.querySelector('.viewer-video').currentSrc`), source, 'replay changed the video source');
    await cdp.evaluate(`document.querySelector('.viewer-head .modal-close').click()`);
    await until(async () => {
      try {await fs.stat(spool);return false;} catch(error) {if(error.code==='ENOENT')return true;throw error;}
    }, 'closing the player did not release its spool');
    assert.equal((await fetch(`${base}/api/playback/${session}/touch`, {method:'POST'})).status, 404, 'closed session is still live');
    replayCache = true;
  }
  const png = await cdp.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
  await fs.writeFile(screenshot, Buffer.from(png.data, 'base64'));
  let codecSettings = false;
  if (process.env.VICE_SMOKE_BITRATE_RANGE === '1') {
    await cdp.evaluate(`document.querySelector('.viewer-head .modal-close')?.click()`);
    await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='Settings').click()`);
    await until(() => cdp.evaluate(`Boolean(document.querySelector('[role=combobox][aria-label="Recording bitrate"]'))`), 'bitrate setting was not rendered');
    const chevronAlignment = await cdp.evaluate(`{const button=document.querySelector('[role=combobox][aria-label="Recording bitrate"]');const b=button.getBoundingClientRect(),c=button.querySelector('.select-chevron').getBoundingClientRect();({vertical:Math.abs((b.top+b.bottom-c.top-c.bottom)/2),right:b.right-c.right})}`);
    assert(chevronAlignment.vertical < 1 && chevronAlignment.right >= 8 && chevronAlignment.right <= 15, `dropdown chevron is misaligned: ${JSON.stringify(chevronAlignment)}`);
    await cdp.evaluate(`document.querySelector('[role=combobox][aria-label="Recording bitrate"]').click()`);
    const menuBackgrounds = await cdp.evaluate(`{const root=document.documentElement,old=root.dataset.appearance;root.dataset.appearance='dark';const dark=getComputedStyle(document.querySelector('.select-menu')).backgroundColor;root.dataset.appearance='light';const light=getComputedStyle(document.querySelector('.select-menu')).backgroundColor;root.dataset.appearance=old;({dark,light})}`);
    assert.equal(menuBackgrounds.dark, 'rgb(11, 13, 17)', 'dark dropdown background');
    assert.equal(menuBackgrounds.light, 'rgb(229, 230, 233)', 'light dropdown background');
    await cdp.evaluate(`Array.from(document.querySelectorAll('[role=option]')).find(o=>o.textContent==='Quality-based').click()`);
    await until(() => cdp.evaluate(`Boolean(document.querySelector('.bitrate-range-track'))`), 'range bar missing');
    await cdp.evaluate(`document.querySelector('.bitrate-range-track').scrollIntoView({block:'center'})`);
    const values = () => cdp.evaluate(`Array.from(document.querySelectorAll('.bitrate-range-track input')).map(i=>Number(i.value))`);
    const drag = async (which, value, offset = 0) => {
      const point = await cdp.evaluate(`{const el=document.querySelectorAll('.bitrate-range-track input')[${which}],r=el.getBoundingClientRect();({x:r.left+9+(Number(el.value)-1)/199*(r.width-18)+${offset},y:r.top+r.height/2,w:r.width,left:r.left})}`);
      const end = point.left + 9 + (value - 1) / 199 * (point.w - 18);
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x,y:point.y});
      await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:point.x,y:point.y,button:'left',clickCount:1});
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:end,y:point.y,button:'left',buttons:1});
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:end,y:point.y,button:'left',clickCount:1});
    };
    await drag(0, 10);
    assert.deepEqual(await values(), [10, 50], 'minimum thumb did not drag');
    await drag(1, 60);
    assert.deepEqual(await values(), [10, 60], 'maximum thumb did not drag');
    await drag(1, 10);
    assert.deepEqual(await values(), [10, 10], 'thumbs did not meet');
    await drag(0, 5, -10);
    assert.deepEqual(await values(), [5, 10], 'coincident minimum thumb could not drag');
    await drag(0, 10);
    await drag(1, 20, 10);
    assert.deepEqual(await values(), [10, 20], 'coincident maximum thumb could not drag');
    for (const [which, key, expected] of [[0, 'ArrowLeft', [9,20]], [1, 'ArrowRight', [9,21]]]) {
      await cdp.evaluate(`document.querySelectorAll('.bitrate-range-track input')[${which}].focus()`);
      await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key,code:key,windowsVirtualKeyCode:key==='ArrowLeft'?37:39});
      await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key,code:key,windowsVirtualKeyCode:key==='ArrowLeft'?37:39});
      assert.deepEqual(await values(), expected, `${key} did not adjust thumb`);
    }
    await drag(1, 9);
    assert.deepEqual(await values(), [9, 9], 'thumbs did not meet for keyboard test');
    for (const [which, key, expected] of [[0, 'ArrowLeft', [8,9]], [0, 'ArrowRight', [9,9]], [1, 'ArrowRight', [9,10]]]) {
      await cdp.evaluate(`document.querySelectorAll('.bitrate-range-track input')[${which}].focus()`);
      await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key,code:key,windowsVirtualKeyCode:key==='ArrowLeft'?37:39});
      await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key,code:key,windowsVirtualKeyCode:key==='ArrowLeft'?37:39});
      assert.deepEqual(await values(), expected, `${key} did not adjust coincident thumb`);
    }
  }
  if (process.env.VICE_SMOKE_CODEC === '1') {
    await cdp.evaluate(`document.querySelector('.viewer-head .modal-close')?.click()`);
    await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='Settings').click()`);
    await until(() => cdp.evaluate(`Boolean(document.querySelector('[role=combobox][aria-label="Recording and sharing codec"]'))`), 'codec setting was not rendered');
    assert.equal(await cdp.evaluate(`document.querySelector('[role=combobox][aria-label="Recording and sharing codec"]').textContent`), 'H.265 / HEVC (recommended)', 'new codec preference must default to HEVC');
    for (const codec of ['h264', 'hevc']) {
      await cdp.evaluate(`document.querySelector('[role=combobox][aria-label="Recording and sharing codec"]').click();Array.from(document.querySelectorAll('[role=option]')).find(o=>o.textContent.startsWith('${codec === 'h264' ? 'H.264' : 'H.265'}')).click()`);
      await until(() => cdp.evaluate(`Boolean(document.querySelector('.save-bar[data-dirty] .btn:not(.btn-quiet):not(:disabled)'))`), 'codec change was not saveable');
      await cdp.evaluate(`document.querySelector('.save-bar .btn:not(.btn-quiet)').click()`);
      await until(async () => {
        const config=await (await fetch(`${base}/api/config`)).json();
        return config.recording.video_codec===codec&&config.recording.encoder==='auto';
      }, 'codec setting did not persist');
      await until(() => cdp.evaluate(`!document.querySelector('.save-bar[data-dirty]')`), 'saved codec remained dirty');
      await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='All Clips').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='Settings').click()`);
      await until(() => cdp.evaluate(`document.querySelector('[role=combobox][aria-label="Recording and sharing codec"]')?.textContent.startsWith('${codec === 'h264' ? 'H.264' : 'H.265'}')`), 'saved codec was lost after leaving settings');
    }
    codecSettings = true;
  }
  let deleteResponsiveness = false;
  if (process.env.VICE_SMOKE_DELETE === '1') {
    await cdp.evaluate(`document.querySelector('.viewer-head .modal-close')?.click()`);
    await until(() => cdp.evaluate(`!document.querySelector('.viewer-video')`), 'viewer did not close before delete');
    await cdp.evaluate(`Array.from(document.querySelectorAll('.nav-item')).find(b=>b.querySelector('span')?.textContent==='All Clips').click()`);
    for (const fail of [true, false]) {
      await until(() => cdp.evaluate(`Boolean(document.querySelector('.clip-card button[aria-label="Delete"]'))`), 'clip did not appear for delete');
      await cdp.evaluate(`document.querySelector('.clip-card button[aria-label="Delete"]').click()`);
      await until(() => cdp.evaluate(`Boolean(document.querySelector('.btn-danger-solid'))`), 'delete confirmation missing');
      await cdp.evaluate(`document.querySelector('.btn-danger-solid').click()`);
      await until(() => pausedDeletion, 'delete request was not issued');
      await until(() => cdp.evaluate(`!document.querySelector('.clip-card')`), 'clip waited for the network before disappearing', 500);
      // A concurrent library reload still contains the file. It must not make
      // a pending deletion reappear or reopen a hover download.
      assert((await fetch(`${base}/api/library/rescan`, {method:'POST'})).ok);
      await delay(250);
      assert(await cdp.evaluate(`!document.querySelector('.clip-card')`), 'pending deletion reappeared after a stale library refresh');
      const requestId = pausedDeletion; pausedDeletion = null;
      if (fail) {
        await cdp.send('Fetch.fulfillRequest', {requestId, responseCode:403, responseHeaders:[{name:'Content-Type',value:'application/json'}], body:Buffer.from(JSON.stringify({error:'simulated read-only share'})).toString('base64')});
        await until(() => cdp.evaluate(`Boolean(document.querySelector('.clip-card'))`), 'failed deletion did not restore the clip');
      } else {
        await cdp.send('Fetch.continueRequest', {requestId});
        await until(async () => (await fetch(`${base}/api/clips/smoke`)).status===404, 'confirmed deletion did not remove the file');
        assert(await cdp.evaluate(`!document.querySelector('.clip-card')`));
      }
    }
    deleteResponsiveness = true;
  }
  console.log(JSON.stringify({ok: true, originalQuality: original, firstFrameMs, discordEncoderShown, viewerLayouts, lifecycle, liveTags, keyboardSeek, thumbnailRecovery, replayCache, codecSettings, deleteResponsiveness, playedBeforeConversionFinished: !original, rangeRequests: true, ...result, screenshot}, null, 2));
  }
  }
} catch (error) {
  if (error.message === 'MIC_UPGRADE_SMOKE_PASSED') {
    console.log('Microphone toggle upgraded legacy capture and preserved custom tracks.');
  } else if (error.message === 'AUDIO_MIX_NONDEFAULT_SMOKE_PASSED') {
    console.log('A non-default Mix plays through one native preview.');
  } else if (error.message === 'AUDIO_MIX_SMOKE_PASSED') {
    console.log('One native preview matches the saved audio mix and supports seeking.');
  } else if (error.message === 'AUDIO_PENDING_SMOKE_PASSED') {
    console.log('Video audio remains available until the native preview starts.');
  } else if (error.message === 'AUDIO_GUIDE_SMOKE_PASSED' || error.message === 'AUDIO_CONTINUITY_SMOKE_PASSED' || error.message === 'AUDIO_DELAY_SMOKE_PASSED' || error.message === 'AUDIO_FAILURE_SMOKE_PASSED' || error.message === 'AUDIO_RAPID_SMOKE_PASSED') {
    console.log(error.message === 'AUDIO_GUIDE_SMOKE_PASSED' ? 'Single-track guidance opens Audio settings.' : error.message === 'AUDIO_DELAY_SMOKE_PASSED' ? 'Delayed audio sources recover successfully.' : error.message === 'AUDIO_FAILURE_SMOKE_PASSED' ? 'Failed audio boost can return to native playback.' : error.message === 'AUDIO_RAPID_SMOKE_PASSED' ? 'Rapid audio transitions retain native playback.' : 'Single audio source played continuously.');
  } else {
  console.error(error);
  if (cdp) { try { console.error('Page state:', await cdp.evaluate(`({url:location.href,visibility:document.visibilityState,seekEvents:window.__viceSmoke?.seekEvents,thumbnail:document.querySelector('.clip-card')?.getBoundingClientRect().toJSON(),body:document.body.innerText.slice(0,3000),videos:Array.from(document.querySelectorAll('video')).map(v=>({src:v.currentSrc,width:v.videoWidth,duration:v.duration,currentTime:v.currentTime,paused:v.paused,seeking:v.seeking,readyState:v.readyState,error:v.error&&{code:v.error.code,message:v.error.message}}))})`)); } catch {} }
  console.error('Daemon log:', daemonLog.slice(-5000));
  console.error('Browser log:', browserLog.slice(-3000));
  console.error('Browser activity:', JSON.stringify(activity));
  console.error('Browser exceptions:', JSON.stringify(diagnostics));
  process.exitCode = 1;
  }
} finally {
  cdp?.close();
  await stop(browser);
  await stop(daemon);
  await fs.rm(root, {recursive: true, force: true});
}
