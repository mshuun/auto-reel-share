import test from 'node:test';
import assert from 'node:assert/strict';
import { GROUP_BATCH_SIZE } from '../extension/ai-config.js';
import { upsertGroup } from '../extension/engine.js';
import { recordVisit, retryAnalysis } from '../extension/visits.js';
import { usageView } from '../extension/usage.js';

const data = {};
globalThis.chrome = {
  storage: { local: {
    setAccessLevel: async () => {},
    get: async keys => Object.fromEntries([keys].flat().map(k => [k, structuredClone(data[k])])),
    set: async values => Object.assign(data, structuredClone(values)),
    remove: async key => { delete data[key]; }
  } }
};
const { change, clearEvidence, read } = await import('../extension/storage.js');
const { analyzeBatch, planAnalysis } = await import('../extension/analysis.js');
const initial = await read(app => app);
const reel = () => data.app.reels[0];
const accept = { match: true, score: 90, banned: false, uncertain: false, reason: '주제 일치' };
const completion = answer => Response.json({ status: 'completed', usage: { input_tokens: 200, output_tokens: 50 },
  output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }] });

async function fixture(t, interests, answer) {
  for (const key of Object.keys(data)) delete data[key];
  data.app = structuredClone(initial);
  await change((app, write) => {
    app.run = { id: 'fixture-run' };
    write.providerKey = 'fixture-key';
    for (const [index, interest] of interests.entries()) {
      upsertGroup(app, { id: 'g' + index, name: 'test', members: ['fixture-only'], interest,
        bannedTopics: index % 2 ? ['광고', '도박'] : ['도박', '광고'] });
    }
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (url.endsWith('/transcriptions')) {
      calls.push({ name: 'audio' });
      return await answer?.(calls.at(-1)) ?? Response.json({ text: '달리기 대회' });
    }
    const body = JSON.parse(request.body);
    const input = JSON.parse(body.input[0].content[0].text);
    const call = { name: body.text.format.name, model: body.model, input };
    calls.push(call);
    const custom = await answer?.(call);
    if (custom) return custom;
    if (call.name === 'reel_summary') return completion({ summary: input.caption, evidence: '캡션과 장면' });
    if (call.name === 'reel_group') return completion({ ...accept, reason: input.interest });
    return completion({ results: input.groups.map(group => ({ ...accept, index: group.index, reason: group.interest })) });
  });
  return calls;
}

async function watch(id, override = {}) {
  return change((app, write) => {
    const media = { id: 'test:R', sourceId: 'R', url: 'https://www.instagram.com/reel/R/',
      watchedAt: Date.now(), caption: '공원 달리기', comments: [], frames: [], ...override };
    const key = recordVisit(app, media, id, 1, app.run.id);
    write[key] = media;
    return key;
  });
}

// Drive the production planner deterministically, without scheduling real alarms or opening tabs.
async function drain(now = Date.now()) {
  for (let i = 0; i < 10; i++) {
    const { batches } = planAnalysis(data.app, new Set(), now);
    if (!batches.length) return;
    for (const batch of batches) {
      await analyzeBatch(batch.jobs, async (apply, mediaKey) => {
        const written = await change(apply);
        if (mediaKey && written) await clearEvidence(mediaKey);
      });
    }
  }
  assert.fail('analysis did not settle');
}

test('equivalent groups share one result even across the batch boundary', async t => {
  const interests = Array.from({ length: GROUP_BATCH_SIZE + 1 }, (_, i) => '관심사' + i);
  interests.push(interests[0]);
  const calls = await fixture(t, interests);
  await watch('first');
  await drain();
  assert.deepEqual(calls.map(call => call.name), ['reel_summary', 'reel_groups', 'reel_group']);
  assert.equal(calls[1].input.groups.length, GROUP_BATCH_SIZE);
  assert.equal(calls[2].input.interest, interests[GROUP_BATCH_SIZE]);
  assert.equal(reel().decisions.length, interests.length);
  for (const [index, interest] of interests.entries()) {
    assert.equal(reel().decisions.find(d => d.groupId === 'g' + index).reason, interest);
  }
  assert.equal(usageView(data.app).run.classification, 2);
  assert.deepEqual(data.app.queue, []);
});

test('replays reuse identical evidence, invalidate changed media and isolate group rule changes', async t => {
  const calls = await fixture(t, ['달리기', '육상']);
  await watch('one');
  await drain();
  await watch('two', { likes: 99 });
  await drain();
  assert.equal(calls.length, 2);
  assert.deepEqual(reel().decisions.map(d => d.visitId), ['one', 'one', 'two', 'two']);
  await change(app => upsertGroup(app, { id: 'g1', bannedTopics: ['광고', '도박', '후원'] }));
  await watch('three');
  await drain();
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1).input.interest, '육상');
  await watch('four', { caption: '강변 달리기' });
  await drain();
  assert.deepEqual(calls.slice(3).map(call => call.name), ['reel_summary', 'reel_groups']);
  assert.equal(reel().summary, '강변 달리기');
  assert.equal(reel().decisions.length, 8);
});

