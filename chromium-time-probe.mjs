import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Node.js 22.15+ (native WebSocket). Launches a fresh Chromium/Edge profile.
// Usage: node chromium-time-probe.mjs "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
const [browserPath] = process.argv.slice(2);
if (!browserPath || typeof WebSocket !== 'function') {
  console.error('Usage: node chromium-time-probe.mjs <browser executable> (Node.js 22.15+)');
  process.exit(1);
}

const HTTP_DELAY_MS = 650;
const SAMPLE_MS = 1150;
const FIXED_BUDGET_MS = 2000;
const PACE_MS = 100;

function probePage() {
  const canvas = document.querySelector('canvas');
  const context = canvas.getContext('2d');
  const withAudio = document.querySelector('#with-audio');
  const videoOnly = document.querySelector('#video-only');
  const audio = new AudioContext();
  const animation = document.querySelector('div').animate(
    [{ opacity: 0.4 }, { opacity: 1 }],
    { duration: 60_000, iterations: Infinity },
  );

  let ticks = 0;
  let frames = 0;
  let frameTimestamp = 0;
  setInterval(() => ticks++, 50);
  function onFrame(timestamp) {
    frames++;
    frameTimestamp = timestamp;
    requestAnimationFrame(onFrame);
  }
  requestAnimationFrame(onFrame);

  // Record a single finite local clip. The oscillator also keeps Web Audio active.
  window.ready = (async () => {
    await audio.resume();
    const destination = audio.createMediaStreamDestination();
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.value = 0.03;
    oscillator.connect(gain);
    gain.connect(destination);
    gain.connect(audio.destination);
    oscillator.start();

    const videoTrack = canvas.captureStream(25).getVideoTracks()[0];
    function startRecording(tracks) {
      const recorder = new MediaRecorder(new MediaStream(tracks), { mimeType: 'video/webm' });
      const clip = new Promise((resolve, reject) => {
        recorder.ondataavailable = ({ data }) => resolve(data);
        recorder.onerror = ({ error }) => reject(error);
      });
      recorder.start();
      return { recorder, clip };
    }
    let color = 0;
    const draw = () => {
      color = (color + 5) % 255;
      context.fillStyle = `rgb(${color}, 90, ${255 - color})`;
      context.fillRect(0, 0, canvas.width, canvas.height);
    };
    draw();
    const drawInterval = setInterval(draw, 40);
    const recordings = [
      startRecording([videoTrack, destination.stream.getAudioTracks()[0]]),
      startRecording([videoTrack]),
    ];
    await new Promise(resolve => setTimeout(resolve, 5200));
    for (const { recorder } of recordings) recorder.stop();
    clearInterval(drawInterval);
    const [audioClip, silentClip] = await Promise.all(recordings.map(({ clip }) => clip));
    videoTrack.stop();
    withAudio.src = URL.createObjectURL(audioClip);
    videoOnly.src = URL.createObjectURL(silentClip);
    await Promise.all([withAudio.play(), videoOnly.play()]);
    return { audioState: audio.state, audioClipBytes: audioClip.size, silentClipBytes: silentClip.size };
  })();

  window.prepare = async (rate) => {
    await Promise.all([withAudio, videoOnly].map(async video => {
      video.playbackRate = rate;
      if (video.currentTime > 0.01) {
        const seeked = new Promise(resolve => video.addEventListener('seeked', resolve, { once: true }));
        video.currentTime = 0;
        await seeked;
      }
      await video.play();
    }));
    await animation.ready;
  };

  const fetches = {};
  window.startFetch = (name) => {
    fetches[name] = 'pending';
    fetch(`/delay?case=${encodeURIComponent(name)}`)
      .then(response => response.text())
      .then(() => { fetches[name] = 'complete'; })
      .catch(error => { fetches[name] = String(error); });
  };
  window.snapshot = name => ({
    dateMs: Date.now(),
    performanceMs: performance.now(),
    intervalTicks: ticks,
    rafCallbacks: frames,
    rafTimestampMs: frameTimestamp,
    animationMs: animation.currentTime,
    videoWithAudioMs: withAudio.currentTime * 1000,
    videoOnlyMs: videoOnly.currentTime * 1000,
    videoWithAudioFrames: withAudio.getVideoPlaybackQuality().totalVideoFrames,
    videoOnlyFrames: videoOnly.getVideoPlaybackQuality().totalVideoFrames,
    mediaRate: withAudio.playbackRate,
    webAudioMs: audio.currentTime * 1000,
    fetchState: fetches[name],
  });
}

