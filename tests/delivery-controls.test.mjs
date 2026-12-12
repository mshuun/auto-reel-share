import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyDecision, approveItem, authorizeSend, claimNext, createState, finishSend, nextSendAt, recipientPlan,
  recordReel, refreshDeliverySettings, releaseUnsent, retryHeld, setSummary, upsertGroup,
} from '../extension/engine.js';

const at = (hour, minute = 0) => new Date(2026, 5, 8, hour, minute).getTime();
function state(settings = {}) {
  return { ...createState(), settings };
}
function group(s, id, members, options = {}) {
  return upsertGroup(s, { id, name: id, interest: '영화', members, ...options });
}
function match(s, reelId, groupId, score = 80) {
  const reel = recordReel(s, { id: reelId, url: '/reel/' + reelId + '/' });
  if (!reel.summary) setSummary(s, reelId, '영화 소개');
  const { revision } = s.groups.find(g => g.id === groupId);
  return applyDecision(s, { reelId, groupId, revision, score, match: true, banned: false, reason: '영화 캡션' });
}
function resolve(s, claim, now = at(10), identities = {}) {
  const resolved = claim.names.map(name => ({ name, identity: identities[name] }));
  return authorizeSend(s, claim.id, { resolved }, 0, now);
}

test('pausing revokes a preparation, survives reload, and is checked again at the last grant', () => {
  let s = state();
  group(s, 'A', ['One']);
  match(s, 'r', 'A');
  const first = claimNext(s);
  s.settings.deliveryPaused = true;
  refreshDeliverySettings(s);
  s = structuredClone(s);
  assert.equal(s.active, null);
  assert.equal(nextSendAt(s), null);
  assert.equal(claimNext(s), null);
  s.settings.deliveryPaused = false;
  assert.deepEqual(resolve(s, first), []);
  const second = claimNext(s);
  s.settings.deliveryPaused = true;
  assert.deepEqual(resolve(s, second), []);
  assert.equal(s.queue[0].status, 'ready');
  assert.deepEqual(s.deliveries, []);
});

test('a test capture stays a preview after mode changes without mutating the live queue', () => {
  const s = state();
  group(s, 'A', ['One']);
  match(s, 'r', 'A');
  const first = claimNext(s);
  s.settings.testMode = true;
  refreshDeliverySettings(s);
  const queue = structuredClone(s.queue);
  const testReel = recordReel(s, { id: 'preview', url: '/reel/r/' });
  Object.assign(testReel, { testOnly: true, sourceId: 'r' });
  assert.equal(nextSendAt(s), null);
  assert.equal(claimNext(s), null);
  assert.deepEqual(resolve(s, first), []);
  s.settings.testMode = false;
  match(s, testReel.id, 'A');
  assert.deepEqual(testReel.decisions[0].previewNames, ['One']);
  assert.equal(testReel.decisions[0].reason, '영화 캡션');
  assert.deepEqual(s.queue, queue);
  const live = claimNext(s);
  assert.equal(live.reelId, 'r');
  resolve(s, live);
  s.settings.testMode = true;
  assert.throws(() => refreshDeliverySettings(s), /전송/);
});

test('approval is bound to members, rules, and the exact review result', () => {
  const s = state();
  group(s, 'A', ['One'], { requireApproval: true, bannedTopics: ['a', 'b'] });
  match(s, 'r', 'A');
  const item = s.queue[0];
  const initial = item.approvalVersion;
  assert.equal(item.status, 'approval');
  assert.equal(nextSendAt(s), null);
  assert.equal(claimNext(s), null);
  assert.equal(approveItem(s, item.id, initial), true);
  const prepared = claimNext(s);
  upsertGroup(s, { id: 'A', members: ['Two'] });
  assert.deepEqual(resolve(s, prepared), []);
  assert.equal(item.status, 'approval');
  assert.equal(approveItem(s, item.id, initial), false);
  const next = item.approvalVersion;
  assert.equal(approveItem(s, item.id, next), true);
  upsertGroup(s, { id: 'A', bannedTopics: ['b', 'a'] });
  assert.equal(item.status, 'ready');
  upsertGroup(s, { id: 'A' }, at(10), ['새 근거']);
  assert.equal(item.status, 'review');
  match(s, 'r', 'A');
  assert.equal(approveItem(s, item.id, next), false);
  assert.equal(approveItem(s, item.id, item.approvalVersion), true);
  const send = claimNext(s);
  assert.deepEqual(send.names, ['Two']);
  authorizeSend(s, send.id, { held: [{ name: 'Two', reason: '확인 필요' }] });
  retryHeld(s, item.id);
  assert.equal(item.status, 'approval');
  upsertGroup(s, { id: 'A', requireApproval: false });
  assert.equal(item.status, 'ready');
  assert.deepEqual(s.groups[0].feedback, ['새 근거']);
});

