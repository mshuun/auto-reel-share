import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as drain, setTimeout as wait } from 'node:timers/promises';
import * as engine from '../extension/engine.js';
import { recordVisit } from '../extension/visits.js';

test('pipeline recovery after local storage failures', async t => {
  const data = {};
  let rejected = 0;
  let rejectWrite;
  async function rejectResultTwice(predicate) {
    // Let the async input hash, budget reservation and usage settlement finish first.
    rejectWrite = predicate;
    rejected = 2;
    wake();
    for (let i = 0; rejected && i < 500; i++) await wait(5);
    assert.equal(rejected, 0);
    rejectWrite = null;
  }
  globalThis.chrome = {
    storage: { local: {
      setAccessLevel: async () => {},
      get: async keys => Object.fromEntries([keys].flat().map(k => [k, structuredClone(data[k])])),
      set: async values => {
        if (rejected > 0 && (!rejectWrite || rejectWrite(values.app))) {
          rejected--;
          throw new Error('storage busy');
        }
        Object.assign(data, structuredClone(values));
      },
      remove: async key => { delete data[key]; }
    } },
    alarms: { create: async () => {} },
    runtime: { getPlatformInfo: async () => ({}) }
  };
  const completion = answer => Response.json({
    status: 'completed', output: [{ type: 'message', content: [
      { type: 'output_text', text: JSON.stringify(answer) }
    ] }]
  });
  t.mock.method(console, 'error', () => {});
  const { change } = await import('../extension/storage.js');
  const { wake } = await import('../extension/pipeline.js');
  await change((_app, write) => { write.providerKey = 'fixture'; });

  await t.test('a completed summary retries the write without another AI request', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => completion({ summary: '영화', evidence: '영화 캡션' }));
    const media = { id: 'R', url: 'https://www.instagram.com/reel/R/', watchedAt: 1,
      caption: '영화', comments: [], frames: [], notes: [] };
    await change((app, write) => {
      write[recordVisit(app, media, 'first', 1)] = media;
    });
    await rejectResultTwice(app => app.reels[0].summary === '영화');
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(data.app.usage.today.summary, 1);
    assert.equal(data.app.reels[0].summary, '');
    assert.deepEqual(data['evidence:R:first'], media);
    rejected = 0;
    wake();
    await drain();
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(data.app.reels[0].summary, '영화');
    assert.equal(data['evidence:R:first'], undefined);
    assert.deepEqual(data.app.failures, {});
  });

  const match = { match: true, banned: false, score: 80, reason: '영화' };
  await t.test('a cancelled review cannot be restored by a deferred write', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => completion(match));
    await change(app => {
      engine.upsertGroup(app, { id: 'A', name: 'A', interest: 'film', members: ['One'] });
      engine.recordReel(app, { id: 'review', url: 'https://www.instagram.com/reel/review/' });
      engine.setSummary(app, 'review', '영화');
      engine.applyDecision(app, { reelId: 'review', groupId: 'A', revision: 1, ...match });
      engine.upsertGroup(app, { id: 'A', bannedTopics: ['광고'] });
    });
    await rejectResultTwice(app => app.reels.at(-1).decisions.length === 2);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(data.app.usage.today.classification, 1);
    assert.equal(data.app.queue[0].status, 'review');
    rejected = 0;
    await change(app => engine.cancelItem(app, app.queue[0].id));
    wake();
    await drain();
    assert.deepEqual(data.app.queue, []);
    assert.equal(data.app.reels.at(-1).decisions.length, 1);
    assert.equal(data.app.reels.at(-1).events.at(-1).type, 'deleted');
    assert.deepEqual(data.app.failures, {});
  });

  await t.test('a failed claim waits for another wake before trying to deliver', async () => {
    await change(app => {
      engine.upsertGroup(app, { id: 'B', name: 'B', interest: 'film', members: ['One'] });
      engine.recordReel(app, { id: 'next', url: 'https://www.instagram.com/reel/next/' });
      engine.setSummary(app, 'next', '영화');
      for (const group of app.groups) {
        engine.applyDecision(app, { reelId: 'next', groupId: group.id, revision: group.revision,
          ...match, match: group.id === 'B' });
      }
    });
    rejected = 2;
    wake();
    await drain();
    assert.equal(rejected, 1);
    assert.equal(data.app.queue[0].status, 'ready');
    assert.equal(data.app.active, null);
  });
});
