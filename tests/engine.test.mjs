import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyDecision, authorizeSend, cancelItem, claimNext, createState, finishSend, groupSendAt, holdClaim,
  nextSendAt, orderedItems, pendingDecisions, recordReel, recoverClaim, releaseUnsent, removeGroup, retryHeld,
  setSummary, upsertGroup,
} from '../extension/engine.js';

function group(s, id, overrides = {}) {
  return upsertGroup(s, {
    id, name: id, members: ['가을'], interest: '트레일 러닝', minMinutes: 0, maxMinutes: 0,
    ...overrides,
  }, 1);
}

function reel(s, id, likes = null) {
  recordReel(s, { id, url: 'https://www.instagram.com/reel/' + id + '/', watchedAt: 10, likes });
  setSummary(s, id, id + '의 산길 달리기 장면');
}

function classify(s, reelId, groupId, overrides = {}, now = 20) {
  return applyDecision(s, {
    reelId, groupId, revision: s.groups.find(g => g.id === groupId).revision,
    match: true, banned: false, score: 85, reason: '장면에 산악 달리기 코스가 보입니다.', ...overrides,
  }, now);
}

function resolve(s, claim, now = 30) {
  return authorizeSend(s, claim.id, { resolved: claim.names.map(name => ({ name })), held: [] }, 0, now);
}

test('out-of-order analysis and queue snapshots retain the original reel and decision', () => {
  const s = createState();
  group(s, 'A');
  group(s, 'B');
  recordReel(s, { id: 'first', url: '/reel/first/', likes: 80 });
  reel(s, 'second', 95);
  classify(s, 'second', 'A', { likes: null });
  classify(s, 'second', 'B', { banned: true });
  setSummary(s, 'first', '먼저 시청한 릴스 요약');
  classify(s, 'first', 'A', { likes: 0 });
  classify(s, 'first', 'B', { match: false });
  assert.deepEqual(s.queue.map(q => [q.reelId, q.groupId, q.likes]), [['second', 'A', null], ['first', 'A', 0]]);
  assert.equal(s.reels[0].summary, '먼저 시청한 릴스 요약');
  assert.equal(s.reels[1].decisions[1].match, false);
  assert.deepEqual(pendingDecisions(s), []);
  assert.equal(classify(s, 'first', 'A'), false);
});

test('deleting one reservation revokes its prepared send and leaves the other group and decision history intact', () => {
  const s = createState();
  group(s, 'A');
  group(s, 'B');
  reel(s, 'r');
  classify(s, 'r', 'A');
  classify(s, 'r', 'B');
  const first = claimNext(s, 0, 21);
  assert.equal(first.groupId, 'A');
  assert.equal(cancelItem(s, first.itemId, 22), true);
  assert.deepEqual(resolve(s, first), []);
  assert.deepEqual(s.queue.map(q => q.groupId), ['B']);
  assert.equal(s.reels[0].events[0].type, 'deleted');
  assert.deepEqual(s.reels[0].decisions.map(d => d.groupId), ['A', 'B']);
  const second = claimNext(s, 0, 22);
  assert.equal(second.groupId, 'B');
  resolve(s, second);
  assert.equal(cancelItem(s, second.itemId), false);
  finishSend(s, second.id, 'sent', '', 32);
  assert.equal(s.queue.length, 0);
});