test('partial group responses only retry the missing classification', async t => {
  const calls = await fixture(t, ['달리기', '육상', '공원'], ({ name }) => {
    if (name === 'reel_groups') return completion({ results: [{ index: 2, ...accept }, { index: 0, ...accept }] });
  });
  await watch('first');
  await drain();
  assert.deepEqual(reel().targets, ['g1']);
  const [failure] = Object.values(data.app.failures);
  assert.ok(failure.retryAt > Date.now());
  await drain(failure.retryAt);
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1).input.interest, '육상');
  assert.equal(reel().decisions.length, 3);
  assert.equal(usageView(data.app).run.retries, 1);
  assert.deepEqual(data.app.failures, {});
});

test('automatic review only escalates uncertain groups and never overrides bans', async t => {
  const calls = await fixture(t, ['금지', '모호', '경계', '명확'], ({ name, model }) => {
    if (name !== 'reel_groups') return;
    const results = model === 'gpt-6-luna' ? [
      { index: 0, ...accept, banned: true, uncertain: true },
      { index: 1, ...accept, uncertain: true },
      { index: 2, ...accept, score: 50 },
      { index: 3, ...accept }
    ] : [{ index: 1, ...accept, uncertain: true }, { index: 0, ...accept }];
    return completion({ results });
  });
  await change(app => { app.settings.autoModel = true; });
  await watch('first');
  await drain();
  assert.deepEqual(calls.map(call => call.model), ['gpt-6-luna', 'gpt-6-luna', 'gpt-6.1-terra']);
  assert.deepEqual(calls[2].input.groups.map(group => group.interest), ['모호', '경계']);
  assert.deepEqual(reel().decisions.map(d => [d.match, d.banned]),
    [[false, true], [true, false], [false, false], [true, false]]);
  assert.deepEqual(data.app.queue, []);
});

test('a failed automatic review retries only Terra without repeating the initial classification', async t => {
  let fail = true;
  const calls = await fixture(t, ['달리기'], ({ name, model }) => {
    if (name !== 'reel_group') return;
    if (model === 'gpt-6-luna') return completion({ ...accept, score: 50 });
    if (fail) {
      fail = false;
      return new Response('', { status: 503 });
    }
    return completion({ ...accept, banned: true });
  });
  await change(app => { app.settings.autoModel = true; });
  await watch('first');
  await drain();
  assert.equal(reel().decisions.length, 0);
  const [failure] = Object.values(data.app.failures);
  await drain(failure.retryAt);
  assert.deepEqual(calls.map(call => call.model),
    ['gpt-6-luna', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.1-terra']);
  assert.equal(reel().decisions[0].match, false);
  assert.deepEqual(data.app.failures, {});
  assert.deepEqual(data.app.queue, []);
});

test('a summary failure retains its transcript and retry does not transcribe again', async t => {
  let fail = true;
  const calls = await fixture(t, ['달리기'], ({ name }) => {
    if (name === 'reel_summary' && fail) {
      fail = false;
      return new Response('', { status: 503 });
    }
  });
  const key = await watch('first', { audio: { data: btoa('fixture') } });
  await drain();
  assert.equal(data[key].transcript, '달리기 대회');
  assert.equal(data[key].audio, null);
  const [failure] = Object.values(data.app.failures);
  await drain(failure.retryAt);
  assert.deepEqual(calls.map(call => call.name), ['audio', 'reel_summary', 'reel_summary', 'reel_group']);
  assert.equal(calls[2].input.transcript, '달리기 대회');
  assert.equal(usageView(data.app).run.transcription, 1);
  assert.equal(data[key], undefined);
  assert.equal(reel().status, 'done');
});

test('replays reuse an identical audio transcript even if the caption changes', async t => {
  const calls = await fixture(t, ['달리기']);
  const audio = { data: btoa('fixture') };
  await watch('one', { audio });
  await drain();
  await watch('two', { audio, caption: '오늘의 달리기' });
  await drain();
  assert.deepEqual(calls.map(c => c.name), ['audio', 'reel_summary', 'reel_group', 'reel_summary', 'reel_group']);
  assert.equal(calls[3].input.transcript, '달리기 대회');
  assert.equal(calls[3].input.caption, '오늘의 달리기');
  assert.ok(!JSON.stringify(calls[4].input).includes('audioHash'));
  await watch('three', { audio: { data: btoa('different') }, caption: '오늘의 달리기' });
  await drain();
  assert.deepEqual(calls.slice(5).map(c => c.name), ['audio', 'reel_summary', 'reel_group']);
});

test('a rule edit while the batch is pending discards only the stale answer', async t => {
  const calls = await fixture(t, ['달리기', '육상'], async ({ name }) => {
    if (name === 'reel_groups') await change(app => upsertGroup(app, { id: 'g0', bannedTopics: ['후원'] }));
    if (name === 'reel_group') return completion({ ...accept, banned: true });
  });
  await watch('first');
  await drain();
  assert.deepEqual(calls.map(call => call.name), ['reel_summary', 'reel_groups', 'reel_group']);
  assert.deepEqual(calls[2].input.bannedTopics, ['후원']);
  assert.deepEqual(reel().decisions.map(d => [d.groupId, d.revision, d.match]),
    [['g1', 1, true], ['g0', 2, false]]);
  assert.deepEqual(data.app.failures, {});
});

test('a budget hold preserves evidence and consumes no request or retry attempt', async t => {
  const calls = await fixture(t, ['달리기']);
  await change(app => { app.settings.dailyBudget = .00001; });
  const key = await watch('first');
  await drain();
  const [failure] = Object.values(data.app.failures);
  assert.equal(failure.code, 'budget');
  assert.equal(failure.attempt, 0);
  assert.ok(failure.retryAt > Date.now());
  assert.equal(calls.length, 0);
  assert.equal(data[key].caption, '공원 달리기');
  assert.equal(usageView(data.app).reserved, 0);
  await change(app => { app.settings.dailyBudget = 1; });
  await drain(failure.retryAt);
  assert.equal(calls.length, 2);
  assert.equal(usageView(data.app).run.retries, 0);
  assert.deepEqual(data.app.failures, {});
});

test('exhausted API quota suspends other work until explicitly resumed', async t => {
  const calls = await fixture(t, ['달리기'], () =>
    Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 }));
  await watch('first');
  await drain();
  assert.ok(data.app.providerBlocked);
  await watch('second');
  await drain(Date.now() + 86400000);
  assert.equal(calls.length, 1);
  assert.equal(usageView(data.app).today.cost, 0);
  assert.deepEqual(data.app.queue, []);
});

