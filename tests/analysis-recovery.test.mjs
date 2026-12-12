import test from 'node:test';
import assert from 'node:assert/strict';
import { upsertGroup } from '../extension/engine.js';
import { recordVisit, retryAnalysis } from '../extension/visits.js';

test('historical retries retain evidence until summary commit and cannot enqueue a superseded match', async () => {
  const data = {};
  globalThis.chrome = {
    storage: { local: {
      setAccessLevel: async () => {},
      get: async keys => Object.fromEntries([keys].flat().map(k => [k, structuredClone(data[k])])),
      set: async values => Object.assign(data, structuredClone(values)),
      remove: async key => { delete data[key]; }
    } },
    alarms: { create: async () => {} },
    runtime: { getPlatformInfo: async () => ({}) }
  };
  const { change, read, visibleState } = await import('../extension/storage.js');
  const { wake } = await import('../extension/pipeline.js');
  let summaries = 0, classifications = 0;
  globalThis.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const input = JSON.parse(body.input[0].content[0].text);
    let result;
    if (body.text.format.name === 'reel_summary') {
      if (input.caption === 'first' && ++summaries === 1) return new Response('', { status: 401 });
      result = { summary: input.caption, evidence: 'caption' };
    } else {
      if (input.summary === 'first' && ++classifications === 1) return new Response('', { status: 429 });
      result = { match: input.summary === 'first', banned: false, score: 80, reason: input.summary };
    }
    return Response.json({ status: 'completed', output: [{ type: 'message',
      content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
  };
  const waitFor = async predicate => {
    for (let count = 0; count < 500; count++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('analysis did not reach the expected state');
  };
  await change((app, write) => {
    upsertGroup(app, { id: 'G', name: 'G', interest: 'film', members: ['Test'] });
    write.providerKey = 'fixture-only';
    for (const [idx, caption] of ['first', 'latest'].entries()) {
      const media = { id: 'R', url: 'https://www.instagram.com/reel/R/', watchedAt: idx + 1,
        notes: [], likes: 0, caption, frames: [], comments: [] };
      write[recordVisit(app, media, caption, 1)] = media;
    }
  });
  wake();
  const reel = () => data.app.reels[0];
  await waitFor(() => reel().visits[1].status === 'done');
  assert.equal(reel().visits[0].status, 'error');
  assert.deepEqual(reel().visits[0].targets, ['G']);
  assert.equal(data['evidence:R:first'].caption, 'first');
  await change(app => retryAnalysis(app, 'R', 'first'));
  await assert.rejects(change(app => retryAnalysis(app, 'R', 'first')));
  wake();
  await waitFor(() => reel().visits[0].status === 'retryWait');
  assert.ok(reel().visits[0].retryAt > Date.now());
  assert.ok(!data['evidence:R:first']);
  const visible = await read(visibleState);
  assert.ok(!visible.reels[0].analysisError);
  assert.equal(visible.reels[0].visits[0].facts, undefined);
  assert.ok(visible.reels[0].visits[0].error);
  await change(app => {
    assert.equal(app.throttleUntil, Object.values(app.failures)[0].retryAt);
    app.throttleUntil = 0;
    Object.values(app.failures)[0].retryAt = 0;
  });
  wake();
  await waitFor(() => reel().visits[0].status === 'done');
  assert.deepEqual(reel().visits.map(v => v.summary), ['first', 'latest']);
  assert.ok(!reel().visits[0].facts && !reel().visits[0].targets);
  assert.deepEqual(reel().decisions.map(d => [d.visitId, d.match]), [['latest', false], ['first', true]]);
  assert.equal(reel().summary, 'latest');
  assert.deepEqual(data.app.queue, []);
  assert.deepEqual(data.app.failures, {});
  assert.equal(summaries, 2);
  assert.equal(classifications, 2);
});