test('only pending or queued work is rechecked and stale AI results cannot override current bans', () => {
  const s = createState();
  group(s, 'A');
  for (const id of ['pending', 'denied', 'deleted', 'queued']) reel(s, id, 84);
  classify(s, 'denied', 'A', { match: false });
  classify(s, 'deleted', 'A');
  cancelItem(s, s.queue[0].id);
  classify(s, 'queued', 'A');
  const oldClaim = claimNext(s);
  upsertGroup(s, { id: 'A', bannedTopics: ['부상'] });
  assert.deepEqual(resolve(s, oldClaim), []);
  assert.equal(nextSendAt(s), null);
  assert.deepEqual(pendingDecisions(s).map(j => [j.reelId, j.revision]), [['pending', 2], ['queued', 2]]);
  assert.equal(classify(s, 'queued', 'A', { revision: 1 }), false);
  assert.equal(s.queue[0].status, 'review');
  classify(s, 'queued', 'A', { banned: true, reason: '캡션에 발목 부상을 언급합니다.' });
  assert.equal(s.queue.length, 0);
  classify(s, 'pending', 'A');
  upsertGroup(s, { id: 'A', bannedTopics: ['부상', '도박'] });
  classify(s, 'pending', 'A', { likes: 300 });
  assert.equal(s.queue[0].likes, 84);
  upsertGroup(s, { id: 'A', priority: 'likes' });
  assert.deepEqual(pendingDecisions(s), []);
  group(s, 'NEW');
  assert.deepEqual(pendingDecisions(s), []);
});

test('deletion during a review fences delayed responses; group removal does likewise', () => {
  const s = createState();
  group(s, 'A');
  reel(s, 'r');
  classify(s, 'r', 'A');
  upsertGroup(s, { id: 'A', bannedTopics: ['뉴스'] });
  cancelItem(s, s.queue[0].id);
  assert.equal(classify(s, 'r', 'A'), false);
  reel(s, 'next');
  removeGroup(s, 'A');
  group(s, 'A');
  assert.equal(classify(s, 'next', 'A'), false);
  assert.equal(s.reels[1].status, 'done');
});

test('simultaneous groups respect locks, submitted sends, held names and unknown recipients', () => {
  const s = createState();
  group(s, 'A', { members: ['One', 'Two', 'Three'] });
  group(s, 'B', { members: ['one', 'OTHER NAME', 'Fourth'] });
  reel(s, 'r');
  classify(s, 'r', 'A');
  classify(s, 'r', 'B');
  const a = claimNext(s, 0, 25);
  assert.equal(claimNext(s, 0, 25), null);
  const checked = authorizeSend(s, a.id, {
    resolved: [{ name: 'One', identity: 'uid-1' }, { name: 'Two', identity: 'uid-2' }],
    held: [{ name: 'Three', reason: '동명이인' }],
  }, 0, 26);
  assert.deepEqual(checked.map(m => m.name), ['One', 'Two']);
  finishSend(s, a.id, 'sent', '', 27);
  assert.equal(s.queue[0].status, 'held');
  const b = claimNext(s, 0, 27);
  assert.deepEqual(b.names, ['one', 'OTHER NAME', 'Fourth']);
  const allowed = authorizeSend(s, b.id, {
    resolved: [{ name: 'one', identity: 'uid-1' }, { name: 'OTHER NAME', identity: 'uid-2' }, { name: 'Fourth', identity: 'uid-4' }],
  }, 0, 28);
  assert.deepEqual(allowed.map(m => m.name), ['Fourth']);
  assert.equal(recoverClaim(s, 29), true);
  assert.deepEqual(s.queue.map(q => q.groupId), ['A']);
  assert.equal(s.deliveries.filter(d => d.status === 'sent').length, 2);
  assert.deepEqual(s.deliveries.filter(d => d.status === 'unknown').map(d => d.name), ['Fourth']);
  assert.equal(nextSendAt(s), null);
  retryHeld(s, s.queue[0].id);
  const retry = claimNext(s);
  assert.deepEqual(retry.names, ['Three']);
  resolve(s, retry);
  finishSend(s, retry.id, 'sent');
  assert.equal(s.queue.length, 0);
});

test('a crashed authorized send is terminal across groups; preparation without grant is recoverable', () => {
  const s = createState();
  group(s, 'A');
  group(s, 'B');
  reel(s, 'r');
  classify(s, 'r', 'A');
  classify(s, 'r', 'B');
  const original = claimNext(s);
  const restarted = structuredClone(s);
  recoverClaim(restarted);
  assert.deepEqual(resolve(restarted, original), []);
  const current = claimNext(restarted);
  resolve(restarted, current);
  const afterGrant = structuredClone(restarted);
  recoverClaim(afterGrant);
  assert.equal(claimNext(afterGrant), null);
  assert.equal(afterGrant.queue.length, 0);
  assert.deepEqual(afterGrant.deliveries.map(d => d.status), ['unknown', 'skipped']);
});

