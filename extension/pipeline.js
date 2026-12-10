import * as engine from './engine.js';
import { change, clearEvidence, read } from './storage.js';
import { analysisKey, evidenceKey } from './visits.js';
import { classify, summarize } from './provider.js';
import { enrollmentLikes, focusDeliveryTab, originalTab, permalinkMatches, tabRequest } from './browser.js';

const activeJobs = new Set();
let deliveryInProgress = false;
let checking = false;
let again = false;
let timer;
let dispatch = null;
const reason = error => error?.message || '작업을 완료할 수 없습니다.';
const KEEPALIVE_MS = 20000;
const SEND_CLOSE_DELAY_MS = 2000;
async function whileWorking(fn) {
  // DOM search and sequential media requests can outlast the worker's idle timeout.
  const pulse = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), KEEPALIVE_MS);
  try { return await fn(); } finally { clearInterval(pulse); }
}

function analysisTarget(app, job) {
  if (job.providerVersion !== app.providerVersion) return null;
  const reel = app.reels.find(r => r.id === job.reelId);
  if (!reel) return null;
  const observation = job.historical
    ? reel.visits?.find(v => v.id !== reel.visitId && v.id === job.visitId && v.retryRequested)
    : reel.visitId === job.visitId && reel;
  if (!observation) return null;
  if (!job.groupId) return observation.summary ? null : observation;
  return observation.targets.includes(job.groupId) && app.groups.some(g => g.id === job.groupId && g.revision === job.revision)
    ? observation : null;
}

async function classifyObservation(job, input) {
  const result = await classify(input.key, input.ai, input.reel, input.group);
  if (!job.historical && result.match && !input.enrolled) {
    result.likes = await enrollmentLikes(job.reelId, input.reel.tabId);
  }
  await change(app => {
    const observation = analysisTarget(app, job);
    if (!observation) return;
    const reel = app.reels.find(r => r.id === job.reelId);
    if (job.historical) {
      // Restoring history must not undo a newer decision, cancellation or delivery.
      reel.decisions.push({ ...engine.groupDecision(input.group, result), visitId: job.visitId });
      observation.targets = observation.targets.filter(id => id !== job.groupId);
    } else if (engine.applyDecision(app, { ...result, ...job })) {
      reel.decisions.at(-1).visitId = job.visitId;
    }
    delete app.failures[analysisKey(job)];
  });
}

async function summarizeObservation(job, input, mediaKey) {
  if (!input.media) throw new Error('저장한 릴스 자료를 찾을 수 없습니다.');
  const { summary, ...facts } = await summarize(input.key, input.ai, input.media);
  const written = await change((app, write) => {
    const observation = analysisTarget(app, job);
    if (!observation) return false;
    observation.facts = facts;
    if (job.historical) observation.summary = summary;
    else engine.setSummary(app, observation.id, summary);
    // Erase raw media in the same write as the summary even if the worker stops before remove().
    write[mediaKey] = null;
    delete app.failures[analysisKey(job)];
    return true;
  });
  if (written) await clearEvidence(mediaKey);
}

async function perform(job) {
  const mediaKey = evidenceKey(job.reelId, job.visitId);
  const input = await read((app, data) => {
    const reel = analysisTarget(app, job);
    if (!reel) return null;
    return { key: data.providerKey, ai: { model: app.model, serviceTier: app.serviceTier }, reel,
      group: app.groups.find(g => g.id === job.groupId), media: data[mediaKey],
      enrolled: app.queue.some(q => q.reelId === job.reelId && q.groupId === job.groupId) };
  }, job.groupId ? ['providerKey'] : ['providerKey', mediaKey]);
  if (!input) return;
  if (job.groupId) return classifyObservation(job, input);
  return summarizeObservation(job, input, mediaKey);
}

async function analyze(job) {
  try { await whileWorking(() => perform(job)); }
  catch (error) {
    await change(app => {
      if (!analysisTarget(app, job)) return;
      const key = analysisKey(job);
      const attempt = (app.failures[key]?.attempt || 0) + 1;
      const retryAt = error.retryable !== false && attempt < 4 ? Date.now() + 30000 * 2 ** (attempt - 1) : null;
      app.failures[key] = { ...job, message: reason(error), attempt, retryAt };
      if (!job.groupId && !job.historical) engine.failSummary(app, job.reelId, reason(error));
    });
  }
}

function sameMembers(expected, actual) {
  return Array.isArray(actual) && expected.length === actual.length &&
    new Set(actual).size === actual.length && expected.every(name => actual.includes(name));
}

