import { recordReel } from './engine.js';

export const evidenceKey = (reelId, visitId) => 'evidence:' + reelId + (visitId && visitId !== 'original' ? ':' + visitId : '');
export const analysisKey = job => JSON.stringify([job.reelId, job.visitId ?? null, job.groupId ?? null, job.revision ?? null]);

function bindOriginalAnalysis(app, reel, original) {
  let changed = false;
  for (const decision of reel.decisions) {
    if (decision.visitId == null) {
      decision.visitId = original.id;
      changed = true;
    }
  }
  for (const [key, failure] of Object.entries(app.failures)) {
    if (failure.reelId !== reel.id || failure.visitId != null) continue;
    delete app.failures[key];
    if (reel.visitId === original.id) {
      failure.visitId = original.id;
      app.failures[analysisKey(failure)] ??= failure;
    } else if (original.status === 'error' && failure.groupId) {
      original.targets ??= [];
      if (!original.targets.includes(failure.groupId)) original.targets.push(failure.groupId);
    }
    changed = true;
  }
  return changed;
}

function createOriginalVisit(reel) {
  reel.visitId = 'original';
  return { id: reel.visitId, watchedAt: reel.watchedAt, likes: reel.likes, notes: reel.notes || [],
    status: reel.status, summary: reel.summary, error: reel.error,
    groupIds: [...new Set([...reel.targets, ...reel.decisions.map(d => d.groupId)])] };
}

export function migrateAnalysisHistory(app) {
  let changed = false;
  for (const reel of app.reels) {
    if (!reel.visits) {
      // Assign the ID before scheduling any in-flight analysis for a pre-visit record.
      reel.visits = [createOriginalVisit(reel)];
      changed = true;
    }
    const original = reel.visits.find(visit => visit.id === 'original');
    if (original && bindOriginalAnalysis(app, reel, original)) changed = true;
  }
  return changed;
}

export function visitFailures(app, reelId, visitId) {
  return Object.values(app.failures).filter(f => f.reelId === reelId && f.visitId === visitId);
}

export function clearFailures(app, matches) {
  for (const [key, failure] of Object.entries(app.failures)) {
    if (matches(failure)) delete app.failures[key];
  }
}

export function failureDisplay(failures) {
  if (!failures.length) return {};
  const terminal = failures.some(f => f.retryAt == null);
  return {
    status: terminal ? 'error' : 'retryWait',
    error: [...new Set(failures.map(f => f.message))].join(' · '),
    retryAt: terminal ? null : Math.min(...failures.map(f => f.retryAt))
  };
}

export function retryAnalysis(app, reelId, visitId) {
  const reel = app.reels.find(r => r.id === reelId);
  if (!reel) throw new Error('시청 기록을 찾을 수 없습니다.');
  if (visitId == null && reel.visits?.length > 1) throw new Error('다시 시도할 시청 기록을 선택하세요.');
  const id = visitId === 'original' && reel.visitId == null ? reel.visitId : visitId ?? reel.visitId;
  const historical = id !== reel.visitId;
  const visit = historical ? reel.visits?.find(v => v.id === id) : reel;
  const failures = visitFailures(app, reelId, id);
  if (!visit || (!visit.error && !failures.length)) throw new Error('다시 시도할 분석 오류가 없습니다.');
  if (historical) {
    // Older failed visits did not retain their remaining groups or classification facts.
    visit.targets ??= (visit.groupIds ?? []).filter(groupId =>
      !reel.decisions.some(d => d.visitId === id && d.groupId === groupId));
    if (visit.summary) visit.facts ??= { evidence: visit.summary };
    visit.retryRequested = true;
  }
  visit.status = visit.summary ? 'classifying' : 'pending';
  visit.error = '';
  clearFailures(app, failure => failure.reelId === reelId && failure.visitId === id);
}

function advanceHistorical(app, reel) {
  for (const visit of reel.visits) {
    if (!visit.retryRequested) continue;
    visit.targets = visit.targets.filter(id => app.groups.some(g => g.id === id));
    if (visit.summary && !visit.targets.length) {
      delete visit.targets;
      delete visit.facts;
      delete visit.retryRequested;
      visit.status = 'done';
      visit.error = '';
      delete visit.retryAt;
    } else {
      Object.assign(visit, { status: visit.summary ? 'classifying' : 'pending', error: '', retryAt: null },
        failureDisplay(visitFailures(app, reel.id, visit.id)));
    }
  }
}

export function recordVisit(app, snapshot, visitId, tabId) {
  const previous = app.reels.find(r => r.id === snapshot.id);
  const reel = previous || recordReel(app, snapshot);
  if (!reel.visits) {
    reel.visits = [];
    if (previous) {
      const original = createOriginalVisit(reel);
      reel.visits.push(original);
      bindOriginalAnalysis(app, reel, original);
    }
  }
  const visit = {
    id: visitId, watchedAt: snapshot.watchedAt, likes: snapshot.likes, notes: snapshot.notes,
    status: 'waiting', summary: '', error: '', tabId, groupIds: app.groups.map(g => g.id)
  };
  reel.visits.push(visit);
  return evidenceKey(reel.id, visitId);
}

// Repeated watches keep independent evidence. Complete the preceding observation before
// classifying the next one, while the delivery ledger remains keyed to the canonical reel.
export function advanceVisits(app) {
  for (const reel of app.reels) {
    if (!reel.visits) continue;
    advanceHistorical(app, reel);
    const current = reel.visits.find(v => v.id === reel.visitId);
    const failures = visitFailures(app, reel.id, reel.visitId);
    if (current) Object.assign(current, { status: reel.status, summary: reel.summary, error: reel.error, retryAt: null },
      failureDisplay(failures));
    const waiting = reel.visits.find(v => v.status === 'waiting');
    if (!waiting) continue;
    if (current && reel.status !== 'done') {
      const terminal = failures.filter(f => f.retryAt === null);
      const stalled = reel.summary ? reel.targets.every(id => terminal.some(f => f.groupId === id)) : terminal.some(f => !f.groupId);
      if (!stalled) continue;
    }
    const active = app.active?.reelId === reel.id ? app.active : null;
    if (active?.phase === 'authorized') continue;
    if (current && reel.status !== 'done') {
      current.targets = [...reel.targets];
      if (reel.facts) current.facts = reel.facts;
    }
    if (active) app.active = null;
    const queued = app.queue.filter(q => q.reelId === reel.id);
    const groupIds = new Set([...waiting.groupIds, ...queued.map(q => q.groupId)]);
    // A delayed visit captured before a cancellation must not recreate that reservation.
    for (const event of reel.events) {
      if (event.type === 'deleted' && event.at >= waiting.watchedAt) groupIds.delete(event.groupId);
    }
    for (const item of queued) item.status = 'review';
    clearFailures(app, failure => failure.reelId === reel.id && failure.visitId === reel.visitId);
    Object.assign(reel, { visitId: waiting.id, watchedAt: waiting.watchedAt, tabId: waiting.tabId,
      likes: waiting.likes, notes: waiting.notes, status: 'pending', summary: '', error: '',
      facts: null, targets: app.groups.filter(g => groupIds.has(g.id)).map(g => g.id) });
    waiting.status = 'pending';
  }
}
