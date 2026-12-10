import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, classify } from '../extension/provider.js';
import { restoreAISettings, serviceTiersFor } from '../extension/ai-config.js';

const standard = { model: 'gpt-6-luna', serviceTier: 'default' };

function completion(answer) {
  return Response.json({ status: 'completed', output: [{ type: 'message', content: [
    { type: 'output_text', text: JSON.stringify(answer) }
  ] }] });
}

test('analysis uses selected images and transcribed playback, and bans override a broad match', async t => {
  const group = { members: ['private recipient'], interest: '달리기', bannedTopics: ['도박'], strictness: 'broad' };
  const frames = ['data:image/jpeg;base64,YQ==', 'data:image/jpeg;base64,Yg=='];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(url);
    assert.equal(init.headers.Authorization, 'Bearer fixture');
    if (url.endsWith('/transcriptions')) {
      assert.equal(init.body.get('model'), 'gpt-transcribe');
      assert.equal(init.body.has('service_tier'), false);
      const audio = init.body.get('file');
      assert.equal(audio.type, 'audio/wav');
      assert.equal(await audio.text(), 'fixture audio');
      return Response.json({ text: '베팅 광고' });
    }
    const body = JSON.parse(init.body);
    assert.equal(body.model, standard.model);
    assert.equal(body.service_tier, standard.serviceTier);
    assert.deepEqual(body.reasoning, { effort: 'none' });
    assert.equal(body.store, false);
    assert.ok(!init.body.includes(group.members[0]));
    const [text, ...images] = body.input[0].content;
    if (body.text.format.name === 'reel_summary') {
      assert.deepEqual(images.map(i => i.image_url), frames);
      assert.deepEqual(JSON.parse(text.text), { caption: '운동', comments: ['달리기'], transcript: '베팅 광고' });
      return completion({ summary: '달리기와 베팅 광고가 나온다.', evidence: '음성에서 베팅 광고가 들린다.' });
    }
    assert.deepEqual(JSON.parse(text.text).bannedTopics, ['도박']);
    assert.deepEqual(JSON.parse(text.text).observations, {
      evidence: '음성에서 베팅 광고가 들린다.', caption: '운동', comments: ['달리기'], transcript: '베팅 광고'
    });
    return completion({ match: true, banned: true, score: 99, reason: '음성에 베팅 광고가 포함되어 있다.' });
  });
  const { summary, ...facts } = await summarize('fixture', standard, {
    caption: '운동', comments: ['달리기'], frames, audio: { data: btoa('fixture audio'), mimeType: 'audio/wav' }
  });
  // Extra local fields on a stored observation must stay out of the API request.
  const verdict = await classify('fixture', standard, { summary, facts: { ...facts, localOnly: 'fixture note' } }, group);
  assert.equal(verdict.match, false);
  assert.equal(verdict.banned, true);
  assert.equal(calls.length, 3);
});

test('incomplete evidence and API errors never produce an approved classification', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 401 }));
  const { summary, ...facts } = await summarize('fixture', standard, { caption: '', comments: [], frames: [] });
  assert.equal((await classify('fixture', standard, { summary, facts }, {})).match, false);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(summarize('bad', standard, { caption: 'x', comments: [], frames: [] }), e => e.retryable === false);
  fetch.mock.mockImplementation(async () => completion({ match: true }));
  await assert.rejects(classify('fixture', standard, { summary: 'x', facts: {} }, {}), /분류 결과/);
});

test('an upgrade adopts the new default only for an untouched model and preserves configured models', () => {
  const initial = { model: 'gpt-5-mini', providerVersion: 0 };
  assert.equal(restoreAISettings(initial), true);
  assert.deepEqual(initial, { ...standard, providerVersion: 0 });
  assert.equal(restoreAISettings(initial), false);
  for (const model of ['gpt-5-mini', 'ft:example']) {
    const configured = { model, providerVersion: 1 };
    restoreAISettings(configured);
    assert.deepEqual(configured, { model, providerVersion: 1, serviceTier: 'default' });
    assert.deepEqual(serviceTiersFor(model), ['default']);
  }
  const unsupported = { model: 'gpt-6.1-terra', serviceTier: 'ultrafast' };
  restoreAISettings(unsupported);
  assert.equal(unsupported.serviceTier, 'default');
});

test('a saved legacy model omits preset reasoning and a rejected speed reports the setting to change', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'gpt-5-mini');
    assert.equal(body.service_tier, 'default');
    assert.equal(body.reasoning, undefined);
    return completion({ summary: '구름', evidence: '캡션에 구름이 나온다.' });
  });
  const snapshot = { caption: '구름', comments: [], frames: [] };
  await summarize('fixture', { model: 'gpt-5-mini', serviceTier: 'default' }, snapshot);
  fetch.mock.mockImplementation(async () => Response.json({ error: { param: 'service_tier' } }, { status: 400 }));
  await assert.rejects(summarize('fixture', { model: 'gpt-6.2-sol', serviceTier: 'ultrafast' }, snapshot),
    error => error.retryable === false && error.message.includes('표준 속도'));
});