test('successful transcription retries do not consume the summary retry allowance', async t => {
  let audioAttempts = 0, summaryAttempts = 0;
  await fixture(t, ['달리기'], ({ name }) => {
    if (name === 'audio' && ++audioAttempts <= 3) return new Response('', { status: 503 });
    if (name === 'reel_summary' && ++summaryAttempts === 1) return new Response('', { status: 503 });
  });
  await watch('first', { audio: { data: btoa('fixture') } });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await drain();
    assert.equal(Object.values(data.app.failures)[0].attempt, attempt);
    await change(app => { Object.values(app.failures)[0].retryAt = 0; });
  }
  await drain();
  const [failure] = Object.values(data.app.failures);
  assert.equal(failure.attempt, 1);
  assert.equal(usageView(data.app).run.retries, 3);
  assert.ok(failure.retryAt > Date.now());
  await drain(failure.retryAt);
  assert.equal(audioAttempts, 4);
  assert.equal(summaryAttempts, 2);
  assert.equal(reel().status, 'done');
});

test('a new global throttle stops a follow-up review until it expires', async t => {
  const calls = await fixture(t, ['달리기'], async ({ model, name }) => {
    if (name === 'reel_group' && model === 'gpt-6-luna') {
      await change(app => { app.throttleUntil = Date.now() + 60_000; });
      return completion({ ...accept, uncertain: true });
    }
  });
  await change(app => { app.settings.autoModel = true; });
  await watch('first');
  await drain();
  assert.equal(calls.length, 2);
  assert.deepEqual(reel().decisions, []);
  await change(app => { delete app.throttleUntil; });
  await drain();
  assert.deepEqual(calls.map(c => c.model), ['gpt-6-luna', 'gpt-6-luna', 'gpt-6.1-terra']);
  assert.equal(usageView(data.app).run.retries, 0);
  assert.equal(reel().status, 'done');
});

