import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush, setTimeout as wait } from 'node:timers/promises';
import * as engine from '../extension/engine.js';
import { advanceVisits, analysisKey, recordVisit } from '../extension/visits.js';
import { restoreAISettings } from '../extension/ai-config.js';

const data = {};
const saved = [];
const fixture = { id: 'fixture', url: 'chrome-extension://fixture/popup.html' };
const unused = { addListener() {} };
const media = { id: 'R', url: 'https://www.instagram.com/reel/R/', watchedAt: 1 };
let receive;
globalThis.chrome = {
  runtime: {
    id: fixture.id, getURL: path => 'chrome-extension://fixture/' + path,
    onStartup: unused, onMessage: { addListener(fn) { receive = fn; } }
  },
  storage: { local: {
    setAccessLevel: async () => {},
    get: async keys => Object.fromEntries([keys].flat().map(k => [k, structuredClone(data[k])])),
    set: async values => Object.assign(data, structuredClone(values))
  } },
  alarms: { get: async () => null, create: async () => {}, onAlarm: unused },
  tabs: {
    onUpdated: unused, onRemoved: unused,
    query: async () => [{ id: 1, url: media.url }],
    sendMessage: async (_id, message) => { saved.push(message); return { ok: true }; }
  }
};
globalThis.fetch = async () => Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 });
const ask = (type, payload = {}) => new Promise(resolve => receive({ type: 'ui:' + type, ...payload }, fixture, resolve));
const { change, read } = await import('../extension/storage.js');
await import('../extension/worker.js');
const initial = await read(app => app);
test.beforeEach(async () => {
  await flush();
  await change((app, write) => {
    for (const field of Object.keys(app)) delete app[field];
    Object.assign(app, structuredClone(initial));
    write.providerKey = 'fixture-key';
    engine.upsertGroup(app, { id: 'g', name: 'G', interest: '달리기', members: ['One'] });
  });
  saved.length = 0;
});

test('a stale test-mode popup cannot start a live run or stop its replacement', async () => {
  assert.equal((await ask('start', { expectedTestMode: true, scanLimit: 3 })).ok, false);
  assert.equal(data.app.settings.scanLimit, 10);
  assert.deepEqual(saved, []);
  assert.equal((await ask('start', { expectedTestMode: false, scanLimit: 3 })).ok, true);
  assert.equal(data.app.run.limit, 3);
  assert.equal(data.app.settings.scanLimit, 3);
  const runId = data.app.run.id;
  assert.equal((await ask('stop', { runId: 'old' })).ok, false);
  assert.equal(data.app.run.status, 'running');
  assert.equal((await ask('stop', { runId })).ok, true);
  assert.deepEqual(saved.map(m => m.type), ['capture.start', 'capture.stop']);
});

test('an older settings form preserves new limits and rejects conflicting saves', async () => {
  const original = structuredClone(data.app.settings);
  assert.ok((await ask('settings', { settings: {
    dailyBudget: 1, scanLimit: 2, quietStart: '22:00', quietEnd: '08:00'
  } })).ok);
  assert.ok((await ask('settings', { original, settings: {
    dailyBudget: 0, monthlyBudget: 4, scanSeconds: 3, scanLimit: 10, quietStart: '', quietEnd: ''
  } })).ok);
  assert.equal(data.app.settings.dailyBudget, 1);
  assert.equal(data.app.settings.monthlyBudget, 4);
  assert.equal(data.app.settings.scanLimit, 2);
  assert.equal(data.app.settings.scanSeconds, 3);
  assert.equal(data.app.settings.quietStart, '22:00');
  assert.equal((await ask('settings', { original, settings: { dailyBudget: 8 } })).ok, false);
  assert.equal(data.app.settings.dailyBudget, 1);
  const current = structuredClone(data.app.settings);
  assert.ok((await ask('settings', { settings: { quietEnd: '09:00' } })).ok);
  assert.equal((await ask('settings', { original: current,
    settings: { quietStart: '18:00', quietEnd: '08:00' } })).ok, false);
  assert.equal(data.app.settings.quietStart, '22:00');
  assert.equal(data.app.settings.quietEnd, '09:00');
});

test('an older AI form cannot overwrite a newer key or model', async () => {
  const expectedVersion = (await ask('get', { mode: 'settings' })).state.provider.version;
  assert.equal(expectedVersion, 0);
  assert.ok((await ask('provider', { expectedVersion, model: 'gpt-6-luna', apiKey: 'fixture-new' })).ok);
  assert.equal((await ask('provider', { expectedVersion, model: 'gpt-6.2-sol', apiKey: 'fixture-stale' })).ok, false);
  assert.equal(data.providerKey, 'fixture-new');
  assert.equal(data.app.model, 'gpt-6-luna');
});

