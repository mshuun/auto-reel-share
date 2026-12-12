import * as engine from './engine.js';
import { change, clearEvidence, read, StorageError } from './storage.js';
import { analyzeBatch, planAnalysis } from './analysis.js';
import { focusDeliveryTab, originalTab, permalinkMatches, tabRequest } from './browser.js';

const activeJobs = new Set();
const pendingResults = new Set();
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

// Only replay completed results, never requests, claims or permission to click.
// Each transition checks the latest job or claim before committing.
async function saveResult(apply, mediaKey) {
  const commit = async () => {
    const written = await change(apply);
    // The summary write already replaced the media with null.
    if (written && mediaKey) await clearEvidence(mediaKey).catch(() => {});
  };
  try { await commit(); }
  catch (error) {
    if (!(error instanceof StorageError)) throw error;
    pendingResults.add(commit);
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
    const completedAt = Date.now();
    await saveResult(app => {
      if (app.active?.id !== claim.id) return;
      if (app.active.phase === 'authorized') {
        if (reply?.ok && reply.status === 'held') {
          engine.releaseUnsent(app, claim.id, reply.reason || '전송 버튼을 누르기 전에 중단했습니다.');
          return;
        }
        const sent = reply?.ok && reply.status === 'sent' && sameMembers(app.active.selected.map(p => p.name), reply.names);
        engine.finishSend(app, claim.id, sent ? 'sent' : 'unknown', reply?.reason ||
          (sent ? '개별 전송 버튼을 눌렀습니다.' : '전송 버튼의 클릭 여부를 확인할 수 없습니다.'), completedAt);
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
    await saveResult(app => engine.holdClaim(app, claim.id, reason(error)));
  }
}

async function startWork(fn, done) {
  try { await fn(); }
  catch {
    // A failed claim must wait for the recovery alarm instead of spinning on the same item.
    console.error('릴스 작업 저장 실패');
    return;
  } finally { done(); }
  wake();
}

async function inspect() {
  for (const commit of pendingResults) {
    await commit();
    pendingResults.delete(commit);
  }
  const now = Date.now();
  const plan = await read(app => {
    let due = engine.nextSendAt(app, app.settings.globalMinMinutes, now);
    const send = !deliveryInProgress && due !== null && due <= now;
    if (send) due = null;
    const analysis = planAnalysis(app, activeJobs, now);
    if (analysis.due != null) due = Math.min(due ?? Infinity, analysis.due);
    return { batches: analysis.batches, send, due };
  });
  if (pendingResults.size) { again = true; return; }
  if (plan.send && !deliveryInProgress) {
    deliveryInProgress = true;
    startWork(() => whileWorking(deliver), () => { deliveryInProgress = false; });
  }
  for (const { key, jobs } of plan.batches) {
    activeJobs.add(key);
    startWork(() => whileWorking(() => analyzeBatch(jobs, saveResult)), () => activeJobs.delete(key));
  }
  clearTimeout(timer);
  if (plan.due != null && plan.due > now) {
    timer = setTimeout(wake, Math.min(2147483647, Math.max(1, plan.due - Date.now())));
    timer.unref?.();
    await chrome.alarms.create('queue-due', { when: plan.due });
  }
}

export function wake() {
  if (checking) { again = true; return; }
  checking = true;
  void inspect().catch(() => console.error('릴스 작업 확인 실패')).finally(() => {
    checking = false;
    if (again) { again = false; wake(); }
  });
}