test('global spacing applies to zero-delay groups; group cooldown is sampled after actual send', () => {
  const s = createState();
  group(s, 'A', { minMinutes: 1, maxMinutes: 3 });
  group(s, 'B');
  reel(s, 'r1');
  reel(s, 'r2');
  classify(s, 'r1', 'A');
  classify(s, 'r2', 'A');
  classify(s, 'r2', 'B');
  const claim = claimNext(s, 4, 25);
  resolve(s, claim);
  finishSend(s, claim.id, 'sent', '', 40, () => 0.5);
  assert.equal(s.groups[0].nextAt, 120040);
  assert.equal(nextSendAt(s, 4, 40), 240040);
  assert.equal(groupSendAt(s, s.groups[1], 4, 40), 240040);
  assert.equal(claimNext(s, 4, 240039), null);
  const next = claimNext(s, 4, 240040);
  assert.equal(next.groupId, 'B');
  assert.deepEqual(authorizeSend(s, next.id, { resolved: [{ name: '가을' }] }, 5, 240040), []);
  assert.equal(nextSendAt(s, 5, 240040), 300040);
});

test('FIFO, score and likes order are independent and distinguish an unknown count from zero', () => {
  const s = createState();
  group(s, 'A');
  for (const [id, likes, score, at] of [['x', null, 90, 10], ['y', 0, 75, 20], ['z', 200, 80, 30]]) {
    reel(s, id, likes);
    classify(s, id, 'A', { score }, at);
  }
  const order = () => orderedItems(s, 'A').map(i => i.reelId);
  assert.deepEqual(order(), ['x', 'y', 'z']);
  upsertGroup(s, { id: 'A', priority: 'fit' });
  assert.deepEqual(order(), ['x', 'z', 'y']);
  upsertGroup(s, { id: 'A', priority: 'likes' });
  assert.deepEqual(order(), ['z', 'y', 'x']);
});

test('pre-click holds and verified no-click grants never charge a send or consume recipient identity', () => {
  const s = createState();
  group(s, 'A');
  reel(s, 'r');
  classify(s, 'r', 'A');
  const prepared = claimNext(s);
  holdClaim(s, prepared.id, '공유창을 찾지 못했습니다.');
  assert.equal(s.lastSentAt, null);
  retryHeld(s, prepared.itemId);
  const safe = claimNext(s);
  resolve(s, safe);
  releaseUnsent(s, safe.id, '다시 선택', 100, { retry: true });
  assert.equal(s.queue[0].status, 'ready');
  const retry = claimNext(s);
  resolve(s, retry);
  releaseUnsent(s, retry.id, '선택이 해제되었습니다.');
  assert.equal(s.queue[0].status, 'held');
  assert.equal(s.lastSentAt, null);
  assert.deepEqual(s.deliveries.map(d => d.status), ['held', 'held']);
});

test('a manual retry keeps its account while an overlapping alias send is in flight', () => {
  const s = createState();
  group(s, 'A', { members: ['First'] });
  group(s, 'B', { members: ['Alias'] });
  reel(s, 'r');
  classify(s, 'r', 'A');
  classify(s, 'r', 'B');
  const first = claimNext(s);
  authorizeSend(s, first.id, { resolved: [{ name: 'First', identity: 'ig-id:42' }] });
  releaseUnsent(s, first.id, '선택이 해제되었습니다.');
  const other = claimNext(s);
  authorizeSend(s, other.id, { resolved: [{ name: 'Alias', identity: 'ig-id:42' }] });
  assert.ok(retryHeld(s, first.itemId));
  finishSend(s, other.id, 'unknown');
  assert.equal(claimNext(s), null);
  assert.deepEqual(s.queue, []);
  assert.equal(s.deliveries.at(-1).priorStatus, 'unknown');
});

