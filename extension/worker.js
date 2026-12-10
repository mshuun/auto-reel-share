import * as engine from './engine.js';
import { modelFor, serviceTiersFor } from './ai-config.js';
import { change, read, visibleState } from './storage.js';
import { clearFailures, recordVisit, retryAnalysis } from './visits.js';
import { isInstagram, permalinkMatches, reelUrl, startCapture } from './browser.js';
import { authorize, wake } from './pipeline.js';

function number(value, min, max, integral = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integral && !Number.isInteger(value))) {
    throw new Error('숫자 설정의 범위를 확인해 주세요.');
  }
  return value;
}

function updateSettings(app, input) {
  const s = app.settings;
  if ('scanSeconds' in input) s.scanSeconds = number(input.scanSeconds, 1, Number.MAX_SAFE_INTEGER / 1000, true);
  if ('scanLimit' in input) s.scanLimit = number(input.scanLimit, 1, Number.MAX_SAFE_INTEGER, true);
  if ('globalMinMinutes' in input) s.globalMinMinutes = number(input.globalMinMinutes, 0, 1e11);
  if (input.sources) {
    for (const name of Object.keys(s.sources)) {
      if (typeof input.sources[name] === 'boolean') s.sources[name] = input.sources[name];
    }
    if (!Object.values(s.sources).some(Boolean)) throw new Error('분석 자료를 하나 이상 선택해 주세요.');
  }
}

async function stop(status, error, id) {
  const run = await change(app => {
    const r = app.run;
    if (!r || r.status !== 'running' || (id && r.id !== id)) return null;
    Object.assign(r, { status, endedAt: Date.now(), error });
    return r;
  });
  if (run) await chrome.tabs.sendMessage(run.tabId, { type: 'capture.stop', runId: run.id }, { frameId: 0 }).catch(() => {});
}

async function begin() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !isInstagram(tab.url)) throw new Error('로그인한 Instagram 릴스 탭에서 시작해 주세요.');
  const run = await change((app, _write, data) => {
    if (app.run?.status === 'running') throw new Error('이미 탐색 중입니다.');
    if (!app.groups.length) throw new Error('먼저 관심사 그룹과 수신자를 등록해 주세요.');
    if (!data.providerKey) throw new Error('먼저 설정에서 OpenAI API 키를 입력해 주세요.');
    const { scanSeconds, scanLimit, sources } = app.settings;
    return app.run = { id: crypto.randomUUID(), status: 'running', tabId: tab.id, startedAt: Date.now(),
      limit: scanLimit, seconds: scanSeconds, sources, count: 0, seen: [] };
  }, ['providerKey']);
  try { await startCapture(tab.id, run); }
  catch (error) { await stop('error', error.message, run.id); throw error; }
}

function boundedStrings(items, maxCount, maxLength) {
  if (!Array.isArray(items)) return [];
  return items.filter(item => typeof item === 'string')
    .slice(0, maxCount)
    .map(item => item.slice(0, maxLength));
}

function cleanAudio(audio) {
  if (audio?.mimeType !== 'audio/wav' || typeof audio.data !== 'string' ||
      audio.data.length > 2_000_000 || !/^[A-Za-z0-9+/]+=*$/.test(audio.data)) return null;
  return { mimeType: audio.mimeType, data: audio.data };
}

function cleanSnapshot(raw, sources) {
  const url = reelUrl(raw?.id);
  if (!permalinkMatches(raw.url, raw.id)) throw new Error('수집한 링크와 릴스 ID가 일치하지 않습니다.');
  const maxFrames = (sources.frame ? 1 : 0) + (sources.extraFrames ? 3 : 0);
  const frames = maxFrames ? boundedStrings(raw.frames, maxFrames, 3_000_000)
    .filter(frame => /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(frame)) : [];
  return {
    id: raw.id, url, watchedAt: Number.isFinite(raw.watchedAt) ? raw.watchedAt : Date.now(),
    likes: engine.normalizeLikes(raw.likes),
    caption: sources.caption && typeof raw.caption === 'string' ? raw.caption.slice(0, 12000) : '',
    comments: sources.comments ? boundedStrings(raw.comments, 12, 1200) : [],
    frames,
    audio: sources.audio ? cleanAudio(raw.audio) : null,
    notes: boundedStrings(raw.notes, 10, 300)
  };
}

async function capture(message, sender) {
  const ack = await change((app, write) => {
    const run = app.run;
    if (run?.id !== message.runId || run.tabId !== sender.tab.id) return { ok: false, error: '탐색 세션이 변경되었습니다.' };
    if (run.status !== 'running') return { ok: true, continue: false };
    if (message.type === 'capture.error') {
      Object.assign(run, { status: 'error', endedAt: Date.now(), error: String(message.error).slice(0, 500) });
      return { ok: true };
    }
    const snapshot = cleanSnapshot(message.snapshot, run.sources);
    const captureId = String(message.snapshot.visitId || snapshot.id);
    if (!/^[\w-]{1,100}$/.test(captureId)) throw new Error('시청 기록을 확인할 수 없습니다.');
    const visitId = run.id + '-' + captureId;
    if (!run.seen.includes(visitId)) {
      write[recordVisit(app, snapshot, visitId, sender.tab.id)] = snapshot;
      run.seen.push(visitId);
    }
    run.count = run.seen.length;
    if (run.count >= run.limit) Object.assign(run, { status: 'completed', endedAt: Date.now() });
    return { ok: true, continue: run.status === 'running' };
  });
  wake();
  return ack;
}

