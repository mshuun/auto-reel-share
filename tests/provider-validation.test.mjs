import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, summarize } from '../extension/provider.js';
import { defaultModel, restoreAISettings } from '../extension/ai-config.js';

const ai = { model: defaultModel, serviceTier: 'default' };
const snapshot = { caption: '달리기', comments: [], frames: [] };

function completion(answer) {
  return Response.json({ status: 'completed', output: [{ type: 'message',
    content: [{ type: 'output_text', text: JSON.stringify(answer) }] }] });
}

test('blank captions, comments and transcripts cannot lead to an approved match', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.endsWith('/transcriptions'));
    return Response.json({ text: ' \n' });
  });
  const result = await summarize('fixture', ai, {
    caption: '  ', comments: ['\t', ''], frames: [], audio: { data: btoa('fixture audio') }
  });
  assert.equal(result.empty, true);
  const decision = await classify('fixture', ai, { summary: result.summary, facts: result }, {});
  assert.equal(decision.match, false);
  assert.equal(fetch.mock.callCount(), 1);
});

test('a blank evidence field leaves the source available for a summary retry', async t => {
  t.mock.method(globalThis, 'fetch', async () => completion({ summary: '운동', evidence: '  ' }));
  await assert.rejects(summarize('fixture', ai, snapshot), e => e.retryable && e.message.includes('근거'));
});

test('a group rule change can recheck a legacy summary without stored facts', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const input = JSON.parse(JSON.parse(request.body).input[0].content[0].text);
    assert.equal(input.observations.evidence, '달리기 광고');
    assert.deepEqual(input.bannedTopics, ['광고']);
    return completion({ match: true, banned: true, score: 90, reason: '광고가 포함됩니다.' });
  });
  const group = { interest: '운동', bannedTopics: ['광고'] };
  const result = await classify('fixture', ai, { summary: '달리기 광고' }, group);
  assert.equal(result.match, false);
  assert.equal(result.banned, true);
  const empty = await summarize('fixture', ai, { ...snapshot, caption: '' });
  for (const summary of ['', empty.summary]) {
    assert.equal((await classify('fixture', ai, { summary }, group)).match, false);
  }
  assert.equal(fetch.mock.callCount(), 1);
});

test('rejected model permissions and exhausted quota are not treated as tier or transient errors', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { param: 'model' } }, { status: 403 }));
  await assert.rejects(summarize('fixture', { ...ai, serviceTier: 'fast' }, snapshot),
    e => !e.retryable && e.message.includes('403') && !e.message.includes('표준 속도'));
  fetch.mock.mockImplementation(async () =>
    Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 }));
  await assert.rejects(summarize('fixture', ai, snapshot), e => !e.retryable && e.message.includes('한도'));
  fetch.mock.mockImplementation(async () => new Response('', { status: 429 }));
  await assert.rejects(summarize('fixture', ai, snapshot), e => e.retryable && e.message.includes('429'));
});

test('legacy AI settings have a numeric version before the next provider change', () => {
  const settings = { ...ai };
  assert.equal(restoreAISettings(settings), true);
  assert.equal(settings.providerVersion, 0);
  assert.equal(restoreAISettings(settings), false);
});

test('invalid credentials and malformed AI responses are kept out of saved error messages', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, request) => {
    new Headers(request.headers);
    return new Response('fixture response');
  });
  await assert.rejects(summarize('fixture\r\nkey', ai, snapshot),
    e => e.retryable === false && !e.message.includes('fixture'));
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(summarize('fixture', ai, snapshot), e => e.retryable && !e.message.includes('fixture'));
});
