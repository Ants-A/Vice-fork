#!/usr/bin/env python3
"""Open old and new clips in the real WebKitGTK UI against an isolated daemon.

Invoked by player-smoke.mjs with VICE_SMOKE_NATIVE=1. Audio is muted at the
WebKit level; the daemon and all media are disposable test fixtures.
"""
import json
import http.server
import os
import sys
import threading
import time
import urllib.error
import urllib.request

# Match vice-app's native playback defaults before WebKit is initialized. Keep
# explicit environment overrides, just as the real app does.
os.environ.setdefault('WPE_SHELL_MEDIA_DISK_CACHE_SIZE_BYTES', '1048576')
os.environ.setdefault('WPE_SHELL_MEDIA_DISK_CACHE_SIZE_NSEC', '250000000')

import gi
gi.require_version('Gtk', '3.0')
gi.require_version('WebKit2', '4.1')
from gi.repository import GLib, Gtk, WebKit2

os.environ['PULSE_SERVER'] = 'unix:/nonexistent/vice-test-muted'
trim_test = os.environ.get('VICE_NATIVE_TRIM') == '1'
wait_test = os.environ.get('VICE_NATIVE_WAIT') == '1'
if (trim_test or wait_test) and (os.environ.get('VICE_SMOKE_REAL_LIBRARY') or os.environ.get('VICE_SMOKE_REMOTE_SOURCE')):
    raise SystemExit('Native trim and waiting tests require a disposable fixture library')
