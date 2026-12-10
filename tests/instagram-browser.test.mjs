import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const browser = [
  process.env.CHROME_BIN,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].find(path => path && existsSync(path));

async function exercise() {
  const names = ['June', 'Jin', 'Alex', 'Alex'];
  let mode;
  let approvals;
  let clicks;
  let snapshot;
  let runEnded;
  let dialog;
  let focusedClicks;
  const observations = [];
  function blurFixture(restore) {
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    if (restore) setTimeout(() => { delete document.hasFocus; }, 250);
  }
  chrome.runtime.sendMessage = async message => {
    if (message.type === 'capture.record') {
      snapshot = message.snapshot;
      runEnded();
      return { ok: true, continue: false };
    }
    if (message.type === 'capture.error') throw Error(message.error);
    approvals.push(message);
    if (mode === 'regain-focus' || mode === 'lost-focus') blurFixture(mode === 'regain-focus');
    return { ok: mode !== 'cancelled' };
  };

  // Build the listbox variant of the native dialog with accessible checked state.
  document.querySelector('#share').onclick = () => {
    focusedClicks.push(document.hasFocus());
    dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', 'Share');
    dialog.innerHTML = '<input name="queryBox"><div role="listbox" aria-multiselectable="true"></div><button></button>';
    const list = dialog.querySelector('[role=listbox]');
    const send = dialog.querySelector('button');
    function count() { return list.querySelectorAll(':checked').length; }
    for (const [i, name] of names.entries()) {
      const option = document.createElement('div');
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.name = 'IGDRecipientContactSearchResultCheckbox';
      checkbox.setAttribute('aria-label', name);
      checkbox.value = String(i + 100);
      option.append(checkbox, name);
      list.append(option);
      checkbox.onchange = () => {
        option.setAttribute('aria-selected', String(checkbox.checked));
        const separate = count() > 1 && mode !== 'group-chat' ? ' separately' : '';
        send.textContent = 'Send' + separate + ' to ' + count() + (count() === 1 ? ' person' : ' people');
      };
    }
    send.onclick = () => {
      focusedClicks.push(document.hasFocus());
      clicks++;
      if (mode !== 'dialog-stays-open') dialog.remove();
    };
    if (mode === 'click-error') send.click = () => {
      HTMLElement.prototype.click.call(send);
      throw Error('Interrupted click');
    };
    if (mode === 'loading-share') {
      const content = document.createDocumentFragment();
      content.append(...dialog.childNodes);
      dialog.removeAttribute('aria-label');
      dialog.setAttribute('aria-busy', 'true');
      setTimeout(() => {
        dialog.setAttribute('aria-label', 'Share');
        dialog.removeAttribute('aria-busy');
        dialog.append(content);
      }, 350);
    }
    document.body.append(dialog);
  };

  function request(message) {
    return new Promise((resolve, reject) => {
      for (const receive of listeners) {
        try { receive(message, { id: chrome.runtime.id }, resolve); } catch (error) { reject(error); }
      }
    });
  }
  for (mode of ['partial', 'cancelled', 'group-chat', 'dialog-stays-open', 'click-error', 'regain-focus', 'lost-focus', 'wrong-id', 'loading-share']) {
    approvals = [];
    focusedClicks = [];
    clicks = 0;
    if (mode === 'regain-focus') blurFixture(true);
    const result = await request({ type: 'delivery.send', token: 'ticket', reelId: mode === 'wrong-id' ? 'Other' : 'Original', names: [...new Set([...names, 'Missing'])] });
    observations.push({ mode, result, approvals, clicks, focusedClicks, dialogOpen: dialog?.isConnected });
    delete document.hasFocus;
    dialog?.remove();
  }
  const known = await request({ type: 'delivery.likes', reelId: 'Original' });
  document.querySelector('[data-testid=like-count]').textContent = 'Hidden';
  const unknown = await request({ type: 'delivery.likes', reelId: 'Original' });
  const done = new Promise(resolve => { runEnded = resolve; });
  const cover = document.createElement('canvas');
  cover.getContext('2d').fillRect(0, 0, 16, 16);
  document.querySelector('video').poster = cover.toDataURL('image/png');
  await request({ type: 'capture.start', runId: 'view', intervalSeconds: 0.6, sources: { caption: true, frame: true, extraFrames: true, audio: true } });
  await done;
  snapshot.frames = snapshot.frames.map(data => data.split(',')[0]);
  const originalSnapshot = snapshot;
  const paused = [];
  let hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  function setHidden(value) {
    hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
  }
  const next = document.createElement('button');
  next.setAttribute('aria-label', 'Next reel');
  next.textContent = 'Next';
  document.querySelector('main').append(next);
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  for (const action of ['resume', 'stop']) {
    const observation = { saves: 0, hiddenAdvances: 0, advances: 0 };
    next.onclick = () => { observation.advances++; if (hidden) observation.hiddenAdvances++; };
    chrome.runtime.sendMessage = async message => {
      if (message.type === 'capture.record') observation.saves++;
      return { ok: true, continue: true };
    };
    await request({ type: 'capture.start', runId: action, intervalSeconds: 5, sources: { caption: true } });
    await pause(200);
    setHidden(true);
    await pause(300);
    if (action === 'stop') await request({ type: 'capture.stop', runId: action });
    setHidden(false);
    await pause(300);
    await request({ type: 'capture.stop', runId: action });
    paused.push(observation);
  }
  document.querySelector('#result').textContent = JSON.stringify({ observations, known, unknown, snapshot: originalSnapshot, paused });
}