test('deleted feedback is not sent again to the review model alongside still-valid groups', async t => {
  const calls = await fixture(t, ['달리기', '육상'], async ({ model, name }) => {
    if (name === 'reel_groups' && model === 'gpt-6-luna') {
      await change(app => upsertGroup(app, { id: 'g0' }, Date.now(), []));
      return completion({ results: [0, 1].map(index => ({ ...accept, index, uncertain: true })) });
    }
  });
  await change(app => {
    app.settings.autoModel = true;
    upsertGroup(app, { id: 'g0' }, Date.now(), [{ summary: 'removed-feedback', match: false }]);
  });
  await watch('first');
  await drain();
  assert.ok(JSON.stringify(calls[1]).includes('removed-feedback'));
  const reviews = calls.filter(c => c.model === 'gpt-6.1-terra');
  assert.equal(reviews.length, 1);
  assert.ok(!JSON.stringify(reviews).includes('removed-feedback'));
  assert.equal(reviews[0].input.interest, '육상');
  assert.equal(reel().decisions.length, 2);
  assert.equal(reel().status, 'done');
});

test('an automatic review has its own retry allowance after the initial classification recovers', async t => {
  let primary = 0, reviews = 0;
  await fixture(t, ['달리기'], ({ name, model }) => {
    if (name === 'reel_summary') return;
    if (model === 'gpt-6-luna') {
      if (++primary <= 3) return new Response('', { status: 503 });
      return completion({ ...accept, uncertain: true });
    }
    if (++reviews === 1) return new Response('', { status: 503 });
  });
  await change(app => { app.settings.autoModel = true; });
  await watch('first');
  for (let i = 0; i < 3; i++) {
    await drain();
    await change(app => { Object.values(app.failures)[0].retryAt = 0; });
  }
  await drain();
  const [failure] = Object.values(data.app.failures);
  assert.equal(failure.attempt, 1);
  assert.equal(usageView(data.app).run.retries, 3);
  assert.ok(failure.retryAt > Date.now());
  await drain(failure.retryAt);
  assert.equal(primary, 4);
  assert.equal(reviews, 2);
  assert.equal(usageView(data.app).run.retries, 4);
  assert.equal(reel().status, 'done');
});

test('a quota rejection also stops previously pending reviews in the same batch', async t => {
  const calls = await fixture(t, ['달리기', '육상'], ({ name, model }) => {
    if (name === 'reel_groups') return completion({ results: [{ index: 1, ...accept, uncertain: true }] });
    if (model === 'gpt-6.1-terra') return new Response('', { status: 503 });
    if (name === 'reel_group') return Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 });
  });
  await change(app => { app.settings.autoModel = true; });
  await watch('first');
  await drain();
  assert.equal(Object.keys(data.app.failures).length, 2);
  await change(app => { for (const failure of Object.values(app.failures)) failure.retryAt = 0; });
  await drain();
  assert.ok(data.app.providerBlocked);
  assert.deepEqual(calls.map(c => c.model), ['gpt-6-luna', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6-luna']);
  assert.equal(reel().decisions.length, 0);
});

for (const code of ['insufficient_quota', 'rate_limit_exceeded']) {
  test('a stale group response still applies the provider limit ' + code, async t => {
    const calls = await fixture(t, ['달리기'], async ({ name, input }) => {
      if (name !== 'reel_group' || input.interest !== '달리기') return;
      await change(app => upsertGroup(app, { id: 'g0', interest: '걷기' }));
      return Response.json({ error: { code } }, { status: 429 });
    });
    await watch('first');
    await drain();
    assert.equal(calls.length, 2);
    assert.deepEqual(data.app.failures, {});
    if (code === 'insufficient_quota') assert.ok(data.app.providerBlocked);
    else assert.ok(data.app.throttleUntil > Date.now());
    assert.deepEqual(reel().targets, ['g0']);
  });
}

test('historical reviews retry only the second pass and terminate after four failures', async t => {
  let failed = 0;
  const calls = await fixture(t, ['달리기'], ({ model, input }) => {
    if (input.summary !== '이전 기록') return;
    if (model === 'gpt-6-luna') return completion({ ...accept, uncertain: true });
    if (++failed <= 4) return new Response('', { status: 503 });
  });
  await watch('latest');
  await drain();
  await change(app => {
    app.settings.autoModel = true;
    app.reels[0].visits.unshift({ id: 'past', summary: '이전 기록', status: 'error', error: '오류', groupIds: ['g0'] });
    retryAnalysis(app, 'test:R', 'past');
  });
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (attempt > 1) await change(app => { Object.values(app.failures)[0].retryAt = 0; });
    await drain();
    assert.equal(Object.values(data.app.failures)[0].attempt, attempt);
  }
  assert.equal(Object.values(data.app.failures)[0].retryAt, null);
  await change(app => retryAnalysis(app, 'test:R', 'past'));
  await drain();
  assert.deepEqual(calls.slice(2).map(c => c.model), ['gpt-6-luna', ...Array(5).fill('gpt-6.1-terra')]);
  assert.equal(reel().visits[0].status, 'done');
  assert.equal(reel().visits[0].matchCache, undefined);
  assert.deepEqual(data.app.queue, []);
});