function resetFailures(app) {
  app.failures = {};
  for (const reel of app.reels) {
    if (reel.status === 'error') Object.assign(reel, { status: reel.summary ? 'classifying' : 'pending', error: '' });
  }
}

function checkGroupVersion(app, id, expectedVersion) {
  const group = app.groups.find(g => g.id === id);
  if ((group ? group.editVersion ?? 0 : null) !== expectedVersion) {
    throw new Error('그룹 정보가 바뀌었거나 삭제되었습니다. 다시 열어 확인해 주세요.');
  }
}

async function ui(message) {
  if (message.type === 'ui:get') return { ok: true, state: await read(visibleState, ['providerKey']) };
  if (message.type === 'ui:start') await begin();
  else if (message.type === 'ui:stop') await stop('stopped', '');
  else await change((app, write) => {
    switch (message.type) {
      case 'ui:settings': updateSettings(app, message.settings); break;
      case 'ui:provider': {
        const model = String(message.model ?? '').trim();
        if (!modelFor(model) && model !== app.model) throw new Error('목록에서 AI 모델을 선택해 주세요.');
        const serviceTier = message.serviceTier ?? (model === app.model ? app.serviceTier : 'default');
        if (!serviceTiersFor(model).includes(serviceTier)) throw new Error('선택한 모델의 API 처리 속도를 확인해 주세요.');
        Object.assign(app, { model, serviceTier });
        if (typeof message.apiKey === 'string') write.providerKey = message.apiKey.trim();
        app.providerVersion++;
        resetFailures(app);
        break;
      }
      case 'ui:group': {
        const g = message.group;
        if (g.id) checkGroupVersion(app, g.id, message.expectedVersion);
        number(g.minMinutes, 0, 1e11);
        number(g.maxMinutes, 0, 1e11);
        const group = engine.upsertGroup(app, g);
        clearFailures(app, failure => failure.groupId === group.id && failure.revision !== group.revision);
        break;
      }
      case 'ui:deleteGroup':
        checkGroupVersion(app, message.groupId, message.expectedVersion);
        if (!engine.removeGroup(app, message.groupId)) throw new Error('이미 삭제된 그룹입니다.');
        clearFailures(app, failure => failure.groupId === message.groupId);
        break;
      case 'ui:cancel': {
        const item = app.queue.find(q => q.id === message.itemId);
        if (!item || !engine.cancelItem(app, item.id)) throw new Error('이미 발송을 시작했거나 예약이 종료되었습니다.');
        const reel = app.reels.find(r => r.id === item.reelId);
        clearFailures(app, failure => failure.reelId === item.reelId &&
          failure.groupId === item.groupId && failure.visitId === reel.visitId);
        break;
      }
      case 'ui:retry':
        if (!engine.retryHeld(app, message.itemId)) throw new Error('현재 재시도할 보류 건이 없습니다.');
        break;
      case 'ui:retryAnalysis': retryAnalysis(app, message.reelId, message.visitId); break;
      default: throw new Error('지원하지 않는 작업입니다.');
    }
  });
  wake();
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || typeof message?.type !== 'string') return;
  let promise;
  if (sender.url?.startsWith(chrome.runtime.getURL('')) && message.type.startsWith('ui:')) promise = ui(message);
  else if (sender.tab && sender.frameId === 0 && isInstagram(sender.url)) {
    if (['capture.record', 'capture.error'].includes(message.type)) promise = capture(message, sender);
    if (message.type === 'delivery.authorize') promise = authorize(message, sender);
  }
  if (!promise) return;
  promise.then(reply, error => reply({ ok: false, error: error.message || '작업을 완료하지 못했습니다.' }));
  return true;
});

async function observeTab(tabId, action, info) {
  const run = await read(app => app.run);
  if (run?.status !== 'running' || run.tabId !== tabId) return;
  if (action === 'closed' || (info?.url && !isInstagram(info.url))) {
    await stop('error', '탐색 탭이 닫혔거나 Instagram을 벗어났습니다.', run.id);
  } else if (info?.status === 'complete') {
    try { await startCapture(tabId, run); }
    catch (error) { await stop('error', error.message, run.id); }
  }
}
chrome.tabs.onRemoved.addListener(id => { void observeTab(id, 'closed'); });
chrome.tabs.onUpdated.addListener((id, info) => {
  if (info.url || info.status === 'complete') void observeTab(id, 'updated', info);
});
chrome.alarms.onAlarm.addListener(() => wake());
chrome.runtime.onStartup.addListener(() => {
  void stop('stopped', '브라우저가 다시 시작되어 자동 탐색을 멈췄습니다.').then(wake);
});
void chrome.alarms.get('recovery').then(alarm => alarm || chrome.alarms.create('recovery', { periodInMinutes: 0.5 }));
wake();