async function readChromiumFixture(markup, path) {
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(markup);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const profile = await mkdtemp(join(tmpdir(), 'reels-browser-'));
  try {
    const { stdout, stderr } = await promisify(execFile)(browser, [
      '--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run',
      '--no-default-browser-check', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--user-data-dir=' + profile, '--virtual-time-budget=45000', '--dump-dom',
      'http://127.0.0.1:' + server.address().port + path
    ], { windowsHide: true, maxBuffer: 2 * 1024 * 1024, timeout: 60000 });
    const raw = stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.ok(raw?.startsWith('{'), raw || 'Missing fixture result: ' + stdout.slice(0, 400) + stderr.slice(-500));
    return JSON.parse(raw);
  } finally {
    server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
}

test('original permalink, partial recipient selection and a single separate send without a receipt in Chromium', { skip: !browser, timeout: 90000 }, async () => {
  const source = await Promise.all(['instagram-dom.js', 'capture.js', 'instagram-send.js'].map(file =>
    readFile(new URL('../extension/' + file, import.meta.url), 'utf8')));
  const markup = `<!doctype html><meta charset="utf-8"><main><article>
    <video width="240" height="160"></video><a href="/reel/Original/">Permalink</a>
    <h1>Original caption</h1><span data-testid="like-count">0</span>
    <button aria-label="Comment">Comment</button><button id="share"><svg width="12" height="12" aria-label="Share"></svg></button>
    </article></main><pre id="result">pending</pre>
    <script>const listeners=[]; window.chrome = { runtime: { id: 'fixture', onMessage: { addListener: cb => listeners.push(cb) } } };</script>
    ${source.map(js => '<script>' + js + '</script>').join('')}
    <script>(${exercise.toString()})().catch(e => document.querySelector('#result').textContent=e.stack)</script>`;
  const { observations, known, unknown, snapshot, paused } = await readChromiumFixture(markup, '/reel/Original/');
  const [partial, cancelled, group, open, interrupted, refocused, unfocused, wrong, loadingShare] = observations;
  assert.equal(partial.clicks, 1, JSON.stringify(partial));
  assert.equal(partial.result.status, 'sent');
  assert.deepEqual(partial.result.names, ['June', 'Jin']);
  assert.deepEqual(partial.result.held.map(row => row.name), ['Alex', 'Missing']);
  assert.deepEqual(partial.approvals[0].resolved, [{ name: 'June', identity: 'ig-id:100' }, { name: 'Jin', identity: 'ig-id:101' }]);
  assert.equal(cancelled.clicks, 0);
  assert.equal(cancelled.result.status, 'held');
  assert.equal(group.clicks, 0);
  assert.equal(open.clicks, 1);
  assert.equal(open.dialogOpen, true);
  assert.equal(open.result.status, 'sent');
  assert.equal(interrupted.clicks, 1);
  assert.equal(interrupted.result.status, 'unknown');
  assert.deepEqual(refocused.focusedClicks, [true, true]);
  assert.equal(refocused.result.status, 'sent');
  assert.equal(unfocused.approvals.length, 1);
  assert.equal(unfocused.clicks, 0);
  assert.equal(unfocused.result.status, 'held');
  assert.equal(wrong.clicks, 0);
  assert.equal(wrong.approvals.length, 0);
  assert.equal(loadingShare.clicks, 1);
  assert.equal(loadingShare.result.status, 'sent');
  assert.deepEqual(known, { ok: true, likes: 0 });
  assert.deepEqual(unknown, { ok: false, likes: null });
  assert.equal(snapshot.id, 'Original');
  assert.equal(snapshot.caption, 'Original caption');
  assert.equal(snapshot.url, 'https://www.instagram.com/reel/Original/');
  assert.match(snapshot.visitId, /^[\da-f-]{36}$/);
  assert.equal(snapshot.audio, null);
  assert.deepEqual(snapshot.frames, ['data:image/jpeg;base64']);
  assert.deepEqual(paused, [{ saves: 1, hiddenAdvances: 0, advances: 1 }, { saves: 1, hiddenAdvances: 0, advances: 0 }]);
});

function actionGroup(label, value) {
  return `<div>
    <span><div><div role="button"><div><span>
      <svg width="24" height="24" role="img" aria-label="${label}"><title>${label}</title></svg>
    </span></div></div></div></span>
    <div role="button"><div><div><div><span dir="auto"><span>${value}</span></span></div></div></div></div>
  </div>`;
}

function readRailLikes() {
  const item = ReelDOM.current();
  const rail = document.querySelector('#current .actions');
  const likeGroup = rail.firstElementChild;
  const label = likeGroup.querySelector('[dir="auto"] > span');
  const counts = {};
  for (const value of ['81', '0', '1,234', '1.2만', '2.5K', '좋아요']) {
    label.textContent = value;
    counts[value] = ReelDOM.likes(item);
  }
  label.closest('[role="button"]').remove();
  const missing = ReelDOM.likes(item);
  likeGroup.remove();
  const noLikeAction = ReelDOM.likes(item);
  const link = document.createElement('a');
  link.href = '/reel/Original/liked_by/';
  link.textContent = '좋아요 1,456개';
  item.root.append(link);
  return { active: item.id, counts, missing, noLikeAction, linked: ReelDOM.likes(item) };
}

test('reads only the current reel’s like count from its paired controls in Chromium', { skip: !browser }, async () => {
  const source = await readFile(new URL('../extension/instagram-dom.js', import.meta.url), 'utf8');
  const rail = likes => `<div class="actions">${actionGroup('좋아요', likes)}${actionGroup('댓글', '4')}
    ${actionGroup('리포스트', '23')}${actionGroup('공유', '230')}</div>`;
  const markup = `<!doctype html><meta charset="utf-8"><main>
    <article style="position:absolute;top:200vh"><video width="240" height="160"></video>
      <a href="/reel/Other/">Other</a>${rail('9,999')}</article>
    <article id="current"><video width="240" height="160"></video>
      <a href="/reel/Original/">Original</a>${rail('81')}</article>
    </main><pre id="result">pending</pre><script>${source}</script>
    <script>try { document.querySelector('#result').textContent = JSON.stringify((${readRailLikes.toString()})()); }
      catch (e) { document.querySelector('#result').textContent = e.stack; }</script>`;
  const result = await readChromiumFixture(markup, '/reels/');
  assert.equal(result.active, 'Original');
  assert.deepEqual(result.counts, { '81': 81, '0': 0, '1,234': 1234, '1.2만': 12000, '2.5K': 2500, '좋아요': null });
  assert.equal(result.missing, null);
  assert.equal(result.noLikeAction, null);
  assert.equal(result.linked, 1456);
});

async function captureFixture(body, exercise) {
  const sources = await Promise.all(['instagram-dom.js', 'capture.js', 'instagram-send.js'].map(file =>
    readFile(new URL('../extension/' + file, import.meta.url), 'utf8')));
  const html = `<!doctype html><meta charset="utf-8">${body}<pre id="result">pending</pre>
    <script>const listeners=[];window.chrome={runtime:{id:'fixture',onMessage:{addListener:fn=>listeners.push(fn)}}};
    const command = msg => new Promise(resolve => listeners.forEach(handle => handle(msg,{id:'fixture'},resolve)));</script>
    ${sources.map(source => '<script>' + source + '</script>').join('')}
    <script>(${exercise.toString()})().then(result => document.querySelector('#result').textContent=JSON.stringify(result),
      error => document.querySelector('#result').textContent=error.stack)</script>`;
  return readChromiumFixture(html, '/reel/Original/');
}

test('a foreground detail dialog owns the text even when its video is collapsed and its comments are loading', { skip: !browser }, async () => {
  const body = `<main><article><video width="240" height="160"></video><h1>Background caption</h1>
    <button aria-label="Comment"></button><span data-testid="like-count">999</span></article></main>
    <div role="dialog" id="detail"><article><a href="/p/Original/">Permalink</a>
    <video style="width:0;height:0"></video><h1>Foreground caption</h1><span data-testid="like-count">37</span>
    <button id="toggle" aria-label="댓글">댓글</button><aside><h2>댓글</h2><span role="progressbar">불러오는 중</span></aside>
    </article></div>`;
  const result = await captureFixture(body, async () => {
    const detail = document.querySelector('#detail');
    let toggles = 0;
    document.querySelector('#toggle').onclick = () => toggles++;
    detail.hidden = true;
    const behind = ReelDOM.current();
    detail.hidden = false;
    const blocksBackground = !ReelDOM.stillMatches(behind);
    const done = new Promise((resolve, reject) => {
      chrome.runtime.sendMessage = async msg => {
        if (msg.type === 'capture.error') reject(Error(msg.error));
        if (msg.type === 'capture.record') resolve(msg.snapshot);
        return { ok: true, continue: false };
      };
    });
    setTimeout(() => {
      detail.querySelector('aside').innerHTML = '<h2>댓글</h2><ul><li><a href="/reel/Original/c/41/">2h</a><span data-testid="comment-text">Original comment</span></li></ul>';
    }, 260);
    await command({ type: 'capture.start', runId: 'modal', intervalSeconds: 0.8,
      sources: { caption: true, comments: true, frame: true, extraFrames: true, audio: true } });
    const snapshot = await done;
    history.replaceState(null, '', '/reel/Another/');
    const mismatched = ReelDOM.current()?.id || null;
    return { snapshot, toggles, blocksBackground, mismatched };
  });
  assert.equal(result.snapshot.caption, 'Foreground caption');
  assert.equal(result.snapshot.likes, 37);
  assert.deepEqual(result.snapshot.comments, ['Original comment']);
  assert.deepEqual(result.snapshot.frames, []);
  assert.equal(result.snapshot.audio, null);
  assert.equal(result.toggles, 0);
  assert.equal(result.blocksBackground, true);
  assert.equal(result.mismatched, null);
});

test('an unnamed Instagram comments portal remains attached to its reel while comment links load', { skip: !browser }, async () => {
  const body = `<main><article><video width="240" height="160"></video><a href="/reel/Original/">Permalink</a>
    <h1>The original reel</h1><button aria-expanded="false" id="opener"><svg aria-label="댓글"></svg></button></article></main>`;
  const result = await captureFixture(body, async () => {
    let opens = 0;
    let closes = 0;
    const opener = document.querySelector('#opener');
    function showComments() {
      opens++;
      opener.setAttribute('aria-expanded', 'true');
      const portal = document.createElement('div');
      portal.setAttribute('role', 'dialog');
      portal.innerHTML = '<div>댓글</div><button><svg aria-label="닫기"></svg></button><div role="progressbar"></div>';
      document.body.append(portal);
      portal.querySelector('button').onclick = () => {
        closes++;
        opener.setAttribute('aria-expanded', 'false');
        portal.remove();
      };
      setTimeout(() => {
        const list = document.createElement('ul');
        list.innerHTML = '<li><a href="/reel/Original/c/213/">2h</a><span data-testid="comment-text">Portal comment</span></li>';
        portal.querySelector('[role=progressbar]').replaceWith(list);
      }, 350);
    }
    opener.onclick = () => {
      if (opener.getAttribute('aria-expanded') === 'true') document.querySelector('[role=dialog] button').click();
      else showComments();
    };
    const records = [];
    for (const runId of ['open-for-capture', 'already-open']) {
      if (runId === 'already-open') showComments();
      const got = new Promise((resolve, reject) => {
        chrome.runtime.sendMessage = async msg => {
          if (msg.type === 'capture.error') reject(Error(msg.error));
          if (msg.type === 'capture.record') resolve(msg.snapshot);
          return { ok: true, continue: false };
        };
      });
      await command({ type: 'capture.start', runId, intervalSeconds: 0.8, sources: { caption: true, comments: true } });
      const { caption, comments } = await got;
      records.push({ caption, comments, opens, closes, open: opener.getAttribute('aria-expanded') });
    }
    return { records };
  });
  assert.deepEqual(result.records, [
    { caption: 'The original reel', comments: ['Portal comment'], opens: 1, closes: 1, open: 'false' },
    { caption: 'The original reel', comments: ['Portal comment'], opens: 2, closes: 1, open: 'true' }
  ]);
});

test('capture and registration-time likes wait for a loading dialog without borrowing the prior player', { skip: !browser }, async () => {
  const body = `<main><article><video width="240" height="160"></video><h1>Stale background</h1>
    <span data-testid="like-count">700</span><button aria-label="Comment"></button></article></main>`;
  const result = await captureFixture(body, async () => {
    const before = ReelDOM.current();
    const pending = document.createElement('div');
    pending.setAttribute('role', 'dialog');
    pending.setAttribute('aria-modal', 'true');
    pending.setAttribute('aria-busy', 'true');
    pending.innerHTML = '<span role="progressbar">Loading</span>';
    document.body.append(pending);
    const pendingId = ReelDOM.current()?.id || null;
    const likes = command({ type: 'delivery.likes', reelId: 'Original' });
    const recorded = new Promise((resolve, reject) => {
      chrome.runtime.sendMessage = async message => {
        if (message.type === 'capture.error') reject(Error(message.error));
        if (message.type === 'capture.record') resolve(message.snapshot);
        return { ok: true, continue: false };
      };
    });
    await command({ type: 'capture.start', runId: 'waiting', intervalSeconds: 0.2, sources: { caption: true } });
    setTimeout(() => {
      pending.removeAttribute('aria-busy');
      pending.innerHTML = '<article><video width="240" height="160"></video><h1>Modal caption</h1><span data-testid="like-count">4</span><button aria-label="Comment"></button></article>';
    }, 550);
    const [registered, snapshot] = await Promise.all([likes, recorded]);
    return { pendingId, registered, snapshot, oldPlayerStillMatches: ReelDOM.stillMatches(before) };
  });
  assert.equal(result.pendingId, null);
  assert.deepEqual(result.registered, { ok: true, likes: 4 });
  assert.equal(result.snapshot.caption, 'Modal caption');
  assert.equal(result.snapshot.id, 'Original');
  assert.equal(result.snapshot.likes, 4);
  assert.equal(result.oldPlayerStillMatches, false);
});

test('discovery uses reel navigation and filters UI controls out of inferred captions', { skip: !browser }, async () => {
  const body = `<main><article><video width="240" height="160"></video><a id="link" href="/reel/Original/">Permalink</a>
    <div dir="auto">팔로우</div><div dir="auto">1.2만</div>
    <div><div><a href="/coastal.photographer/reels/?entry_point=reels_tab">coastal.photographer</a></div><div role="button"><div dir="auto">팔로우</div></div></div>
    <div role="presentation" id="caption"><div role="button" tabindex="0" aria-disabled="false"><div><div>
      <div dir="auto">Along the coast<br>with <a href="/guest/">@guest</a> <a href="/explore/tags/sea/">#sea</a></div></div></div></div></div>
    <div role="presentation"><div role="button" tabindex="0"><div dir="auto">번역 보기</div></div></div>
    <button aria-label="Comment"></button>
    <button id="carousel" aria-label="Next">Next</button></article></main>
    <div id="rail" role="button"><svg aria-label="다음 릴스로 이동"></svg></div>`;
  const result = await captureFixture(body, async () => {
    const link = document.querySelector('#link');
    const caption = document.querySelector('#caption');
    const captionBefore = ReelDOM.caption(ReelDOM.current());
    caption.remove();
    const noCaption = ReelDOM.caption(ReelDOM.current());
    let nextClicks = 0;
    let carouselClicks = 0;
    document.querySelector('#carousel').onclick = () => carouselClicks++;
    document.querySelector('#rail').onclick = () => {
      nextClicks++;
      link.href = '/reel/Next/';
      history.replaceState(null, '', '/reel/Next/');
      document.querySelector('#rail').remove();
    };
    const seen = [];
    const done = new Promise(resolve => {
      chrome.runtime.sendMessage = async msg => {
        if (msg.type === 'capture.record') seen.push(msg.snapshot.id);
        if (msg.type === 'capture.error') resolve(msg.error);
        return { ok: true, continue: true };
      };
    });
    await command({ type: 'capture.start', runId: 'advance', intervalSeconds: 0.25, sources: { caption: true } });
    const error = await done;
    return { captionBefore, noCaption, nextClicks, carouselClicks, seen, error };
  });
  assert.equal(result.captionBefore, 'Along the coast with @guest #sea');
  assert.equal(result.noCaption, '');
  assert.equal(result.nextClicks, 1);
  assert.equal(result.carouselClicks, 0);
  assert.deepEqual(result.seen, ['Original', 'Next']);
  assert.match(result.error, /다음 탐색 버튼/);
});

async function playFixture() {
  const canvas = document.createElement('canvas');
  canvas.width = 200;
  canvas.height = 120;
  const ctx = canvas.getContext('2d');
  const video = document.querySelector('video');
  const audio = new AudioContext();
  const tone = audio.createOscillator();
  const output = audio.createMediaStreamDestination();
  tone.connect(output);
  tone.start();
  await audio.resume();
  const combined = canvas.captureStream(15);
  combined.addTrack(output.stream.getAudioTracks()[0]);
  let step = 0;
  const draw = setInterval(() => {
    ctx.fillStyle = 'hsl(' + (++step * 15 % 360) + ',50%,50%)';
    ctx.fillRect(0, 0, 200, 120);
  }, 60);
  video.srcObject = combined;
  video.muted = true;
  await video.play();
  await new Promise(resolve => video.requestVideoFrameCallback(resolve));
  const result = new Promise((resolve, reject) => {
    chrome.runtime.sendMessage = async message => {
      if (message.type === 'capture.record') {
        const { id, frames, audio, notes } = message.snapshot;
        const bytes = audio && Uint8Array.from(atob(audio.data), c => c.charCodeAt(0));
        const wav = bytes && new DataView(bytes.buffer);
        resolve({ id, frames: frames.length, duration: wav && (bytes.length - 44) / 32000,
          rate: wav?.getUint32(24, true), notes, page: location.pathname, tracks: combined.getTracks().map(track => track.readyState) });
        return { ok: true, continue: false };
      }
      if (message.type === 'capture.error') reject(Error(message.error));
    };
  });
  for (const handle of listeners) {
    handle({ type: 'capture.start', runId: 'playing', intervalSeconds: 5,
      sources: { frame: true, extraFrames: true, audio: true } }, { id: chrome.runtime.id }, () => {});
  }
  setTimeout(() => history.replaceState(null, '', '/reel/Next/'), 2150);
  try {
    return await result;
  } finally {
    clearInterval(draw);
    tone.stop();
    combined.getTracks().forEach(track => track.stop());
    await audio.close();
  }
}

test('playing media produces bounded PCM and distinct frames tied to the original reel across navigation', { skip: !browser, timeout: 35000 }, async () => {
  const source = await Promise.all(['instagram-dom.js', 'capture.js'].map(file =>
    readFile(new URL('../extension/' + file, import.meta.url), 'utf8')));
  const body = `<!doctype html><meta charset="utf-8"><main><article><video width="240" height="160"></video>
    <a href="/reel/Original/">Permalink</a><button aria-label="Comment">Comment</button></article></main>
    <script>const listeners=[]; window.chrome={runtime:{id:'fixture',onMessage:{addListener: cb => listeners.push(cb)}}};</script>
    ${source.map(js => '<script>' + js + '</script>').join('')}
    <script>(${playFixture.toString()})().catch(e => ({error:e.message})).then(data => fetch('/result',{method:'POST',body:JSON.stringify(data)}))</script>
    <img src="/hold-load" alt="">`;
  let result;
  let release;
  const server = createServer((req, res) => {
    if (req.url === '/hold-load') {
      release = () => res.end();
      if (result) release();
      return;
    }
    if (req.url === '/result' && req.method === 'POST') {
      let json = '';
      req.on('data', part => { json += part; });
      req.on('end', () => { result = JSON.parse(json); res.end('ok'); release?.(); });
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const profile = await mkdtemp(join(tmpdir(), 'reels-playback-'));
  const timer = setTimeout(() => release?.(), 15000);
  try {
    await promisify(execFile)(browser, [
      '--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--autoplay-policy=no-user-gesture-required',
      '--user-data-dir=' + profile, '--dump-dom', 'http://127.0.0.1:' + server.address().port + '/reel/Original/'
    ], { windowsHide: true, maxBuffer: 2 * 1024 * 1024, timeout: 25000 });
    assert.ok(result, 'Playback fixture timed out');
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.id, 'Original');
    assert.equal(result.page, '/reel/Next/', JSON.stringify(result));
    assert.equal(result.rate, 16000, JSON.stringify(result));
    assert.ok(result.duration > 0.1 && result.duration < 2.5, JSON.stringify(result));
    assert.ok(result.frames >= 2, JSON.stringify(result));
    assert.deepEqual(result.tracks, ['live', 'live']);
  } finally {
    clearTimeout(timer);
    server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
});