test('the local minimum score filters new matches and cancels low-scoring preparations', () => {
  const s = state();
  group(s, 'A', ['One'], { minScore: 80 });
  match(s, 'below', 'A', 79);
  assert.equal(s.reels[0].decisions[0].match, false);
  assert.match(s.reels[0].decisions[0].reason, /80점/);
  match(s, 'equal', 'A', 80);
  const send = claimNext(s);
  assert.equal(send.reelId, 'equal');
  upsertGroup(s, { id: 'A', minScore: 81 });
  assert.deepEqual(resolve(s, send), []);
  assert.deepEqual(s.queue, []);
  assert.throws(() => upsertGroup(s, { id: 'A', minScore: 101 }));
});

test('overnight quiet hours cover global cooldown and are rechecked before a click', () => {
  const s = state({ quietStart: '22:00', quietEnd: '07:15' });
  group(s, 'A', ['One']);
  match(s, 'r', 'A');
  const send = claimNext(s, 0, at(21, 59));
  assert.deepEqual(resolve(s, send, at(22)), []);
  assert.equal(nextSendAt(s, 0, at(23)), at(31, 15));
  assert.equal(claimNext(s, 0, at(31, 14)), null);
  assert.equal(nextSendAt(s, 0, at(31, 15)), at(31, 15));
  s.lastSentAt = at(21, 59);
  assert.equal(nextSendAt(s, 2, at(21, 59)), at(31, 15));
  Object.assign(s.settings, { quietStart: '12:30', quietEnd: '13:00' });
  assert.equal(nextSendAt(s, 0, at(36, 45)), at(37));
});

test('quiet hours stay in force during a repeated local hour', t => {
  const original = process.env.TZ;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  process.env.TZ = 'America/New_York';
  const s = state({ quietStart: '00:00', quietEnd: '01:45' });
  group(s, 'A', ['One']);
  match(s, 'r', 'A');
  const now = Date.parse('2026-11-01T01:10:30-05:00');
  assert.equal(nextSendAt(s, 0, now), Date.parse('2026-11-01T01:45:00-05:00'));
  assert.equal(claimNext(s, 0, now), null);
});

test('daily limits combine previously verified aliases even when the next dialog has no account ID', () => {
  const s = state({ dailyLimit: 2 });
  group(s, 'A', ['One']);
  group(s, 'B', ['Alias']);
  match(s, 'r1', 'A');
  match(s, 'r1', 'B');
  const send = claimNext(s, 0, at(9));
  resolve(s, send, at(9), { One: 'ig-id:42' });
  finishSend(s, send.id, 'unknown', '', at(9));
  const duplicate = claimNext(s, 0, at(10));
  assert.deepEqual(resolve(s, duplicate, at(10), { Alias: 'ig-id:42' }), []);
  match(s, 'r2', 'B');
  const second = claimNext(s, 0, at(11));
  assert.deepEqual(second.names, ['Alias'], 'the skipped alias does not consume a second slot');
  resolve(s, second, at(11), { Alias: 'ig-id:42' });
  finishSend(s, second.id, 'sent', '', at(11));
  match(s, 'r3', 'A');
  assert.equal(claimNext(s, 0, at(12)), null);
  assert.equal(nextSendAt(s, 0, at(12)), at(24));
  assert.deepEqual(claimNext(s, 0, at(24)).names, ['One']);
});

for (const status of ['sent', 'unknown']) {
  test(status + ' consumes one daily slot across groups and defers only capped names or aliases', () => {
    const s = state({ dailyLimit: 1, quietStart: '23:00', quietEnd: '06:00' });
    group(s, 'A', ['One']);
    group(s, 'B', ['One', 'Alias', 'Two']);
    match(s, 'first', 'A');
    const first = claimNext(s, 0, at(10));
    resolve(s, first, at(10), { One: 'ig-id:42' });
    finishSend(s, first.id, status, '', at(10));
    match(s, 'second', 'B');
    const mixed = claimNext(s, 0, at(11));
    assert.deepEqual(mixed.names, ['Alias', 'Two']);
    const selected = resolve(s, mixed, at(11), { Alias: 'ig-id:42', Two: 'ig-id:7' });
    assert.deepEqual(selected.map(p => p.name), ['Two']);
    releaseUnsent(s, mixed.id, '', at(11), { retry: true });
    const partial = claimNext(s, 0, at(11));
    assert.deepEqual(partial.names, ['Two']);
    resolve(s, partial, at(11), { Two: 'ig-id:7' });
    finishSend(s, partial.id, 'sent', '', at(11));
    assert.deepEqual(recipientPlan(s, s.queue[0], at(12)), { pending: [], deferred: ['One', 'Alias'] });
    assert.equal(claimNext(s, 0, at(12)), null);
    assert.equal(nextSendAt(s, 0, at(12)), at(30));
    assert.equal(nextSendAt(s, 0, at(23)), at(30));
    assert.deepEqual(claimNext(s, 0, at(30)).names, ['One', 'Alias']);
  });
}