base = sys.argv[1]
proxy = None
if os.environ.get('VICE_SMOKE_REMOTE_SOURCE') == '1' or wait_test:
    source = os.environ['VICE_NATIVE_FIXTURE'] if wait_test else os.environ['VICE_SMOKE_MEDIA']
    class Proxy(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass
        def do_GET(self):
            if self.path.startswith('/v/'):
                if wait_test:
                    time.sleep(2.5)
                size = os.path.getsize(source)
                header = self.headers.get('Range', '')
                start, end = 0, size - 1
                if header.startswith('bytes=') and ',' not in header:
                    first, last = header[6:].split('-', 1)
                    start = int(first) if first else max(0, size - int(last))
                    end = min(size - 1, int(last)) if first and last else size - 1
                    self.send_response(206)
                    self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
                else:
                    self.send_response(200)
                self.send_header('Content-Type', 'video/mp4')
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Length', str(end - start + 1))
                self.end_headers()
                try:
                    with open(source, 'rb') as file:
                        file.seek(start)
                        remaining = end - start + 1
                        while remaining:
                            chunk = file.read(min(256 * 1024, remaining))
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                            remaining -= len(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    pass
            else:
                self.forward()
        def do_POST(self):
            self.forward()
        def forward(self):
            if self.path.startswith('/ws'):
                self.send_error(404)
                return
            body = self.rfile.read(int(self.headers.get('Content-Length', '0'))) if self.command == 'POST' else None
            request = urllib.request.Request(base + self.path, data=body, method=self.command,
                headers={'Content-Type': self.headers.get('Content-Type', 'application/json')})
            try:
                response = urllib.request.urlopen(request, timeout=20)
            except urllib.error.HTTPError as error:
                response = error
            with response:
                data = response.read()
                self.send_response(response.status)
                self.send_header('Content-Type', response.headers.get('Content-Type', 'application/octet-stream'))
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
    proxy = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{proxy.server_port}'
else:
    url = base
manager = WebKit2.UserContentManager()
manager.add_script(WebKit2.UserScript.new(
    "localStorage.setItem('vice_tutorial_shown','1');localStorage.setItem('vice_whats_new_seen','2.17.0');localStorage.setItem('vice-muted','1');",
    WebKit2.UserContentInjectedFrames.TOP_FRAME,
    WebKit2.UserScriptInjectionTime.START, None, None))
view = WebKit2.WebView.new_with_user_content_manager(manager)
view.set_is_muted(True)
window = Gtk.Window(title='Vice isolated native playback test')
window.set_default_size(1280, 820)
window.add(view)
start = time.monotonic()
busy = False
result = {'error': 'native test timed out'}

script = r'''(() => {
  // Polling can begin before the requested page replaces about:blank, whose
  // opaque origin cannot access localStorage.
  if (location.protocol !== 'http:' || location.origin === 'null') return JSON.stringify({stage:0});
  if (!window.__nativeTest) {
    localStorage.setItem('vice_tutorial_shown','1');
    localStorage.setItem('vice_whats_new_seen','2.17.0');
    localStorage.setItem('vice-muted','1');
    window.__nativeTest = {stage:0, times:[], readyTimes:[], playing:[], hoverActive:[], largestGap:0, last:performance.now()};
    setInterval(() => {const s=window.__nativeTest, now=performance.now(); s.largestGap=Math.max(s.largestGap,now-s.last); s.last=now;}, 50);
  }
  const s=window.__nativeTest;
  const nav=Array.from(document.querySelectorAll('.nav-item')).find(b=>b.textContent.toLowerCase().includes('all clips'));
  if(s.stage===0 && nav && !document.querySelector('.tutorial')) {nav.click();s.stage=1;}
  const cards=Array.from(document.querySelectorAll('.screen-keepalive:not([hidden]) .clip-card'));
  const target=__TARGET__;
  const selected=s.stage===1 ? cards.find(c=>c.querySelector('.clip-name')?.textContent!==target) : cards.find(c=>c.querySelector('.clip-name')?.textContent===target);
  if ((s.stage===1 || s.stage===3) && selected) {
    const c=selected;
    const thumb=c.querySelector('.clip-thumb');
    if (__HOVER__ && s.hoverStage!==s.stage) {
      c.scrollIntoView({block:'center'});
      thumb.dispatchEvent(new PointerEvent('pointerover',{bubbles:true,pointerType:'mouse'}));
      s.hoverStage=s.stage;s.hoverAt=performance.now();
    }
    if (!__HOVER__ || performance.now()-s.hoverAt>1200) {
      s.hoverActive.push(Boolean(c.querySelector('video.clip-preview')?.getAttribute('src')));
      s.before=performance.now(); thumb.click();
      requestAnimationFrame(()=>requestAnimationFrame(()=>s.times.push(performance.now()-s.before)));
      s.stage++;
    }
  }
  const video=document.querySelector('.viewer-video');
  const badge=document.querySelector('.viewer-timebadge')?.textContent.includes('Buffering video');
  if (__WAIT__ && s.stage===2 && video && badge) {
    s.waitingSeen=true;
    if (!s.closedDuringWait) {
      const close=document.querySelector('.viewer-head .modal-close');
      s.closeEnabled=Boolean(close && !close.disabled);
      close?.click();s.stage=2.25;
    }
  }
  if (__WAIT__ && s.stage===2.25 && !document.querySelector('.viewer-video')) {s.closedDuringWait=true;s.stage=2.3;}
  if (__WAIT__ && s.stage===2.3) {
    const card=cards.find(c=>c.querySelector('.clip-name')?.textContent!==target);
    if(card) {s.before=performance.now();card.querySelector('.clip-thumb').click();s.stage=2;}
  }
  if(s.stage===2 && s.times.length===1 && video && ((video.readyState>=2 && video.currentTime>0.1 && (!__WAIT__ || !badge)) || performance.now()-s.before>(__WAIT__ ? 30000 : 5000))) {
    s.readyTimes.push(performance.now()-s.before);
    s.playing.push(video.readyState>=2 && video.currentTime>0.1);
    if (__WAIT__) s.waitingCleared=!badge && s.playing[0];
    document.querySelector('.viewer-head .modal-close')?.click();s.stage=2.5;
  }
  if(s.stage===2.5 && !document.querySelector('.viewer-video')) s.stage=3;
  if(s.stage===4 && s.times.length===2 && video && ((video.readyState>=2 && video.currentTime>0.5) || performance.now()-s.before>(__WAIT__ ? 30000 : 5000))) {s.readyTimes.push(performance.now()-s.before);s.playing.push(video.readyState>=2 && video.currentTime>0.5);s.stage=5;}
  if (__TRIM__ && s.stage===5) {
    const button=Array.from(document.querySelectorAll('.viewer-foot-btns button')).find(b=>b.textContent==='Trim');
    if(button){button.click();s.stage=6;}
  }
  const trimVideo=document.querySelector('.trim-video');
  const drag=(index, fraction)=>{
    const track=document.querySelector('.trim-timeline').getBoundingClientRect();
    const handle=document.querySelectorAll('.trim-handle')[index];
    const rect=handle.getBoundingClientRect();
    handle.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,pointerId:1,clientX:rect.x+rect.width/2,clientY:rect.y+rect.height/2}));
    window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,buttons:1,pointerId:1,clientX:track.x+track.width*fraction,clientY:rect.y+rect.height/2}));
    window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1,clientX:track.x+track.width*fraction,clientY:rect.y+rect.height/2}));
  };
  if (__TRIM__ && s.stage===6 && trimVideo?.readyState>=2 && document.querySelectorAll('.trim-handle').length===2) {
    if (__FALLBACK__) {s.canvasToDataURL=HTMLCanvasElement.prototype.toDataURL;HTMLCanvasElement.prototype.toDataURL=function(){throw new Error('simulated unavailable canvas')};}
    drag(0,0.25);s.stage=6.1;
  }
  if (__TRIM__ && s.stage===6.1 && !trimVideo.seeking && trimVideo.currentTime>1.8) {drag(1,0.75);s.stage=6.2;}
  if (__TRIM__ && s.stage===6.2 && !trimVideo.seeking && trimVideo.currentTime>5.7) {
    const original=window.fetch;
    window.fetch=(url,init)=>String(url).endsWith('/trim') ? new Promise(resolve=>{s.finishTrim=()=>resolve(new Response(JSON.stringify({slug:'fixture'}),{status:200,headers:{'Content-Type':'application/json'}}));}) : original(url,init);
    s.restoreFetch=()=>{window.fetch=original;};
    Array.from(document.querySelectorAll('.trim-modal button')).find(b=>b.textContent==='Replace original')?.click();s.stage=7;
  }
  if (__TRIM__ && s.stage===7) {
    const confirm=Array.from(document.querySelectorAll('.trim-modal button')).find(b=>b.textContent==='Replace');
    if(confirm){confirm.click();s.stage=8;}
  }
  if (__TRIM__ && s.stage===8) {
    const card=document.querySelector('.screen-keepalive:not([hidden]) .clip-card[data-trimming]');
    const img=card?.querySelector('.clip-thumb img');
    if(card && img?.complete && img.naturalWidth>0 && s.finishTrim && !document.querySelector('.viewer-video')) {
      s.trim={inert:card.inert,opacity:parseFloat(getComputedStyle(card).opacity),duration:card.querySelector('.clip-duration')?.textContent,frame:img.currentSrc.startsWith('data:image/') || img.currentSrc.includes('/tf/'),fallback:img.currentSrc.includes('/tf/')};
      card.querySelector('.clip-thumb').click();s.stage=9;
    }
  }
  if (__TRIM__ && s.stage===9) {
    s.trim.blocked=!document.querySelector('.viewer-video');
    if (__FALLBACK__) HTMLCanvasElement.prototype.toDataURL=s.canvasToDataURL;
    s.restoreFetch();s.finishTrim();s.stage=10;
  }
  if (__TRIM__ && s.stage===10 && !document.querySelector('.trim-job') && !document.querySelector('.clip-card[data-trimming]')) s.stage=11;
  s.video=video ? {ready:video.readyState,time:video.currentTime,paused:video.paused,error:video.error?.code,source:video.currentSrc.replace(/\?.*/, '')} : null;
  if (video) {
    const v=video.getBoundingClientRect(), p=document.querySelector('.viewer-stage').getBoundingClientRect();
    s.fit={dx:v.x-p.x,dy:v.y-p.y,dw:v.width-p.width,dh:v.height-p.height,objectFit:getComputedStyle(video).objectFit};
  }
  s.cardCount=cards.length;
  return JSON.stringify(s);
})()'''.replace('__TARGET__', json.dumps(os.environ.get('VICE_NATIVE_TARGET', 'Vice_Clip_1'))).replace('__HOVER__', 'true' if os.environ.get('VICE_NATIVE_HOVER') == '1' else 'false').replace('__TRIM__', 'true' if trim_test else 'false').replace('__WAIT__', 'true' if wait_test else 'false').replace('__FALLBACK__', 'true' if os.environ.get('VICE_NATIVE_FRAME_FALLBACK') == '1' else 'false')

def evaluated(webview, task, _data):
    global busy, result
    busy = False
    try:
        value = webview.evaluate_javascript_finish(task).to_string()
        state = json.loads(value)
        result = state
        if state['stage'] == (11 if trim_test else 5):
            result = state
            Gtk.main_quit()
    except Exception as error:
        result = {'error': str(error)}
        Gtk.main_quit()

def poll():
    global busy
    if time.monotonic() - start > (60 if trim_test else 80 if wait_test else 35):
        Gtk.main_quit()
        return False
    if not busy:
        busy = True
        view.evaluate_javascript(script, -1, None, None, None, evaluated, None)
    return True

view.load_uri(url)
window.show_all()
GLib.timeout_add(150, poll)
Gtk.main()
window.destroy()
if proxy:
    proxy.shutdown()
print(json.dumps(result))
valid_trim = not trim_test or (result.get('trim', {}).get('inert') and result['trim']['opacity'] < 1 and result['trim']['duration'] == '4s' and result['trim']['frame'] and result['trim']['blocked'] and (os.environ.get('VICE_NATIVE_FRAME_FALLBACK') != '1' or result['trim']['fallback']))
valid_wait = not wait_test or all(result.get(key) for key in ('waitingSeen', 'closeEnabled', 'closedDuringWait', 'waitingCleared'))
valid_playing = not wait_test or (len(result.get('playing', [])) == 2 and all(result['playing']))
fit = result.get('fit', {})
valid_fit = fit.get('objectFit') == 'contain' and all(abs(fit.get(key, float('inf'))) < 1 for key in ('dx', 'dy', 'dw', 'dh'))
sys.exit(0 if result.get('stage') == (11 if trim_test else 5) and max(result['times']) < 2000 and result['largestGap'] < 2000 and valid_playing and valid_trim and valid_wait and (trim_test or valid_fit) else 1)
