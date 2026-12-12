import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyGroups, digest, summarize, transcribe } from '../extension/provider.js';
import { needsReview, selectAI } from '../extension/ai-config.js';
import { reserve, settle, usageView } from '../extension/usage.js';

const ai = { model: 'gpt-6-luna', serviceTier: 'default' };
const reel = { summary: '공원에서 달리기', facts: { evidence: '자막으로 광고가 표시됨', local: 'private' } };
const match = { match: true, banned: false, score: 91, reason: '달리기' };
const groups = Array.from({ length: 5 }, (_, index) => ({
  id: 'private-id-' + index, name: 'private name', members: ['private recipient'],
  interest: '운동' + index, strictness: 'broad', bannedTopics: index ? ['광고'] : [],
  feedback: [{ summary: '야외 운동', match: true, reel: 'private' }]
}));

function completion(answer) {
  return Response.json({ status: 'completed', output: [{ type: 'message',
    content: [{ type: 'output_text', text: JSON.stringify(answer) }] }] });
}

test('batch uses anonymous indexes, keeps only group examples and handles partial, reordered answers once', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const payload = JSON.parse(request.body);
    assert.equal(payload.text.format.name, 'reel_groups');
    assert.ok(!request.body.includes('private'));
    const input = JSON.parse(payload.input[0].content[0].text);
    assert.equal(input.summary, reel.summary);
    assert.deepEqual(input.groups.map(group => group.index), [0, 1, 2, 3, 4]);
    assert.deepEqual(input.groups[1].feedback, [{ summary: '야외 운동', match: true }]);
    return completion({ results: [
      { index: 1, ...match, banned: true }, { index: 0, ...match },
      { index: 2, ...match }, { index: 2, ...match }, { index: 3, ...match, score: 101 },
      { index: 12, ...match }, { index: '4', ...match }
    ] });
  });
  const results = await classifyGroups('fixture', ai, reel, groups);
  assert.deepEqual(results, [match, { ...match, match: false, banned: true }, null, null, null]);
  assert.deepEqual(await classifyGroups('fixture', ai, reel, []), []);
  assert.equal(fetch.mock.callCount(), 1);
});

test('automatic selection changes only ambiguous, non-banned decisions and allows explicit uncertainty', async t => {
  const app = { model: 'gpt-6.2-sol', serviceTier: 'ultrafast', settings: { autoModel: false } };
  assert.equal(selectAI(app).model, app.model);
  app.settings.autoModel = true;
  assert.equal(selectAI(app).model, ai.model);
  assert.equal(selectAI(app, true).model, 'gpt-6.1-terra');
  assert.equal(selectAI(app).serviceTier, 'default');
  assert.equal(needsReview({ ...match, banned: true, uncertain: true }), false);
  assert.equal(needsReview(match), false);
  assert.equal(needsReview({ ...match, score: 60 }), true);
  assert.equal(needsReview({ ...match, score: 40, match: false }), true);
  assert.equal(needsReview({ ...match, score: 10, match: false }), false);
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const format = JSON.parse(request.body).text.format;
    assert.equal(format.name, 'reel_group');
    assert.ok(format.schema.required.includes('uncertain'));
    return completion({ ...match, uncertain: true });
  });
  const [decision] = await classifyGroups('fixture', selectAI(app), reel, groups.slice(0, 1));
  assert.equal(needsReview(decision), true);
});

test('automatic selection rejects a match missing the requested uncertainty flag', async t => {
  t.mock.method(globalThis, 'fetch', async () => completion(match));
  const results = await classifyGroups('fixture', { ...ai, autoModel: true }, reel, [groups[0]]);
  assert.deepEqual(results, [null]);
});

test('a saved empty transcript is reused, HTTP errors and discarded summaries settle once', async t => {
  const app = { ...ai, run: { id: 'run' }, settings: {}, groups: [] };
  const options = { ...ai, reserve: request => reserve(app, request), settle: (token, result) => settle(app, token, result) };
  const audio = { data: btoa('audio') };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: '' }));
  const transcript = await transcribe('fixture', audio, options);
  const snapshot = { audio, transcript, caption: '공원', comments: [], frames: [] };
  fetch.mock.mockImplementation(async () => Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 }));
  await assert.rejects(summarize('fixture', options, snapshot), e => e.code === 'quota' && !e.retryable);
  fetch.mock.mockImplementation(async () => new Response('', { status: 429 }));
  await assert.rejects(summarize('fixture', { ...options, retry: true }, snapshot), e => e.code === 'rate' && e.retryable);
  fetch.mock.mockImplementation(async () => Response.json({ status: 'incomplete',
    usage: { input_tokens: 500, output_tokens: 50 } }));
  await assert.rejects(summarize('fixture', options, snapshot), /완료/);
  const { run, reserved } = usageView(app);
  assert.equal(run.transcription, 1);
  assert.equal(run.summary, 3);
  assert.equal(run.retries, 1);
  assert.equal(run.inputTokens, 500);
  assert.equal(run.outputTokens, 50);
  assert.equal(reserved, 0);
  assert.equal(fetch.mock.callCount(), 4);
  assert.ok(!JSON.stringify(app.usage).includes('fixture'));
});

test('digest is stable after storage round-trip and changes with the observation', async () => {
  const hash = await digest(reel);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(await digest(structuredClone(reel)), hash);
  assert.notEqual(await digest({ ...reel, summary: '상품 홍보' }), hash);
});

test('network errors never expose request headers in persisted analysis failures', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, { headers }) => {
    throw new TypeError('잘못된 요청 ' + headers.Authorization);
  });
  await assert.rejects(classifyGroups('fixture-key', ai, reel, groups),
    e => e.retryable && !e.message.includes('fixture-key'));
});
