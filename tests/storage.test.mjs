import test from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../extension/engine.js';
import { advanceVisits, analysisKey, recordVisit, retryAnalysis } from '../extension/visits.js';

const media = { id: 'R', url: 'https://www.instagram.com/reel/R/', watchedAt: 1, notes: [] };

async function restart(app) {
  const data = { app: structuredClone(app) };
  globalThis.chrome = { storage: { local: {
    setAccessLevel: async () => {},
    get: async () => structuredClone(data),
    set: async values => Object.assign(data, structuredClone(values))
  } } };
  const storage = await import('../extension/storage.js?' + crypto.randomUUID());
  return storage.read(state => state);
}

function reviewFixture() {
  const app = { ...engine.createState(), failures: {}, model: 'gpt-6-luna', serviceTier: 'default', providerVersion: 1 };
  for (const id of ['A', 'B']) engine.upsertGroup(app, { id, name: id, interest: 'film', members: ['One'] });
  recordVisit(app, media, 'now', 1);
  advanceVisits(app);
  engine.setSummary(app, 'R', 'movie');
  for (const groupId of ['A', 'B']) {
    engine.applyDecision(app, { reelId: 'R', groupId, revision: 1, match: true, banned: false, score: 80, reason: 'film' });
  }
  engine.upsertGroup(app, { id: 'B', interest: 'music' });
  const failed = { reelId: 'R', visitId: 'now', groupId: 'B', revision: 2, message: 'failed', retryAt: null };
  app.failures[analysisKey(failed)] = failed;
  advanceVisits(app);
  assert.equal(app.reels[0].visits[0].status, 'error');
  const claim = engine.claimNext(app);
  engine.authorizeSend(app, claim.id, { resolved: [{ name: 'One' }] });
  return app;
}

test('an overlapping send withdraws obsolete review failures but preserves other visits', () => {
  const app = reviewFixture();
  const previous = { ...Object.values(app.failures)[0], visitId: 'older' };
  app.failures[analysisKey(previous)] = previous;
  engine.finishSend(app, app.active.id, 'sent');
  advanceVisits(app);
  assert.deepEqual(Object.values(app.failures), [previous]);
  assert.equal(app.reels[0].visits[0].status, 'done');
  assert.throws(() => retryAnalysis(app, 'R', 'now'), /오류가 없습니다/);
});

test('a restart reconciles an authorized send and the withdrawn review together', async () => {
  const app = await restart(reviewFixture());
  assert.deepEqual(app.deliveries.map(d => d.status), ['unknown', 'skipped']);
  assert.deepEqual(app.failures, {});
  assert.equal(app.reels[0].visits[0].status, 'done');
  assert.equal(app.reels[0].visits[0].error, '');
});

test('a restart repairs previously saved failures and retries without classification targets', async () => {
  const app = reviewFixture();
  engine.finishSend(app, app.active.id, 'sent');
  const repaired = await restart(app);
  assert.deepEqual(repaired.failures, {});
  assert.equal(repaired.reels[0].visits[0].status, 'done');
  app.failures = {};
  app.reels[0].status = app.reels[0].visits[0].status = 'classifying';
  const retried = await restart(app);
  assert.equal(retried.reels[0].status, 'done');
  assert.equal(retried.reels[0].visits[0].status, 'done');
});

test('legacy records without a failure map can migrate and retain the original visit', async () => {
  const app = engine.createState();
  engine.recordReel(app, media);
  const restored = await restart(app);
  assert.deepEqual(restored.failures, {});
  assert.equal(restored.reels[0].visitId, 'original');
  assert.equal(restored.reels[0].visits[0].status, 'pending');
});

test('startup failures deny the operation and only a later request retries setup in sequence', async () => {
  const data = {};
  let checks = 0, reads = 0, writes = 0, operations = 0;
  globalThis.chrome = { storage: { local: {
    async setAccessLevel({ accessLevel }) {
      assert.equal(accessLevel, 'TRUSTED_CONTEXTS');
      if (++checks === 1) throw new Error('access denied');
    },
    async get() { reads++; return structuredClone(data); },
    async set(values) {
      if (++writes === 1) throw new Error('storage busy');
      Object.assign(data, structuredClone(values));
    }
  } } };
  const { change, read } = await import('../extension/storage.js?' + crypto.randomUUID());
  const increment = () => change(app => { operations++; return ++app.sequence; });
  await assert.rejects(increment(), /access denied/);
  assert.deepEqual([reads, writes, operations], [0, 0, 0]);
  await assert.rejects(increment(), /storage busy/);
  assert.deepEqual([checks, reads, writes, operations], [2, 1, 1, 0]);
  assert.deepEqual(await Promise.all([increment(), increment(), read(app => app.sequence)]), [1, 2, 2]);
  assert.deepEqual([checks, writes, operations], [3, 4, 2]);
});

test('tab events read the last committed run without fetching the application again', async () => {
  const data = {};
  let reads = 0, fail = false;
  globalThis.chrome = { storage: { local: {
    setAccessLevel: async () => {},
    async get() { reads++; return structuredClone(data); },
    async set(values) {
      if (fail) throw Error('storage busy');
      Object.assign(data, structuredClone(values));
    }
  } } };
  const { change, readRun, StorageError } = await import('../extension/storage.js?' + crypto.randomUUID());
  assert.equal(await readRun(), null);
  const run = { id: 'one', status: 'running', tabId: 3, sources: { frame: true } };
  const start = change(app => { app.run = { ...run, seen: ['private'] }; });
  const first = await readRun();
  await start;
  assert.deepEqual(first, run);
  const before = reads;
  first.sources.frame = false;
  assert.deepEqual(await readRun(), run);
  assert.equal(reads, before);
  fail = true;
  await assert.rejects(change(app => { app.run.status = 'stopped'; }), StorageError);
  assert.deepEqual(await readRun(), run);
  const restarted = await import('../extension/storage.js?' + crypto.randomUUID());
  assert.deepEqual(await restarted.readRun(), run);
});