export async function authorize(message, sender) {
  const sending = dispatch;
  const invalid = { ok: false, error: '예약이 변경되었거나 원본 릴스가 다릅니다.' };
  if (!sending || sending.tabId !== sender.tab?.id || sending.claimId !== message.token ||
      !permalinkMatches(sender.url, message.reelId)) return invalid;
  await focusDeliveryTab(sending.tabId);
  return change(app => {
    const claim = app.active;
    if (dispatch !== sending || claim?.id !== message.token || claim.phase !== 'preparing' ||
        claim.reelId !== message.reelId) return invalid;
    const { names, resolved, held } = message;
    if (!Array.isArray(held) || !Array.isArray(resolved) || !sameMembers(resolved.map(p => p.name), names) ||
        !sameMembers(claim.names, [...names, ...held.map(p => p.name)])) {
      return { ok: false, error: '확인한 수신자 목록이 예약과 일치하지 않습니다.' };
    }
    const allowed = engine.authorizeSend(app, claim.id, { resolved, held }, app.settings.globalMinMinutes).map(p => p.name);
    if (!allowed.length || !sameMembers(allowed, names)) {
      // We haven't granted the DOM permission to click. Queue the permitted subset afresh.
      engine.releaseUnsent(app, claim.id, '', Date.now(), { retry: true });
      return { ok: false, error: '이미 처리된 수신자를 제외하고 예약을 다시 확인합니다.', allowed };
    }
    return { ok: true };
  });
}

async function sendFromTab(tabId, claim) {
  dispatch = { tabId, claimId: claim.id };
  let reply;
  try {
    reply = await tabRequest(tabId, {
      type: 'delivery.send', token: claim.id, reelId: claim.reelId, names: claim.names
    }, 45000 + 3000 * claim.names.length);
    await change(app => {
      if (app.active?.id !== claim.id) return;
      if (app.active.phase === 'authorized') {
        if (reply?.ok && reply.status === 'held') {
          engine.releaseUnsent(app, claim.id, reply.reason || '전송 버튼을 누르기 전에 중단했습니다.');
          return;
        }
        const sent = reply?.ok && reply.status === 'sent' && sameMembers(app.active.selected.map(p => p.name), reply.names);
        engine.finishSend(app, claim.id, sent ? 'sent' : 'unknown', reply?.reason ||
          (sent ? '개별 전송 버튼을 눌렀습니다.' : '전송 버튼의 클릭 여부를 확인할 수 없습니다.'));
      } else if (reply?.ok && reply.status === 'held' && Array.isArray(reply.held) && reply.held.length) {
        engine.authorizeSend(app, claim.id, { resolved: [], held: reply.held }, app.settings.globalMinMinutes);
      } else engine.holdClaim(app, claim.id, reply?.reason || '공유창에서 수신자를 확인할 수 없습니다.');
    });
  } finally {
    dispatch = null;
    // Let Instagram finish its request even if the reply channel closed during the click.
    if (!(reply?.ok && reply.status === 'held')) await new Promise(resolve => setTimeout(resolve, SEND_CLOSE_DELAY_MS));
  }
}

async function deliver() {
  const claim = await change(app => engine.claimNext(app, app.settings.globalMinMinutes));
  if (!claim) return;
  try {
    await originalTab(claim.reelId, tabId => sendFromTab(tabId, claim), { forDelivery: true });
  } catch (error) {
    // holdClaim records unknown if permission to click had already been durably granted.
    await change(app => engine.holdClaim(app, claim.id, reason(error)));
  }
}

function startWork(fn, done) {
  void fn().catch(() => console.error('릴스 작업 저장 실패')).finally(() => { done(); wake(); });
}

function* analysisJobs(app) {
  const groups = new Map(app.groups.map(group => [group.id, group]));
  for (const reel of app.reels) {
    const retries = (reel.visits ?? []).filter(visit => visit.retryRequested && visit.id !== reel.visitId);
    for (const observation of [reel, ...retries]) {
      const historical = observation !== reel;
      const job = { reelId: reel.id, visitId: historical ? observation.id : reel.visitId, historical };
      if (!observation.summary) {
        yield job;
        continue;
      }
      for (const groupId of observation.targets) {
        const group = groups.get(groupId);
        if (group) yield { ...job, groupId, revision: group.revision };
      }
    }
  }
}

async function inspect() {
  const now = Date.now();
  const plan = await read(app => {
    let due = engine.nextSendAt(app, app.settings.globalMinMinutes, now);
    const send = !deliveryInProgress && due !== null && due <= now;
    if (send) due = null;
    const jobs = [];
    for (const job of analysisJobs(app)) {
      const key = analysisKey(job);
      if (activeJobs.has(key)) continue;
      const failure = app.failures[key];
      if (failure && (failure.retryAt === null || failure.retryAt > now)) {
        if (failure.retryAt !== null) due = Math.min(due ?? Infinity, failure.retryAt);
      } else if (jobs.length + activeJobs.size < 3) jobs.push({ ...job, providerVersion: app.providerVersion });
    }
    return { jobs, send, due };
  });
  if (plan.send && !deliveryInProgress) {
    deliveryInProgress = true;
    startWork(() => whileWorking(deliver), () => { deliveryInProgress = false; });
  }
  for (const job of plan.jobs) {
    const key = analysisKey(job);
    activeJobs.add(key);
    startWork(() => analyze(job), () => activeJobs.delete(key));
  }
  clearTimeout(timer);
  if (plan.due != null && plan.due > now) {
    timer = setTimeout(wake, Math.min(2147483647, Math.max(1, plan.due - Date.now())));
    await chrome.alarms.create('queue-due', { when: plan.due });
  }
}

export function wake() {
  if (checking) { again = true; return; }
  checking = true;
  void (async () => {
    do { again = false; await inspect(); } while (again);
  })().catch(() => console.error('릴스 작업 확인 실패')).finally(() => { checking = false; });
}
