#!/usr/bin/env python3
"""Opt-in WebKitGTK continuity test with synthetic audio and a private null sink."""
import array
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

repo = Path(__file__).resolve().parents[2]
required = ('pipewire', 'pipewire-pulse', 'wireplumber', 'dbus-run-session', 'pactl', 'parec', 'bun', 'ffmpeg')
missing = [name for name in required if not shutil.which(name)]
probe = subprocess.run(['/usr/bin/python3', '-c', "import gi; gi.require_version('WebKit2','4.1'); from gi.repository import WebKit2"], capture_output=True)
if missing or probe.returncode or not os.environ.get('DISPLAY'):
    print('SKIP: native audio test requires X11, WebKitGTK 4.1 and ' + ', '.join(required))
    sys.exit(0)

with tempfile.TemporaryDirectory(prefix='vice-native-audio-') as tmp:
    root = Path(tmp)
    for name in ('run', 'config', 'data', 'cache'):
        (root / name).mkdir()
    env = dict(os.environ, XDG_RUNTIME_DIR=str(root / 'run'), PIPEWIRE_RUNTIME_DIR=str(root / 'run'),
               XDG_CONFIG_HOME=str(root / 'config'), XDG_DATA_HOME=str(root / 'data'),
               XDG_CACHE_HOME=str(root / 'cache'), GIO_USE_VFS='local')
    env.pop('DBUS_SESSION_BUS_ADDRESS', None)
    env['PULSE_SERVER'] = 'unix:' + str(root / 'run/pulse/native')
    processes = []
    try:
        for cmd in (['pipewire'], ['pipewire-pulse'], ['dbus-run-session', '--', 'wireplumber', '-p', 'policy']):
            processes.append(subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if subprocess.run(['pactl', 'info'], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(.1)
        else:
            raise RuntimeError('private Pulse server did not start')
        subprocess.run(['pactl', 'load-module', 'module-null-sink', 'sink_name=vice_test'], env=env, check=True, stdout=subprocess.DEVNULL)
        deadline = time.monotonic() + 10
        while subprocess.run(['pactl', 'set-default-sink', 'vice_test'], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
            if time.monotonic() > deadline:
                raise RuntimeError('private null sink did not become available')
            time.sleep(.1)
        normal_rms = None
        for level, rapid in ((99, False), (100, False), (400, False), (400, True)):
            capture = root / f'{level}.raw'
            with capture.open('wb') as output:
                recorder = subprocess.Popen(['parec', '--device=vice_test.monitor', '--format=float32le', '--rate=48000', '--channels=2', '--raw'], env=env, stdout=output, stderr=subprocess.DEVNULL)
                try:
                    test_env = {key: value for key, value in os.environ.items() if not key.startswith('VICE_')}
                    test_env.update(VICE_SMOKE_NATIVE_ONLY='1', VICE_NATIVE_AUDIO_TEST='1',
                                    VICE_TEST_LEVEL=str(level), VICE_TEST_RAPID='1' if rapid else '0', PULSE_SERVER=env['PULSE_SERVER'],
                                    XDG_RUNTIME_DIR=env['XDG_RUNTIME_DIR'], PIPEWIRE_RUNTIME_DIR=env['PIPEWIRE_RUNTIME_DIR'])
                    result = subprocess.run(['bun', 'run', 'test:browser'], cwd=repo, env=test_env, capture_output=True, text=True, timeout=90)
                finally:
                    recorder.terminate()
                    recorder.wait(timeout=5)
            if result.returncode:
                raise RuntimeError(f'WebKit test at {level}% failed: {result.stdout}\n{result.stderr}')
            playback = json.loads(result.stdout)['nativePlayback']
            samples = array.array('f')
            samples.frombytes(capture.read_bytes())
            block = 9600  # 100 ms, stereo
            rms = [math.sqrt(sum(x*x for x in samples[i:i+block]) / block) for i in range(0, len(samples)-block, block)]
            longest = current = 0
            for value in rms:
                current = current + 1 if value > .01 else 0
                longest = max(longest, current)
            if longest < 70:
                raise RuntimeError(f'{level}%: null sink did not receive seven continuous seconds of synthetic audio (longest {longest / 10:.1f}s)')
            steady_rms = sorted(rms)[int(len(rms) * .9)]
            if level == 100:
                normal_rms = steady_rms
            elif level == 400 and not rapid:
                gain = steady_rms / normal_rms
                if not 3.8 <= gain <= 4.2:
                    raise RuntimeError(f'{level}%: expected 4× gain in the native preview, measured {gain:.2f}×')
            print(f'{"400→99% rapid" if rapid else str(level) + "%"}: {len(playback["samples"])} video-clock samples, {longest / 10:.1f}s continuous synthetic audio')
    finally:
        for process in reversed(processes):
            process.terminate()
        for process in reversed(processes):
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
