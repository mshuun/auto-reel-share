import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverUsage, reserve, settle, usageView } from '../extension/usage.js';

const start = new Date(2026, 11, 12, 15, 30).getTime();
const summary = { kind: 'summary', model: 'gpt-6-luna', serviceTier: 'default',
  textBytes: 500, frames: 1, maxOutputTokens: 1024 };
const audio = { kind: 'transcription', seconds: 12 };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, a + ' vs ' + b);

function fixture(settings = {}) {
  return { model: summary.model, serviceTier: 'default', run: { id: 'run' },
    groups: [{ interest: '영화', bannedTopics: ['광고'] }],
    settings: { scanLimit: 10, scanSeconds: 12, sources: { caption: true, frame: true }, ...settings } };
}

test('usage includes measured, cached and written tokens, retry and audio amounts once in each period', () => {
  const app = fixture();
  const first = reserve(app, summary, start);
  const result = { usage: { input_tokens: 1000, output_tokens: 10,
    input_tokens_details: { cached_tokens: 300, cache_write_tokens: 100 } } };
  assert.equal(settle(app, first, result, start), true);
  assert.equal(settle(app, first, result, start), false);
  const second = reserve(app, { ...summary, kind: 'classification', serviceTier: 'fast', retry: true }, start);
  settle(app, second, result, start);
  settle(app, reserve(app, audio, start), { usage: { seconds: 12 } }, start);
  const view = usageView(app, start);
  const standard = (600 * .1 + 300 * .01 + 100 * .125 + 10 * .5) / 1e6;
  for (const stats of [view.today, view.month, view.run]) {
    assert.equal(stats.calls, 3);
    assert.equal(stats.retries, 1);
    assert.equal(stats.cachedTokens, 600);
    assert.equal(stats.writtenTokens, 200);
    close(stats.summaryCost, standard);
    close(stats.classificationCost, standard * 2);
    close(stats.retryCost, standard * 2);
    close(stats.transcriptionCost, .0009);
    close(stats.cost, 3 * standard + .0009);
  }
  close(view.projected, 10 * view.perReel);
  app.settings.sources.audio = true;
  assert.ok(usageView(app, start).projected > view.projected + .009);
});

test('parallel reservations cannot spend the same daily or monthly budget', () => {
  const app = fixture({ dailyBudget: .0009, monthlyBudget: .0018 });
  const first = reserve(app, audio, start);
  assert.equal(usageView(app, start).blocked, true);
  assert.throws(() => reserve(app, audio, start),
    error => error.code === 'budget' && error.retryAt === start + 30_000);
  settle(app, first, { status: 429 }, start);
  const replacement = reserve(app, audio, start);
  settle(app, replacement, { status: 200 }, start);
  const nextDay = new Date(2026, 11, 13).getTime();
  assert.throws(() => reserve(app, audio, start), error => error.code === 'budget' && error.retryAt === nextDay);
  assert.equal(usageView(app, nextDay).today.calls, 0);
  settle(app, reserve(app, audio, nextDay), { status: 200 }, nextDay);
  const nextMonth = new Date(2027, 0, 1).getTime();
  assert.throws(() => reserve(app, audio, nextDay), error => error.code === 'budget' && error.retryAt === nextMonth);
  assert.equal(usageView(app, nextMonth).month.calls, 0);
  assert.equal(usageView(app, nextMonth).run.calls, 3);
});

test('abandoned requests are accounted once and do not count against a later run', () => {
  const app = fixture();
  const token = reserve(app, audio, start);
  app.run = { id: 'next-run' };
  assert.equal(recoverUsage(app, start + 1), false);
  assert.equal(recoverUsage(app, start + 2, true), true);
  assert.equal(recoverUsage(app, start + 3, true), false);
  assert.equal(settle(app, token, {}, start + 4), false);
  const view = usageView(app, start + 5);
  assert.equal(view.today.estimated, 1);
  close(view.today.cost, .0009);
  assert.equal(view.run.calls, 0);
  assert.equal(view.reserved, 0);
});

test('ultrafast pricing is based on the request date in Pacific time', () => {
  const app = fixture();
  const cutoff = Date.parse('2027-03-01T08:00:00Z');
  const request = { ...summary, model: 'gpt-6.2-sol', serviceTier: 'ultrafast' };
  const result = { usage: { input_tokens: 500, output_tokens: 100 } };
  const before = reserve(app, request, cutoff - 1);
  const after = reserve(app, request, cutoff);
  settle(app, before, result, cutoff);
  settle(app, after, result, cutoff);
  close(usageView(app, cutoff).run.cost, .002 * (3 + 6));
});

test('unknown prices are reported explicitly and cannot bypass configured budgets', () => {
  const app = fixture();
  app.model = 'legacy-custom';
  const request = { ...summary, model: app.model };
  settle(app, reserve(app, request, start), { usage: { input_tokens: 42, output_tokens: 3 } }, start);
  assert.equal(usageView(app, start).today.unpriced, 1);
  assert.equal(usageView(app, start).projected, null);
  app.settings.monthlyBudget = 10;
  assert.throws(() => reserve(app, request, start), e => e.code === 'budget' && e.retryAt === null);
});

test('a temporary monthly hold cannot postpone a daily budget retry until next month', () => {
  const app = fixture({ dailyBudget: .0015, monthlyBudget: .002 });
  settle(app, reserve(app, audio, start), { status: 200 }, start);
  reserve(app, { ...audio, seconds: 5 }, start);
  assert.throws(() => reserve(app, audio, start),
    e => e.code === 'budget' && e.retryAt === new Date(2026, 11, 13).getTime());
});