test('a narrowed automatic retry cannot silently switch accounts or lose a verified identity', () => {
  const s = createState();
  group(s, 'A', { members: ['First', 'Alias'] });
  reel(s, 'r');
  classify(s, 'r', 'A');
  const mixed = claimNext(s);
  const resolved = mixed.names.map(name => ({ name, identity: 'ig-id:42' }));
  assert.deepEqual(authorizeSend(s, mixed.id, { resolved }), [resolved[0]]);
  releaseUnsent(s, mixed.id, '', Date.now(), { retry: true });
  for (const identity of ['ig-id:99', '']) {
    const copy = structuredClone(s);
    const retry = claimNext(copy);
    assert.deepEqual(retry.names, ['First']);
    assert.deepEqual(authorizeSend(copy, retry.id, { resolved: [{ name: 'First', identity }] }), []);
    assert.equal(copy.queue[0].status, 'held');
    assert.equal(copy.lastSentAt, null);
  }
  const verified = claimNext(s);
  assert.deepEqual(authorizeSend(s, verified.id, { resolved: [resolved[0]] }), [resolved[0]]);
  finishSend(s, verified.id, 'sent');
  assert.deepEqual(s.queue, []);
});

test('member names are stored in the same canonical Unicode form as the share dialog', () => {
  const s = createState();
  group(s, 'A', { members: ['나무'.normalize('NFD'), '나무', '가을'.normalize('NFD'), 'LEE', 'Lee'] });
  reel(s, 'r');
  classify(s, 'r', 'A');
  const claim = claimNext(s);
  assert.deepEqual(s.groups[0].members, ['나무', '가을', 'LEE', 'Lee']);
  assert.deepEqual(claim.names, ['나무', '가을', 'LEE', 'Lee']);
  assert.equal(authorizeSend(s, claim.id, { resolved: claim.names.map(name => ({ name })) }).length, 4);
});

