// The service worker serializes and persists each transition before using its result.
const MINUTE = 60_000;

export function createState() {
  return { groups: [], reels: [], queue: [], deliveries: [], active: null, lastSentAt: null, sequence: 0 };
}

const byId = (list, id) => list.find(entry => entry.id === id);
const key = name => String(name ?? '').trim().normalize('NFC');
const sameAccount = (a, b) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());
const nextId = (s, kind) => kind + '-' + ++s.sequence;

function names(values) {
  const unique = new Set();
  for (const value of values ?? []) {
    const text = String(value).trim().normalize('NFC');
    if (text) unique.add(text);
  }
  return [...unique];
}

export function normalizeLikes(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function minutes(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error('전송 간격은 0 이상의 숫자로 입력하세요.');
  return number;
}

function addEvent(s, item, type, reason, at) {
  byId(s.reels, item.reelId)?.events.push({
    type, groupId: item.groupId, groupName: byId(s.groups, item.groupId)?.name ?? '', at, reason,
  });
}

function updateProgress(reel) {
  if (reel.summary) reel.status = reel.targets.length ? 'classifying' : 'done';
}

function dropItem(s, item) {
  s.queue = s.queue.filter(entry => entry.id !== item.id);
  if (s.active?.itemId === item.id) s.active = null;
}

function releasePreparing(s, groupId) {
  const active = s.active;
  if (active?.groupId !== groupId || active.phase !== 'preparing') return;
  const item = byId(s.queue, active.itemId);
  if (item?.status === 'sending') item.status = 'ready';
  s.active = null;
}

function checkGroupEditable(s, id) {
  if (s.active?.groupId === id && s.active.phase === 'authorized') {
    throw new Error('전송 중입니다. 잠시 후 그룹을 수정하세요.');
  }
}

export function upsertGroup(s, input, now = Date.now()) {
  const id = input.id || nextId(s, 'group');
  const old = byId(s.groups, id);
  checkGroupEditable(s, id);
  const merged = { ...old, ...input };
  const minMinutes = minutes(merged.minMinutes ?? 0);
  const maxMinutes = minutes(merged.maxMinutes ?? minMinutes);
  const group = {
    id, name: String(merged.name ?? '').trim(), members: names(merged.members),
    interest: String(merged.interest ?? '').trim(), bannedTopics: names(merged.bannedTopics),
    strictness: merged.strictness ?? 'normal', priority: merged.priority ?? 'fifo',
    minMinutes, maxMinutes, revision: old?.revision ?? 1, editVersion: (old?.editVersion ?? 0) + 1,
    nextAt: old?.nextAt ?? 0, lastSentAt: old?.lastSentAt ?? null,
  };
  if (!group.name || !group.members.length || !group.interest) throw new Error('그룹 이름, 관심사와 수신자를 입력하세요.');
  if (maxMinutes < minMinutes) throw new Error('최대 간격은 최소 간격 이상이어야 합니다.');
  if (!['strict', 'normal', 'broad'].includes(group.strictness) || !['fifo', 'fit', 'likes'].includes(group.priority)) {
    throw new Error('그룹 분류 기준이나 우선순위를 확인하세요.');
  }
  if (!old) {
    s.groups.push(group);
    return group;
  }
  const rulesChanged = old.interest !== group.interest || old.strictness !== group.strictness ||
    JSON.stringify(old.bannedTopics) !== JSON.stringify(group.bannedTopics);
  const membersChanged = JSON.stringify(old.members) !== JSON.stringify(group.members);
  if (rulesChanged) group.revision++;
  if (old.lastSentAt !== null && (old.minMinutes !== minMinutes || old.maxMinutes !== maxMinutes)) {
    const delay = Math.max(minMinutes, Math.min(maxMinutes, (old.nextAt - old.lastSentAt) / MINUTE));
    group.nextAt = old.lastSentAt + delay * MINUTE;
  }
  s.groups[s.groups.indexOf(old)] = group;
  releasePreparing(s, id);
  for (const item of s.queue.filter(entry => entry.groupId === id)) {
    if (membersChanged) {
      item.held = item.held.filter(h => group.members.some(member => key(member) === key(h.name)));
      if (item.status === 'held') item.status = 'ready';
    }
    if (!rulesChanged) continue;
    const reel = byId(s.reels, item.reelId);
    if (!reel.targets.includes(id)) reel.targets.push(id);
    item.status = 'review';
    addEvent(s, item, 'review', '그룹 분류 기준이 바뀌어 다시 검사합니다.', now);
    updateProgress(reel);
  }
  return group;
}

export function removeGroup(s, groupId, now = Date.now()) {
  checkGroupEditable(s, groupId);
  if (!byId(s.groups, groupId)) return false;
  for (const item of s.queue.filter(entry => entry.groupId === groupId)) cancelItem(s, item.id, now);
  for (const reel of s.reels) {
    reel.targets = reel.targets.filter(id => id !== groupId);
    updateProgress(reel);
  }
  s.groups = s.groups.filter(group => group.id !== groupId);
  return true;
}

export function recordReel(s, { id, url, watchedAt = Date.now(), likes = null }) {
  const existing = byId(s.reels, id);
  if (existing) return existing;
  const reel = {
    id, url, watchedAt, likes: normalizeLikes(likes),
    summary: '', status: 'pending', error: '', decisions: [], events: [], targets: s.groups.map(group => group.id),
  };
  s.reels.push(reel);
  return reel;
}

export function setSummary(s, reelId, text) {
  const reel = byId(s.reels, reelId);
  if (!reel || !String(text ?? '').trim()) return false;
  reel.summary = String(text).trim();
  reel.error = '';
  updateProgress(reel);
  return true;
}

export function failSummary(s, reelId, reason) {
  const reel = byId(s.reels, reelId);
  if (!reel || reel.summary) return false;
  reel.status = 'error';
  reel.error = reason;
  return true;
}

export function pendingDecisions(s) {
  return s.reels.filter(reel => reel.summary).flatMap(reel => reel.targets.flatMap(groupId => {
    const group = byId(s.groups, groupId);
    return group ? [{ reelId: reel.id, groupId, revision: group.revision }] : [];
  }));
}

export function groupDecision(group, result, now = Date.now()) {
  if (typeof result.match !== 'boolean' || typeof result.banned !== 'boolean' || !Number.isFinite(result.score) ||
      !String(result.reason ?? '').trim()) throw new Error('AI 분류 결과가 불완전합니다.');
  return {
    groupId: group.id, groupName: group.name, revision: group.revision, match: result.match && !result.banned, banned: result.banned,
    score: Math.max(0, Math.min(100, result.score)), reason: String(result.reason), at: now,
  };
}

export function applyDecision(s, result, now = Date.now()) {
  const { reelId, groupId, revision } = result;
  const reel = byId(s.reels, reelId);
  const group = byId(s.groups, groupId);
  if (!reel?.summary || group?.revision !== revision || !reel.targets.includes(groupId)) return false;
  const decision = groupDecision(group, result, now);
  reel.decisions.push(decision);
  reel.targets = reel.targets.filter(id => id !== groupId);
  const item = s.queue.find(entry => entry.reelId === reelId && entry.groupId === groupId);
  if (item && !decision.match) {
    addEvent(s, item, 'excluded', decision.reason, now);
    dropItem(s, item);
  } else if (item) {
    item.score = decision.score;
    item.revision = revision;
    settleItem(s, item);
  } else if (decision.match) {
    const likes = Object.hasOwn(result, 'likes') ? result.likes : reel.likes;
    s.queue.push({
      id: nextId(s, 'item'), reelId, groupId, revision, score: decision.score,
      likes: normalizeLikes(likes),
      addedAt: now, held: [], status: 'ready',
    });
  }
  updateProgress(reel);
  return true;
}

export function cancelItem(s, itemId, now = Date.now()) {
  const item = byId(s.queue, itemId);
  if (!item || (s.active?.itemId === itemId && s.active.phase === 'authorized')) return false;
  const reel = byId(s.reels, item.reelId);
  reel.targets = reel.targets.filter(id => id !== item.groupId);
  addEvent(s, item, 'deleted', '이 그룹의 예약을 삭제했습니다.', now);
  dropItem(s, item);
  updateProgress(reel);
  return true;
}

export function retryHeld(s, itemId) {
  const item = byId(s.queue, itemId);
  if (!item || item.status !== 'held') return false;
  item.held = [];
  item.status = 'ready';
  return true;
}

export function orderedItems(s, groupId) {
  const priority = byId(s.groups, groupId)?.priority;
  return s.queue.filter(item => item.groupId === groupId).sort((a, b) => {
    if (priority === 'fit' && a.score !== b.score) return b.score - a.score;
    if (priority === 'likes' && a.likes !== b.likes) return (b.likes ?? -1) - (a.likes ?? -1);
    return a.addedAt - b.addedAt;
  });
}

export function groupSendAt(s, group, globalMinutes = 0, now = Date.now()) {
  const globallyDue = s.lastSentAt === null ? 0 : s.lastSentAt + minutes(globalMinutes) * MINUTE;
  return Math.max(now, group.nextAt, globallyDue);
}

export function nextSendAt(s, globalMinutes = 0, now = Date.now()) {
  if (s.active) return null;
  const times = s.groups.filter(group => s.queue.some(item => item.groupId === group.id && item.status === 'ready'))
    .map(group => groupSendAt(s, group, globalMinutes, now));
  return times.length ? Math.min(...times) : null;
}

function recorded(s, reelId, name, identity) {
  return s.deliveries.find(d => d.reelId === reelId && ['sent', 'unknown'].includes(d.priorStatus || d.status) &&
    (key(name) === key(d.name) || sameAccount(identity, d.identity)));
}

function log(s, item, { name, identity }, status, reason, at, priorStatus) {
  s.deliveries.push({
    reelId: item.reelId, groupId: item.groupId, groupName: byId(s.groups, item.groupId)?.name ?? '',
    name, identity: identity ?? '', status, reason, at, ...(priorStatus && { priorStatus }),
  });
}

function skip(s, item, member, previous, now) {
  if (s.deliveries.some(d => d.reelId === item.reelId && d.groupId === item.groupId &&
      key(d.name) === key(member.name) && ['skipped', 'sent', 'unknown'].includes(d.status))) return;
  const priorStatus = previous.priorStatus || previous.status;
  log(s, item, member, 'skipped', priorStatus === 'unknown' ? '이전 전송 결과를 확인할 수 없어 다시 보내지 않습니다.' : '이 수신자에게 이미 전송을 요청했습니다.', now, priorStatus);
}

function remainingNames(s, item) {
  const group = byId(s.groups, item.groupId);
  return (group?.members ?? []).filter(name => !recorded(s, item.reelId, name));
}

function settleItem(s, item, preserveReview = false) {
  const remaining = remainingNames(s, item);
  item.held = item.held.filter(h => remaining.some(name => key(name) === key(h.name)));
  if (!remaining.length) {
    // Withdraw a queued recheck too, so an in-flight answer cannot recreate a satisfied reservation.
    const reel = byId(s.reels, item.reelId);
    reel.targets = reel.targets.filter(groupId => groupId !== item.groupId);
    dropItem(s, item);
    updateProgress(reel);
  } else if (!preserveReview || item.status !== 'review') {
    item.status = remaining.every(name => item.held.some(h => key(name) === key(h.name))) ? 'held' : 'ready';
  }
}

function reconcileRecipients(s, item, now) {
  const group = byId(s.groups, item.groupId);
  for (const name of group.members) {
    const identity = item.held.find(h => key(h.name) === key(name))?.identity;
    const previous = recorded(s, item.reelId, name, identity);
    if (previous) skip(s, item, { name, identity }, previous, now);
  }
  settleItem(s, item, true);
}

export function claimNext(s, globalMinutes = 0, now = Date.now()) {
  if (s.active) return null;
  const due = s.groups.filter(group => groupSendAt(s, group, globalMinutes, now) <= now)
    .sort((a, b) => a.nextAt - b.nextAt || (a.lastSentAt ?? -1) - (b.lastSentAt ?? -1));
  for (const group of due) {
    for (const item of orderedItems(s, group.id)) {
      if (item.status !== 'ready' || item.revision !== group.revision) continue;
      reconcileRecipients(s, item, now);
      if (!byId(s.queue, item.id) || item.status !== 'ready') continue;
      const pending = remainingNames(s, item).filter(name => !item.held.some(h => key(h.name) === key(name)));
      item.status = 'sending';
      s.active = {
        id: nextId(s, 'send'), itemId: item.id, reelId: item.reelId, groupId: group.id,
        url: byId(s.reels, item.reelId).url, names: pending, phase: 'preparing', selected: [],
      };
      return s.active;
    }
  }
  return null;
}

function markHeld(s, item, name, reason, now, identity) {
  item.held = item.held.filter(h => key(h.name) !== key(name));
  item.held.push({ name, reason, ...(identity && { identity }) });
  log(s, item, { name, identity }, 'held', reason, now);
}

export function authorizeSend(s, claimId, result, globalMinutes = 0, now = Date.now()) {
  const active = s.active;
  if (active?.id !== claimId || active.phase !== 'preparing') return [];
  const item = byId(s.queue, active.itemId);
  const group = byId(s.groups, active.groupId);
  if (!group || !item || group.revision !== item.revision || groupSendAt(s, group, globalMinutes, now) > now) {
    releasePreparing(s, active.groupId);
    return [];
  }
  const selected = [];
  for (const name of active.names) {
    const matches = (result.resolved ?? []).filter(member => key(member.name) === key(name));
    const hold = (result.held ?? []).find(member => key(member.name) === key(name));
    if (hold || matches.length !== 1) {
      markHeld(s, item, name, hold?.reason || '공유창에서 수신자를 한 명으로 특정할 수 없습니다.', now);
      continue;
    }
    const identity = matches[0].identity || '';
    const member = { name, identity };
    const previous = recorded(s, item.reelId, name, identity);
    if (previous) skip(s, item, member, previous, now);
    else if (selected.some(other => sameAccount(other.identity, identity))) {
      markHeld(s, item, name, '다른 표시 이름과 같은 계정으로 확인되었습니다.', now, identity);
    } else selected.push(member);
  }
  if (selected.length) {
    active.phase = 'authorized';
    active.selected = selected;
  } else {
    s.active = null;
    settleItem(s, item);
  }
  return selected;
}

export function finishSend(s, claimId, status, reason = '', now = Date.now(), random = Math.random) {
  const active = s.active;
  if (active?.id !== claimId || active.phase !== 'authorized') return false;
  if (!['sent', 'unknown'].includes(status)) throw new Error('지원하지 않는 전송 결과입니다.');
  const item = byId(s.queue, active.itemId);
  const group = byId(s.groups, active.groupId);
  for (const selected of active.selected) log(s, item, selected, status, reason, now);
  group.lastSentAt = s.lastSentAt = now;
  group.nextAt = now + (group.minMinutes + random() * (group.maxMinutes - group.minMinutes)) * MINUTE;
  s.active = null;
  for (const pending of s.queue.filter(entry => entry.reelId === item.reelId)) reconcileRecipients(s, pending, now);
  return true;
}

// Use only if the sender explicitly verified that it never clicked the send control.
export function releaseUnsent(s, claimId, reason, now = Date.now(), { retry = false } = {}) {
  const active = s.active;
  if (active?.id !== claimId || active.phase !== 'authorized') return false;
  const item = byId(s.queue, active.itemId);
  if (!retry) for (const member of active.selected) markHeld(s, item, member.name, reason, now);
  s.active = null;
  settleItem(s, item);
  return true;
}

export function holdClaim(s, claimId, reason, now = Date.now()) {
  const active = s.active;
  if (active?.id !== claimId) return false;
  if (active.phase === 'authorized') return finishSend(s, claimId, 'unknown', reason, now);
  const item = byId(s.queue, active.itemId);
  for (const name of active.names) markHeld(s, item, name, reason, now);
  s.active = null;
  settleItem(s, item);
  return true;
}

export function recoverClaim(s, now = Date.now()) {
  const active = s.active;
  if (!active) return false;
  if (active.phase === 'authorized') return finishSend(s, active.id, 'unknown', '전송 버튼 클릭 여부를 기록하기 전에 확장이 다시 시작되었습니다.', now);
  releasePreparing(s, active.groupId);
  return true;
}
