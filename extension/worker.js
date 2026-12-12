import * as engine from './engine.js';
import { defaultModel, modelFor, serviceTiersFor } from './ai-config.js';
import { change, readRun, readView } from './storage.js';
import { usageView } from './usage.js';
import { clearFailures, recordVisit, retryAnalysis } from './visits.js';
import { isInstagram, permalinkMatches, reelUrl, startCapture } from './browser.js';
import { authorize, wake } from './pipeline.js';

function number(value, min, max, integral = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integral && !Number.isInteger(value))) {
    throw new Error('숫자 설정의 범위를 확인해 주세요.');
  }
  return value;
}

// Settings may be open in several tabs while the popup edits the scan limit.
// Preserve untouched values and reject conflicting edits to the same option.
function settingsChanges(saved, input, original) {
  if (!original) return input;
  const changes = {};
  for (const name of Object.keys(input)) {
    const equal = (a, b) => {
      if (name === 'quietStart' || name === 'quietEnd') {
        return a.quietStart === b.quietStart && a.quietEnd === b.quietEnd;
      }
      if (name === 'sources') return Object.keys(saved.sources).every(key => a.sources[key] === b.sources[key]);
      return a[name] === b[name];
    };
    if (equal(input, original) || equal(input, saved)) continue;
    if (!equal(saved, original)) throw new Error('다른 창에서 같은 설정을 수정했습니다. 새로고침한 뒤 다시 확인하세요.');
    changes[name] = input[name];
  }
  return changes;
}

function updateSettings(app, input) {
  const s = app.settings;
  const wasTesting = Boolean(s.testMode);
  const oldBudgets = [s.dailyBudget, s.monthlyBudget];
  if ('scanSeconds' in input) s.scanSeconds = number(input.scanSeconds, 1, Number.MAX_SAFE_INTEGER / 1000, true);
  if ('scanLimit' in input) s.scanLimit = number(input.scanLimit, 1, Number.MAX_SAFE_INTEGER, true);
  if ('globalMinMinutes' in input) s.globalMinMinutes = number(input.globalMinMinutes, 0, 1e11);
  if ('dailyLimit' in input) s.dailyLimit = number(input.dailyLimit, 0, 100000, true);
  if ('retentionDays' in input) s.retentionDays = number(input.retentionDays, 0, 36500, true);
  for (const name of ['dailyBudget', 'monthlyBudget']) {
    if (name in input) s[name] = number(input[name], 0, 1e8);
  }
  for (const name of ['deliveryPaused', 'testMode']) {
    if (!(name in input)) continue;
    if (typeof input[name] !== 'boolean') throw new Error('발송 설정을 확인해 주세요.');
    s[name] = input[name];
  }
  for (const name of ['quietStart', 'quietEnd']) {
    if (!(name in input)) continue;
    if (typeof input[name] !== 'string' || (input[name] && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input[name]))) {
      throw new Error('발송 금지 시간을 확인해 주세요.');
    }
    s[name] = input[name];
  }
  if (Boolean(s.quietStart) !== Boolean(s.quietEnd) || (s.quietStart && s.quietStart === s.quietEnd)) {
    throw new Error('발송 금지 시작과 종료를 다르게 입력하거나 둘 다 비워 주세요.');
  }
  if (input.sources) {
    for (const name of Object.keys(s.sources)) {
      if (typeof input.sources[name] === 'boolean') s.sources[name] = input.sources[name];
    }
    if (!Object.values(s.sources).some(Boolean)) throw new Error('분석 자료를 하나 이상 선택해 주세요.');
  }
  if (s.dailyBudget !== oldBudgets[0] || s.monthlyBudget !== oldBudgets[1]) {
    resumeFailures(app, 'budget');
  }
  engine.refreshDeliverySettings(app);
  if (wasTesting !== Boolean(s.testMode) && app.run?.status === 'running') {
    return Object.assign(app.run, { status: 'stopped', endedAt: Date.now(), error: '' });
  }
}

function stopCapture(run) {
  return chrome.tabs.sendMessage(run.tabId, { type: 'capture.stop', runId: run.id }, { frameId: 0 }).catch(() => {});
}

async function stop(status, error, id) {
  const run = await change(app => {
    const r = app.run;
    if (!r || r.status !== 'running' || (id && r.id !== id)) return null;
    Object.assign(r, { status, endedAt: Date.now(), error });
    return r;
  });
  if (run) await stopCapture(run);
  return Boolean(run);
}

// A delayed script installation can finish after a stop or another start in the same tab.
const starts = new Map();
function startRun(run) {
  const { id, tabId } = run;
  const current = async () => {
    const run = await readRun();
    return run?.id === id && run.status === 'running';
  };
  const previous = starts.get(tabId) ?? Promise.resolve();
  const started = previous.then(async () => {
    if (!await current()) return;
    await startCapture(tabId, run);
    if (!await current()) await stopCapture(run);
  });
  const settled = started.catch(() => {}).finally(() => {
    if (starts.get(tabId) === settled) starts.delete(tabId);
  });
  starts.set(tabId, settled);
  return started;
}