test('changing speed or model cannot bypass a project quota lock or rate limit', async () => {
  const until = Date.now() + 60_000;
  await change(app => { app.providerBlocked = 'quota'; app.throttleUntil = until; });
  assert.ok((await ask('provider', { model: 'gpt-6-luna', serviceTier: 'fast' })).ok);
  assert.equal(data.app.providerBlocked, 'quota');
  assert.equal((await ask('start')).ok, false);
  assert.ok((await ask('resumeAI')).ok);
  assert.equal(data.app.providerBlocked, undefined);
  assert.ok((await ask('provider', { model: 'gpt-6.1-terra' })).ok);
  assert.equal(data.app.throttleUntil, until);
  assert.ok((await ask('provider', { model: 'gpt-6.1-terra', apiKey: 'fixture-new' })).ok);
  assert.equal(data.app.throttleUntil, undefined);
});

for (const replaceKey of [false, true]) {
  test('late quota response after ' + (replaceKey ? 'key replacement' : 'a speed change'), async t => {
    const { wake } = await import('../extension/pipeline.js');
    let changed = false;
    const requests = t.mock.method(globalThis, 'fetch', async () => {
      if (!changed) {
        changed = true;
        await ask('provider', { model: 'gpt-6-luna', serviceTier: 'fast',
          ...(replaceKey && { apiKey: 'fixture-replacement' }) });
      }
      return Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 });
    });
    await change((app, write) => {
      const snapshot = { ...media, caption: '달리기', frames: [], comments: [] };
      write[recordVisit(app, snapshot, 'first', 1)] = snapshot;
    });
    wake();
    for (let i = 0; i < 200 && !data.app.providerBlocked; i++) await wait(5);
    await flush();
    assert.ok(data.app.providerBlocked);
    assert.equal(data.app.serviceTier, 'fast');
    assert.equal(requests.mock.callCount(), replaceKey ? 2 : 1);
  });
}

test('a successor cannot displace a visit waiting for the project quota to resume', async () => {
  await change(app => {
    recordVisit(app, media, 'first', 1);
    advanceVisits(app);
    recordVisit(app, media, 'next', 1);
    const failure = { reelId: media.id, visitId: 'first', code: 'quota', retryAt: null, message: 'quota' };
    app.providerBlocked = failure.message;
    app.failures[analysisKey(failure)] = failure;
    engine.failSummary(app, media.id, failure.message);
    app.throttleUntil = Date.now() + 60_000;
  });
  assert.equal(data.app.reels[0].visitId, 'first');
  assert.equal((await ask('retryAnalysis', { reelId: media.id, visitId: 'first' })).ok, false);
  assert.equal(Object.keys(data.app.failures).length, 1);
  assert.ok((await ask('resumeAI')).ok);
  assert.deepEqual(data.app.failures, {});
  assert.deepEqual(data.app.reels[0].visits.map(v => v.status), ['pending', 'waiting']);
});

test('automatic model speed is validated and restored independently of an older manual model', async () => {
  await change(app => { app.model = 'legacy'; });
  assert.ok((await ask('provider', { model: 'legacy', serviceTier: 'fast', autoModel: true })).ok);
  const restored = structuredClone(data.app);
  restoreAISettings(restored);
  assert.equal(restored.serviceTier, 'fast');
  assert.equal((await ask('provider', { model: 'gpt-6.2-sol', serviceTier: 'ultrafast', autoModel: true })).ok, false);
});

test('negative feedback cancels its original reservation during a rewatch', async () => {
  await change(app => {
    app.settings.deliveryPaused = true;
    app.throttleUntil = Date.now() + 60_000;
    recordVisit(app, media, 'first', 1);
    advanceVisits(app);
    engine.setSummary(app, media.id, '달리기');
    engine.applyDecision(app, { reelId: media.id, groupId: 'g', revision: 1,
      match: true, banned: false, score: 95, reason: '운동' });
    app.reels[0].decisions[0].visitId = 'first';
    advanceVisits(app);
    recordVisit(app, { ...media, watchedAt: 2 }, 'second', 1);
  });
  assert.equal(data.app.reels[0].visitId, 'second');
  assert.equal(data.app.queue[0].visitId, 'first');
  assert.ok((await ask('feedback', { groupId: 'g', expectedVersion: 1,
    reelId: media.id, visitId: 'first', match: false })).ok);
  assert.deepEqual(data.app.queue, []);
  assert.deepEqual(data.app.reels[0].targets, []);
  assert.equal(data.app.groups[0].feedback[0].match, false);
});
