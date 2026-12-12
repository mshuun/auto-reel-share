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
    type, groupId: item.groupId, groupName: byId(s.groups, item.groupId)?.name ?? '', at, reason, visitId: item.visitId,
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

export function upsertGroup(s, input, now = Date.now(), feedback) {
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
    requireApproval: merged.requireApproval ?? false, minScore: merged.minScore ?? 0,
    feedback: feedback ?? old?.feedback ?? [],
    minMinutes, maxMinutes, revision: old?.revision ?? 1, editVersion: (old?.editVersion ?? 0) + 1,
    nextAt: old?.nextAt ?? 0, lastSentAt: old?.lastSentAt ?? null,
  };
  if (!group.name || !group.members.length || !group.interest) throw new Error('그룹 이름, 관심사와 수신자를 입력하세요.');
  if (maxMinutes < minMinutes) throw new Error('최대 간격은 최소 간격 이상이어야 합니다.');
  if (typeof group.requireApproval !== 'boolean' || !Number.isInteger(group.minScore) || group.minScore < 0 || group.minScore > 100) {
    throw new Error('전송 방식과 최소 적합도 점수(0~100)를 확인하세요.');
  }
  if (!['strict', 'normal', 'broad'].includes(group.strictness) || !['fifo', 'fit', 'likes'].includes(group.priority)) {
    throw new Error('그룹 분류 기준이나 우선순위를 확인하세요.');
  }
  if (!old) {
    s.groups.push(group);
    return group;
  }
  const rulesChanged = old.interest !== group.interest || old.strictness !== group.strictness ||
    old.bannedTopics.length !== group.bannedTopics.length || old.bannedTopics.some(topic => !group.bannedTopics.includes(topic)) ||
    JSON.stringify(old.feedback ?? []) !== JSON.stringify(group.feedback);
  const membersChanged = JSON.stringify(old.members) !== JSON.stringify(group.members);
  const approvalChanged = Boolean(old.requireApproval) !== group.requireApproval || (old.minScore ?? 0) !== group.minScore;
  if (rulesChanged) group.revision++;
  if (old.lastSentAt !== null && (old.minMinutes !== minMinutes || old.maxMinutes !== maxMinutes)) {
    const delay = Math.max(minMinutes, Math.min(maxMinutes, (old.nextAt - old.lastSentAt) / MINUTE));
    group.nextAt = old.lastSentAt + delay * MINUTE;
  }
  s.groups[s.groups.indexOf(old)] = group;
  releasePreparing(s, id);
  for (const item of s.queue.filter(entry => entry.groupId === id)) {
    if (membersChanged || approvalChanged || rulesChanged) invalidateApproval(item);
    if (!rulesChanged && item.status !== 'review' && item.score < group.minScore) {
      addEvent(s, item, 'excluded', '최소 적합도 ' + group.minScore + '점 미만으로 제외했습니다.', now);
      dropItem(s, item);
      continue;
    }
    if (membersChanged || approvalChanged) {
      reconcileRecipients(s, item, now);
      if (!byId(s.queue, item.id)) continue;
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

export function groupDecision(group, result, now = Date.now(), { testOnly = false } = {}) {
  if (typeof result.match !== 'boolean' || typeof result.banned !== 'boolean' || !Number.isFinite(result.score) ||
      !String(result.reason ?? '').trim()) throw new Error('AI 분류 결과가 불완전합니다.');
  const score = Math.max(0, Math.min(100, result.score));
  const below = result.match && !result.banned && score < (group.minScore ?? 0);
  const match = result.match && !result.banned && !below;
  return {
    groupId: group.id, groupName: group.name, revision: group.revision, match, banned: result.banned,
    score, reason: below ? '최소 적합도 ' + group.minScore + '점 미만입니다. ' + result.reason : String(result.reason), at: now,
    ...(testOnly && { testOnly: true, previewNames: match ? [...group.members] : [] }),
  };
}

export function applyDecision(s, result, now = Date.now()) {
  const { reelId, groupId, revision } = result;
  const reel = byId(s.reels, reelId);
  const group = byId(s.groups, groupId);
  if (!reel?.summary || group?.revision !== revision || !reel.targets.includes(groupId)) return false;
  const decision = groupDecision(group, result, now, { testOnly: reel.testOnly });
  reel.decisions.push(decision);
  reel.targets = reel.targets.filter(id => id !== groupId);
  if (reel.testOnly) {
    if (reel.sourceId) decision.previewNames = decision.previewNames.filter(name => !recorded(s, reel.sourceId, name));
    updateProgress(reel);
    return true;
  }
  const item = s.queue.find(entry => entry.reelId === reelId && entry.groupId === groupId);
  if (item && !decision.match) {
    addEvent(s, item, 'excluded', decision.reason, now);
    dropItem(s, item);
  } else if (item) {
    invalidateApproval(item);
    item.visitId = reel.visitId;
    item.score = decision.score;
    item.revision = revision;
    settleItem(s, item);
  } else if (decision.match) {
    const likes = Object.hasOwn(result, 'likes') ? result.likes : reel.likes;
    const reservation = {
      id: nextId(s, 'item'), reelId, groupId, revision, score: decision.score, visitId: reel.visitId, approvalVersion: 1,
      likes: normalizeLikes(likes),
      addedAt: now, held: [], status: 'ready',
    };
    s.queue.push(reservation);
    // Another group may have finished while this classification was in flight.
    reconcileRecipients(s, reservation, now);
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
  for (const member of item.held) rememberAccount(item, member);
  item.held = [];
  invalidateApproval(item);
  settleItem(s, item);
  return true;
}

function invalidateApproval(item) {
  item.approvalVersion = (item.approvalVersion ?? 0) + 1;
  delete item.approved;
}

export function approveItem(s, itemId, approvalVersion, now = Date.now()) {
  const item = byId(s.queue, itemId);
  if (item?.status !== 'approval' || !Number.isInteger(approvalVersion) || item.approvalVersion !== approvalVersion) return false;
  const group = byId(s.groups, item.groupId);
  if (!group?.requireApproval || item.revision !== group.revision || item.score < group.minScore) return false;
  item.approved = true;
  addEvent(s, item, 'approved', '예약 전송을 승인했습니다.', now);
  settleItem(s, item);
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

function paused(s) {
  return s.settings?.deliveryPaused || s.settings?.testMode;
}

export function refreshDeliverySettings(s) {
  if (s.settings?.testMode && s.active?.phase === 'authorized') {
    throw new Error('이미 전송을 시작했습니다. 전송 결과가 반영되면 테스트 모드를 켜세요.');
  }
  if (paused(s) && s.active?.phase === 'preparing') releasePreparing(s, s.active.groupId);
}

function afterQuietHours(settings, at) {
  const { quietStart, quietEnd } = settings ?? {};
  if (!quietStart || !quietEnd || quietStart === quietEnd) return at;
  const date = new Date(at);
  const current = date.getHours() * 60 + date.getMinutes();
  const toMinutes = text => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
  const start = toMinutes(quietStart);
  const end = toMinutes(quietEnd);
  const overnight = start > end;
  if (overnight ? current < start && current >= end : current < start || current >= end) return at;
  if (overnight && current >= start) date.setDate(date.getDate() + 1);
  const until = date.setHours(Math.floor(end / 60), end % 60, 0, 0);
  // On the second occurrence of a repeated hour, setHours chooses the earlier occurrence.
  return until > at ? until : (Math.floor(at / MINUTE) + end - current) * MINUTE;
}

function dailyLimitCheck(s, now) {
  const limit = s.settings?.dailyLimit;
  if (!limit) return () => false;
  const today = new Date(now).setHours(0, 0, 0, 0);
  const tomorrow = new Date(now).setHours(24, 0, 0, 0);
  const counts = new Map();
  const accounts = new Map();
  const aliases = new Map();
  for (const d of s.deliveries) {
    if (d.at < today || d.at >= tomorrow || !['sent', 'unknown'].includes(d.priorStatus || d.status)) continue;
    const name = key(d.name);
    // A skipped alias identifies the same person but does not consume another slot.
    if (d.status !== 'skipped') counts.set(name, (counts.get(name) ?? 0) + 1);
    if (!d.identity) continue;
    const id = d.identity.toLowerCase();
    if (!accounts.has(name)) accounts.set(name, new Set());
    if (!aliases.has(id)) aliases.set(id, new Set());
    accounts.get(name).add(id);
    aliases.get(id).add(name);
  }
  return (name, identity) => {
    const ids = new Set(accounts.get(key(name)));
    if (identity) ids.add(identity.toLowerCase());
    const labels = new Set([key(name)]);
    for (const id of ids) for (const alias of aliases.get(id) ?? []) labels.add(alias);
    let count = 0;
    for (const label of labels) count += counts.get(label) ?? 0;
    return count >= limit;
  };
}

function rememberAccount(item, { name, identity }) {
  if (!identity || item.deferred?.some(d => d.name === name)) return;
  (item.deferred ??= []).push({ name, identity });
}

export function recipientPlan(s, item, now = Date.now()) {
  const pending = [];
  const deferred = [];
  const atLimit = dailyLimitCheck(s, now);
  for (const name of remainingNames(s, item)) {
    if (item.held.some(h => key(h.name) === key(name))) continue;
    const identity = item.deferred?.find(d => d.name === name)?.identity;
    if (atLimit(name, identity)) deferred.push(name);
    else pending.push(name);
  }
  return { pending, deferred };
}

function withinRules(s, group, item) {
  return item.revision === group.revision && (!group.requireApproval || item.approved) &&
    !(item.score < group.minScore) && !byId(s.reels, item.reelId)?.testOnly;
}

function earliestSend(s, group, globalMinutes, now) {
  const globallyDue = s.lastSentAt === null ? 0 : s.lastSentAt + minutes(globalMinutes) * MINUTE;
  return afterQuietHours(s.settings, Math.max(now, group.nextAt, globallyDue));
}

export function groupSendAt(s, group, globalMinutes = 0, now = Date.now()) {
  if (paused(s)) return null;
  const due = earliestSend(s, group, globalMinutes, now);
  let deferred = false;
  for (const item of s.queue) {
    if (item.status !== 'ready' || item.groupId !== group.id || !withinRules(s, group, item)) continue;
    if (!s.settings?.dailyLimit) return due;
    const plan = recipientPlan(s, item, due);
    if (plan.pending.length || !plan.deferred.length) return due;
    deferred = true;
  }
  return deferred ? afterQuietHours(s.settings, new Date(due).setHours(24, 0, 0, 0)) : null;
}

export function nextSendAt(s, globalMinutes = 0, now = Date.now()) {
  if (s.active) return null;
  const times = s.groups.map(group => groupSendAt(s, group, globalMinutes, now)).filter(at => at !== null);
  return times.length ? Math.min(...times) : null;
}

function recorded(s, reelId, name, identity) {
  return s.deliveries.find(d => d.reelId === reelId && ['sent', 'unknown'].includes(d.priorStatus || d.status) &&
    (key(name) === key(d.name) || sameAccount(identity, d.identity)));
}

function log(s, item, { name, identity }, status, reason, at, priorStatus) {
  s.deliveries.push({
    reelId: item.reelId, groupId: item.groupId, groupName: byId(s.groups, item.groupId)?.name ?? '',
    visitId: item.visitId, revision: item.revision,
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
  if (item.deferred) item.deferred = item.deferred.filter(d => remaining.includes(d.name));
  if (!remaining.length) {
    // Withdraw a queued recheck too, so an in-flight answer cannot recreate a satisfied reservation.
    const reel = byId(s.reels, item.reelId);
    reel.targets = reel.targets.filter(groupId => groupId !== item.groupId);
    dropItem(s, item);
    updateProgress(reel);
  } else if (!preserveReview || item.status !== 'review') {
    const allHeld = remaining.every(name => item.held.some(h => key(name) === key(h.name)));
    const needsApproval = byId(s.groups, item.groupId).requireApproval && !item.approved;
    item.status = allHeld ? 'held' : needsApproval ? 'approval' : 'ready';
  }
}

function reconcileRecipients(s, item, now) {
  const group = byId(s.groups, item.groupId);
  for (const name of group.members) {
    const identity = item.held.find(h => key(h.name) === key(name))?.identity ??
      item.deferred?.find(d => d.name === name)?.identity;
    const previous = recorded(s, item.reelId, name, identity);
    if (previous) skip(s, item, { name, identity }, previous, now);
  }
  settleItem(s, item, true);
}

export function claimNext(s, globalMinutes = 0, now = Date.now()) {
  if (s.active || paused(s)) return null;
  const due = s.groups.filter(group => earliestSend(s, group, globalMinutes, now) <= now)
    .sort((a, b) => a.nextAt - b.nextAt || (a.lastSentAt ?? -1) - (b.lastSentAt ?? -1));
  for (const group of due) {
    for (const item of orderedItems(s, group.id)) {
      if (item.status !== 'ready' || !withinRules(s, group, item)) continue;
      reconcileRecipients(s, item, now);
      if (!byId(s.queue, item.id) || item.status !== 'ready') continue;
      const { pending } = recipientPlan(s, item, now);
      if (!pending.length) continue;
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
  if (!group || !item || paused(s) || !withinRules(s, group, item) || earliestSend(s, group, globalMinutes, now) > now) {
    releasePreparing(s, active.groupId);
    return [];
  }
  const selected = [];
  const atLimit = dailyLimitCheck(s, now);
  for (const name of active.names) {
    const matches = (result.resolved ?? []).filter(member => key(member.name) === key(name));
    const hold = (result.held ?? []).find(member => key(member.name) === key(name));
    if (hold || matches.length !== 1) {
      markHeld(s, item, name, hold?.reason || '공유창에서 수신자를 한 명으로 특정할 수 없습니다.', now);
      continue;
    }
    const identity = matches[0].identity || '';
    const expected = item.deferred?.find(d => d.name === name)?.identity;
    if (expected && !sameAccount(identity, expected)) {
      markHeld(s, item, name, '이전에 확인한 수신자 계정과 일치하는지 확인할 수 없습니다.', now, expected);
      continue;
    }
    const member = { name, identity };
    const previous = recorded(s, item.reelId, name, identity);
    if (previous) skip(s, item, member, previous, now);
    else if (atLimit(name, identity)) {
      // An alias may only become identifiable here. Remember it so a fresh claim waits until reset.
      rememberAccount(item, member);
    } else if (selected.some(other => sameAccount(other.identity, identity))) {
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
  for (const member of active.selected) {
    if (retry) rememberAccount(item, member);
    else markHeld(s, item, member.name, reason, now, member.identity);
  }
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