async function begin({ expectedTestMode, scanLimit: requestedLimit }) {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !isInstagram(tab.url)) throw new Error('로그인한 Instagram 릴스 탭에서 시작해 주세요.');
  const run = await change((app, _write, data) => {
    if (app.run?.status === 'running') throw new Error('이미 탐색 중입니다.');
    if (expectedTestMode !== undefined && expectedTestMode !== Boolean(app.settings.testMode)) {
      throw new Error('테스트 모드 설정이 바뀌었습니다. 발송 여부를 확인하고 다시 시작하세요.');
    }
    if (!app.groups.length) throw new Error('먼저 관심사 그룹과 수신자를 등록해 주세요.');
    if (!data.providerKey) throw new Error('먼저 설정에서 OpenAI API 키를 입력해 주세요.');
    if (app.providerBlocked) throw new Error(app.providerBlocked);
    if (usageView(app).blocked) throw new Error('AI 예산 한도를 확인해 주세요.');
    if (requestedLimit !== undefined) app.settings.scanLimit = number(requestedLimit, 1, Number.MAX_SAFE_INTEGER, true);
    const { scanSeconds, scanLimit, sources } = app.settings;
    return app.run = { id: crypto.randomUUID(), status: 'running', tabId: tab.id, startedAt: Date.now(),
      limit: scanLimit, seconds: scanSeconds, sources, testOnly: Boolean(app.settings.testMode), count: 0, seen: [] };
  }, ['providerKey']);
  try { await startRun(run); }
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
  const sourceId = message.snapshot?.id;
  const ack = await change((app, write) => {
    const run = app.run;
    if (!run || run.id !== message.runId || run.tabId !== sender.tab.id) return { ok: false, error: '탐색 세션이 변경되었습니다.' };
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
      const observation = run.testOnly ? { ...snapshot, sourceId, id: 'test:' + sourceId } : snapshot;
      write[recordVisit(app, observation, visitId, sender.tab.id, run.id)] = snapshot;
      run.seen.push(visitId);
    }
    run.count = run.seen.length;
    if (run.count >= run.limit) Object.assign(run, { status: 'completed', endedAt: Date.now() });
    return { ok: true, continue: run.status === 'running' };
  }, [], { reelId: sourceId ? [sourceId, 'test:' + sourceId] : undefined });
  wake();
  return ack;
}

function resetFailures(app, keyChanged) {
  // A model/tier edit does not replenish the current API project's quota.
  if (keyChanged) {
    delete app.providerBlocked;
    delete app.throttleUntil;
  }
  clearFailures(app, failure => !app.providerBlocked || failure.code !== 'quota');
  const blocked = new Set(Object.values(app.failures).filter(f => !f.groupId && !f.historical).map(f => f.reelId));
  for (const reel of app.reels) {
    if (reel.status === 'error' && !blocked.has(reel.id)) {
      Object.assign(reel, { status: reel.summary ? 'classifying' : 'pending', error: '' });
    }
  }
}

function resumeFailures(app, code) {
  for (const failure of Object.values(app.failures)) {
    if (failure.code !== code) continue;
    const reel = app.reels.find(r => r.id === failure.reelId);
    if (reel && reel.visitId === failure.visitId && !failure.groupId) {
      Object.assign(reel, { status: 'pending', error: '' });
    }
  }
  clearFailures(app, failure => failure.code === code);
}

function checkGroupVersion(app, id, expectedVersion) {
  const group = app.groups.find(g => g.id === id);
  if ((group ? group.editVersion ?? 0 : null) !== expectedVersion) {
    throw new Error('그룹 정보가 바뀌었거나 삭제되었습니다. 다시 열어 확인해 주세요.');
  }
}

function feedback(app, message) {
  const { groupId, expectedVersion, reelId, visitId, match } = message;
  checkGroupVersion(app, groupId, expectedVersion);
  const group = app.groups.find(g => g.id === groupId);
  const reel = app.reels.find(r => r.id === reelId);
  const visit = reel?.visits?.find(v => v.id === visitId);
  if (!group || !visit?.summary || !reel.decisions.some(d => d.groupId === groupId && d.visitId === visitId)) {
    throw new Error('피드백을 남길 분류 기록을 찾을 수 없습니다.');
  }
  const examples = (group.feedback ?? []).filter(e => e.reelId !== reelId || e.visitId !== visitId);
  if (match !== null) {
    if (typeof match !== 'boolean') throw new Error('분류 피드백을 확인해 주세요.');
    examples.push({ reelId, visitId, summary: visit.summary.slice(0, 300), match });
    if (!match && !reel.testOnly) {
      // A rewatch can already be under analysis while the original reservation is on hold.
      const item = app.queue.find(q => q.groupId === groupId && q.reelId === reelId &&
        (q.visitId ?? 'original') === visitId);
      if (item && !engine.cancelItem(app, item.id)) throw new Error('이미 전송을 시작했습니다. 처리 후 다시 시도하세요.');
    }
  }
  const updated = engine.upsertGroup(app, { id: groupId }, Date.now(), examples.slice(-5));
  clearFailures(app, failure => failure.groupId === groupId && failure.revision !== updated.revision);
}