const html = `<!doctype html><meta charset="utf-8"><title>Chromium time probe</title>
<canvas width="160" height="100"></canvas><div>Animation probe</div>
<video id="with-audio" width="160" height="100" playsinline></video>
<video id="video-only" width="160" height="100" muted playsinline></video>
<script>(${probePage.toString()})();</script>`;
const networkTimings = new Map();
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/delay') {
    const start = performance.now();
    await delay(HTTP_DELAY_MS);
    networkTimings.set(url.searchParams.get('case'), performance.now() - start);
    response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    response.end('ok');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(html);
});

class CDP {
  pending = new Map();
  events = new Set();
  nextId = 0;

  constructor(url) {
    this.socket = new WebSocket(url);
    this.socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      const reply = this.pending.get(message.id);
      if (reply) {
        this.pending.delete(message.id);
        reply(message.error, message.result);
      }
      for (const handler of this.events) handler(message);
    });
  }

  async open() {
    const result = await Promise.race([
      once(this.socket, 'open'),
      delay(10_000, 'timeout', { ref: false }),
    ]);
    if (result === 'timeout') throw new Error('CDP socket did not open');
  }

  send(method, params = {}, sessionId) {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket closed before ${method}`));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 12_000);
      this.pending.set(id, (error, result) => {
        clearTimeout(timer);
        if (error) reject(new Error(`${method}: ${error.message}`));
        else resolve(result);
      });
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  waitFor(method, sessionId) {
    let cancel;
    const promise = new Promise((resolve, reject) => {
      const handler = (message) => {
        if (message.method !== method || message.sessionId !== sessionId) return;
        cancel();
        resolve(message.params);
      };
      const timer = setTimeout(() => {
        cancel();
        reject(new Error(`${method} event timed out`));
      }, 12_000);
      cancel = () => {
        clearTimeout(timer);
        this.events.delete(handler);
      };
      this.events.add(handler);
    });
    return { promise, cancel };
  }
}

async function readDebugPort(profile, browser) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (browser.exitCode !== null) throw new Error(`Browser exited with code ${browser.exitCode}`);
    try {
      const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
      const port = Number(file.split(/\r?\n/, 1)[0]);
      if (port > 0) return port;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(100);
  }
  throw new Error('Browser did not expose a debug port');
}

async function runSamples(cdp, sessionId) {
  const send = (method, params) => cdp.send(method, params, sessionId);
  async function evaluate(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  async function grantBudget(budget) {
    const expired = cdp.waitFor('Emulation.virtualTimeBudgetExpired', sessionId);
    const start = performance.now();
    try {
      await Promise.all([
        send('Emulation.setVirtualTimePolicy', {
          policy: 'advance', budget, maxVirtualTimeTaskStarvationCount: 100,
        }),
        expired.promise,
      ]);
      return performance.now() - start;
    } finally {
      expired.cancel();
    }
  }

  const fixture = await evaluate('window.ready');
  const samples = [];
  const round = value => Math.round(value * 10) / 10;

  async function sample(name, duringSample) {
    const before = await evaluate(`startFetch('${name}'); snapshot('${name}')`);
    const start = performance.now();
    const budget = await duringSample(start);
    const after = await evaluate(`snapshot('${name}')`);
    const hostElapsedMs = performance.now() - start;
    const observed = { name, hostElapsedMs: round(hostElapsedMs), ...budget };
    for (const key of Object.keys(before)) {
      if (key === 'mediaRate') observed[key] = after[key];
      else if (typeof before[key] === 'number') observed[key] = round(after[key] - before[key]);
    }
    observed.documentAnimationRate = (await send('Animation.getPlaybackRate')).playbackRate;
    const http = networkTimings.get(name);
    observed.serverDelayMs = http === undefined ? null : round(http);
    observed.fetchState = after.fetchState;
    samples.push(observed);
  }

  await evaluate('prepare(1)');
  await sample('baseline', () => delay(SAMPLE_MS));

  await send('Animation.setPlaybackRate', { playbackRate: 2 });
  await evaluate('prepare(2)');
  await sample('explicit-rate', () => delay(SAMPLE_MS));

  await send('Animation.setPlaybackRate', { playbackRate: 1 });
  await evaluate('prepare(1)');
  await send('Emulation.setVirtualTimePolicy', { policy: 'pause' });
  await sample('fixed-budget', async start => {
    const budgetWallMs = round(await grantBudget(FIXED_BUDGET_MS));
    await delay(Math.max(0, SAMPLE_MS - (performance.now() - start)));
    return { budgetVirtualMs: FIXED_BUDGET_MS, budgetWallMs };
  });

  await sample('paced-budget', async start => {
    let granted = 0;
    let grants = 0;
    while (performance.now() - start < SAMPLE_MS) {
      await delay(Math.max(0, Math.min(PACE_MS, SAMPLE_MS - (performance.now() - start))));
      const elapsed = Math.min(SAMPLE_MS, performance.now() - start);
      const target = Math.floor(elapsed * 2);
      if (target > granted) {
        await grantBudget(target - granted);
        granted = target;
        grants++;
      }
    }
    return { budgetVirtualMs: granted, grants };
  });
  return { fixture, samples };
}

const profileRoot = await realpath(tmpdir());
const profile = await mkdtemp(join(profileRoot, 'chromium-time-probe-'));
let browser;
let cdp;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  browser = spawn(browserPath, [
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--headless=new',
    '--no-first-run', '--no-default-browser-check', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  await once(browser, 'spawn');

  const port = await readDebugPort(profile, browser);
  const discoveryURL = `http://127.0.0.1:${port}`;
  const [version, protocol] = await Promise.all(
    ['/json/version', '/json/protocol'].map(async route => {
      const response = await fetch(discoveryURL + route, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`${route}: HTTP ${response.status}`);
      return response.json();
    }),
  );
  if (!protocol.domains.find(domain => domain.domain === 'Emulation')
    ?.commands.some(command => command.name === 'setVirtualTimePolicy')) {
    throw new Error('This browser does not advertise Emulation.setVirtualTimePolicy');
  }
  cdp = new CDP(version.webSocketDebuggerUrl);
  await cdp.open();
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  const loaded = cdp.waitFor('Page.loadEventFired', sessionId);
  try {
    await Promise.all([
      cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` }, sessionId),
      loaded.promise,
    ]);
  } finally {
    loaded.cancel();
  }
  const results = await runSamples(cdp, sessionId);
  console.log(JSON.stringify({ browser: version.Browser, protocol: version['Protocol-Version'], ...results }, null, 2));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (cdp?.socket.readyState === WebSocket.OPEN) {
    await cdp.send('Browser.close').catch(() => {});
    cdp.socket.close();
  }
  if (browser && browser.exitCode === null && browser.signalCode === null) {
    await Promise.race([once(browser, 'exit').catch(() => {}), delay(2000, null, { ref: false })]);
    if (browser.exitCode === null && browser.signalCode === null) browser.kill();
  }
  server.closeAllConnections();
  server.close();
  try {
    const resolvedProfile = await realpath(profile);
    if (resolvedProfile !== profile || dirname(resolvedProfile) !== profileRoot) {
      throw new Error('Temporary profile path changed after creation');
    }
    await rm(resolvedProfile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  } catch (error) {
    console.error(`Could not remove the temporary profile ${profile}: ${error.message}`);
  }
}