for (const status of ['sent', 'unknown']) {
  test(status + ' closes a verified no-click hold under another name for the same account', () => {
    const s = createState();
    group(s, 'A', { members: ['First'] });
    group(s, 'B', { members: ['Alias'] });
    reel(s, 'r');
    classify(s, 'r', 'A');
    classify(s, 'r', 'B');
    const identity = 'ig-id:42';
    const a = claimNext(s, 0, 21);
    authorizeSend(s, a.id, { resolved: [{ name: 'First', identity }] }, 0, 22);
    releaseUnsent(s, a.id, '선택이 해제되었습니다.', 23);
    assert.equal(s.queue[0].held[0].identity, identity);
    assert.equal(s.lastSentAt, null);

    const b = claimNext(s, 0, 24);
    const alias = { name: 'Alias', identity };
    assert.deepEqual(authorizeSend(s, b.id, { resolved: [alias] }, 0, 25), [alias]);
    finishSend(s, b.id, status, '', 26);
    assert.deepEqual(s.queue, []);
    assert.equal(retryHeld(s, a.itemId), false);
    assert.deepEqual(s.deliveries.map(d => [d.name, d.status]),
      [['First', 'held'], ['Alias', status], ['First', 'skipped']]);
    assert.equal(s.deliveries.at(-1).priorStatus, status);
  });

  test(status + ' is reconciled when a late match arrives during global cooldown', () => {
    const s = createState();
    group(s, 'sender');
    group(s, 'duplicate');
    group(s, 'partial', { members: ['가을', '봄'] });
    reel(s, 'r');
    classify(s, 'r', 'sender');
    const send = claimNext(s, 1, 25);
    resolve(s, send);
    finishSend(s, send.id, status, '', 31);

    classify(s, 'r', 'duplicate', {}, 32);
    assert.deepEqual(s.queue, []);
    assert.equal(nextSendAt(s, 1, 32), null);
    upsertGroup(s, { id: 'duplicate', members: ['여름'] }, 33);
    classify(s, 'r', 'partial', {}, 34);
    assert.deepEqual(s.queue.map(item => item.groupId), ['partial']);
    assert.deepEqual(s.deliveries.filter(d => d.status === 'skipped').map(d => [d.groupId, d.priorStatus]),
      [['duplicate', status], ['partial', status]]);
    assert.equal(claimNext(s, 1, 60030), null);
    assert.deepEqual(claimNext(s, 1, 60031).names, ['봄']);
    assert.equal(s.deliveries.length, 3);
  });

  test(status + ' preserves holds and closes satisfied reservations on member edits', () => {
    const s = createState();
    group(s, 'A', { members: ['One', 'Two', 'Three'], minMinutes: 1, maxMinutes: 1 });
    reel(s, 'r');
    classify(s, 'r', 'A');
    const send = claimNext(s, 0, 25);
    const held = { name: 'Two', reason: '동명이인' };
    authorizeSend(s, send.id, { resolved: [{ name: 'One' }], held: [held, { name: 'Three' }] }, 0, 26);
    finishSend(s, send.id, status, '', 27);

    upsertGroup(s, { id: 'A', members: ['Two'] }, 28);
    assert.equal(s.queue[0].status, 'held');
    assert.deepEqual(s.queue[0].held, [held]);
    assert.equal(nextSendAt(s, 0, 28), null);
    upsertGroup(s, { id: 'A', members: ['One', 'Two', 'Four'] }, 29);
    assert.equal(s.queue[0].status, 'ready');
    const prepared = claimNext(s, 0, 60027);
    assert.deepEqual(prepared.names, ['Four']);
    upsertGroup(s, { id: 'A', bannedTopics: ['뉴스'] }, 60028);
    assert.deepEqual(resolve(s, prepared, 60029), []);
    upsertGroup(s, { id: 'A', members: ['One', 'Two'] }, 60030);
    assert.equal(s.queue[0].status, 'review');
    upsertGroup(s, { id: 'A', members: ['One'], bannedTopics: ['광고'] }, 60031);
    assert.deepEqual(s.queue, []);
    assert.deepEqual(pendingDecisions(s), []);
    assert.equal(s.reels[0].status, 'done');
    assert.equal(classify(s, 'r', 'A', {}, 60032), false);
  });

  test(status + ' reconciles held and rechecking queues while preserving unresolved holds', () => {
    const s = createState();
    group(s, 'completed-hold', { members: ['A'] });
    group(s, 'partial-hold', { members: ['A', 'B'] });
    group(s, 'completed-review', { members: ['A'] });
    group(s, 'partial-review', { members: ['A', 'C'] });
    group(s, 'sender', { members: ['A'] });
    reel(s, 'r');
    for (const g of s.groups) classify(s, 'r', g.id);
    for (let i = 0; i < 4; i++) {
      const claim = claimNext(s);
      authorizeSend(s, claim.id, { held: claim.names.map(name => ({ name, reason: '이름 확인 필요 ' + name })) });
    }
    for (const id of ['partial-review', 'completed-review']) upsertGroup(s, { id, bannedTopics: ['뉴스'] });
    const send = claimNext(s);
    resolve(s, send);
    finishSend(s, send.id, status);
    assert.deepEqual(s.queue.map(q => [q.groupId, q.status, q.held]), [
      ['partial-hold', 'held', [{ name: 'B', reason: '이름 확인 필요 B' }]],
      ['partial-review', 'review', [{ name: 'C', reason: '이름 확인 필요 C' }]],
    ]);
    assert.deepEqual(pendingDecisions(s).map(d => d.groupId), ['partial-review']);
    assert.equal(classify(s, 'r', 'completed-review'), false);
    assert.equal(s.deliveries.filter(d => d.status === 'skipped' && d.priorStatus === status).length, 4);
    classify(s, 'r', 'partial-review');
    assert.equal(s.queue[1].status, 'held');
  });
}