function viewDetails(app, mode) {
  const extra = { usage: usageView(app), providerBlocked: app.providerBlocked ?? '',
    budgetWaits: Object.values(app.failures).filter(f => f.code === 'budget').length };
  if (mode === 'group' || mode === 'queue') {
    extra.schedules = Object.fromEntries(app.groups.map(group =>
      [group.id, engine.groupSendAt(app, group, app.settings.globalMinMinutes)]));
    extra.plans = Object.fromEntries(app.queue.map(item => {
      const reel = app.reels.find(r => r.id === item.reelId);
      const decision = reel?.decisions.findLast(d => d.groupId === item.groupId && d.revision === item.revision &&
        (d.visitId ?? 'original') === (item.visitId ?? reel.visitId ?? 'original'));
      return [item.id, { ...engine.recipientPlan(app, item), reason: decision?.reason ?? '' }];
    }));
  }
  return extra;
}

async function ui(message) {
  if (message.type === 'ui:get') return { ok: true, state: await readView(message, app => viewDetails(app, message.mode)) };
  let stopped;
  if (message.type === 'ui:start') await begin(message);
  else if (message.type === 'ui:stop') {
    const didStop = await stop('stopped', '', message.runId);
    if (!didStop && message.runId) throw new Error('탐색 세션이 변경되었습니다. 현재 실행을 다시 확인하세요.');
  } else await change((app, write, data) => {
    switch (message.type) {
      case 'ui:settings':
        stopped = updateSettings(app, settingsChanges(app.settings, message.settings, message.original));
        break;
      case 'ui:approve':
        if (!engine.approveItem(app, message.itemId, message.approvalVersion)) throw new Error('예약이 변경되었습니다. 다시 확인해 주세요.');
        break;
      case 'ui:feedback': feedback(app, message); break;
      case 'ui:resumeAI':
        delete app.providerBlocked;
        resumeFailures(app, 'quota');
        break;
      case 'ui:provider': {
        if (message.expectedVersion !== undefined && message.expectedVersion !== app.providerVersion) {
          throw new Error('다른 창에서 AI 연결을 수정했습니다. 새로고침한 뒤 다시 확인하세요.');
        }
        const model = String(message.model ?? '').trim();
        if (!modelFor(model) && model !== app.model) throw new Error('목록에서 AI 모델을 선택해 주세요.');
        const serviceTier = message.serviceTier ?? (model === app.model ? app.serviceTier : 'default');
        const autoModel = message.autoModel ?? Boolean(app.settings.autoModel);
        if (typeof autoModel !== 'boolean') throw new Error('모델 자동 선택 설정을 확인해 주세요.');
        if (!serviceTiersFor(autoModel ? defaultModel : model).includes(serviceTier)) {
          throw new Error('선택한 모델의 API 처리 속도를 확인해 주세요.');
        }
        const key = typeof message.apiKey === 'string' ? message.apiKey.trim() : data.providerKey;
        if (key === data.providerKey && model === app.model && serviceTier === app.serviceTier &&
            autoModel === Boolean(app.settings.autoModel)) break;
        Object.assign(app, { model, serviceTier });
        app.settings.autoModel = autoModel;
        app.providerVersion++;
        if (key !== data.providerKey) {
          write.providerKey = key;
          app.providerKeyVersion = app.providerVersion;
        }
        resetFailures(app, key !== data.providerKey);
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
      case 'ui:retryAnalysis':
        if (app.providerBlocked) throw new Error(app.providerBlocked);
        retryAnalysis(app, message.reelId, message.visitId);
        break;
      default: throw new Error('지원하지 않는 작업입니다.');
    }
  }, message.type === 'ui:provider' ? ['providerKey'] : [], { reelId: message.reelId });
  if (stopped) await stopCapture(stopped);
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
  const run = await readRun();
  if (run?.status !== 'running' || run.tabId !== tabId) return;
  if (action === 'closed' || (info?.url && !isInstagram(info.url))) {
    await stop('error', '탐색 탭이 닫혔거나 Instagram을 벗어났습니다.', run.id);
  } else if (info?.status === 'complete') {
    try { await startRun(run); }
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
