import * as engine from './engine.js';
import { GROUP_BATCH_SIZE, groupSignature, needsReview, selectAI } from './ai-config.js';
import { classifyGroups, digest, summarize, transcribe } from './provider.js';
import { change, read, StorageError } from './storage.js';
import { reserve, settle } from './usage.js';
import { analysisKey, evidenceKey } from './visits.js';
import { enrollmentLikes } from './browser.js';

// Increment on a prompt or output contract change. Likes, tab and watch time are not AI inputs.
const PROMPT_VERSION = 1;

// The planner will revisit valid jobs after a throttle or a concurrent edit.
class DeferredRequest extends Error {}

function target(app, job) {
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

// A visit owns one slot even when its groups are split into several bounded requests.
export function planAnalysis(app, active, now) {
  const batches = [];
  let due = null;
  if (app.providerBlocked) return { batches, due };
  const groups = new Map(app.groups.map(group => [group.id, group]));
  const limit = app.throttleUntil > now ? 0 : 3;
  if (!limit) return { batches, due: app.throttleUntil };
  function ready(job) {
    const failure = app.failures[analysisKey(job)];
    if (!failure) return true;
    if (failure.retryAt == null) return false;
    if (failure.retryAt <= now) return true;
    due = Math.min(due ?? Infinity, failure.retryAt);
    return false;
  }
  for (const reel of app.reels) {
    if (batches.length + active.size >= limit) break;
    const retries = (reel.visits ?? []).filter(v => v.retryRequested && v.id !== reel.visitId);
    for (const observation of [reel, ...retries]) {
      if (batches.length + active.size >= limit) break;
      const historical = observation !== reel;
      const base = { reelId: reel.id, visitId: historical ? observation.id : reel.visitId,
        historical, providerVersion: app.providerVersion };
      const key = analysisKey(base);
      if (active.has(key)) continue;
      if (!observation.summary) {
        if (ready(base)) batches.push({ key, jobs: [base] });
        continue;
      }
      const jobs = [];
      const unique = new Set();
      for (const groupId of observation.targets) {
        const group = groups.get(groupId);
        if (!group) continue;
        const job = { ...base, groupId, revision: group.revision };
        if (!ready(job)) continue;
        const signature = groupSignature(group);
        if (unique.size >= GROUP_BATCH_SIZE && !unique.has(signature)) continue;
        unique.add(signature);
        jobs.push(job);
      }
      if (jobs.length) batches.push({ key, jobs });
    }
  }
  return { batches, due };
}

function failedAttempts(app, job, review) {
  const failure = app.failures[analysisKey(job)];
  return Boolean(failure?.review) === review ? failure?.attempt ?? 0 : 0;
}

function recordFailure(app, job, error, now, review = false) {
  if (error instanceof DeferredRequest || !target(app, job)) return;
  // A user may already have resumed the provider since settlement.
  if (error.code === 'quota' && !app.providerBlocked) return;
  const key = analysisKey(job);
  const attempt = failedAttempts(app, job, review) + (error.code === 'budget' ? 0 : 1);
  const message = error.message || '분석을 완료하지 못했습니다.';
  const retryAt = error.retryAt ?? (error.retryable !== false && attempt < 4 ? now + 30000 * 2 ** (attempt - 1) : null);
  app.failures[key] = { ...job, message, attempt, retryAt, review, code: error.code ?? '' };
  if (error.code === 'rate') app.throttleUntil = Math.max(app.throttleUntil || 0, retryAt || now + 30000);
  if (!job.groupId && !job.historical) engine.failSummary(app, job.reelId, message);
}

function client(input, jobs, saveResult, review = false) {
  return {
    ...(review ? input.review : input.ai), runId: input.reel.runId,
    reserve: request => change(app => {
      // A new rate limit or rule change may arrive after planning, especially
      // between the initial classification and a follow-up review.
      if (app.providerBlocked || app.throttleUntil > Date.now() ||
          !jobs.every(job => target(app, job))) throw new DeferredRequest();
      const retry = jobs.some(job => failedAttempts(app, job, review) > 0);
      return reserve(app, { ...request, retry });
    }),
    settle: (token, result) => {
      const at = Date.now();
      return saveResult(app => {
        if (!settle(app, token, result, at)) return;
        // Limits survive group, model and speed edits, but not a change of API key.
        if (result.status !== 429 || input.keyVersion !== app.providerKeyVersion) return;
        if (result.quotaMessage) app.providerBlocked = result.quotaMessage;
        else app.throttleUntil = Math.max(app.throttleUntil || 0, at + 30000);
      });
    }
  };
}

async function summarizeVisit(job, input, mediaKey, saveResult) {
  const media = input.media;
  if (!media) throw Object.assign(new Error('저장한 릴스 자료를 찾을 수 없습니다.'), { retryable: false });
  const audioHash = media.audio ? await digest(media.audio.data) : media.audioHash;
  const mediaHash = await digest([PROMPT_VERSION, input.ai.model, media.caption, media.comments, media.frames, audioHash]);
  const previous = input.reel.previousAnalysis;
  const reused = previous?.mediaHash === mediaHash;
  const ai = client(input, [job], saveResult);
  if (!reused && media.audio) {
    // Captions, comments or frames can change while the exact same audio is replayed.
    const transcript = previous?.facts?.audioHash === audioHash && typeof previous.facts.transcript === 'string'
      ? previous.facts.transcript : await transcribe(input.key, media.audio, ai);
    // Persist the transcript and discard the audio before starting a separately billable summary.
    await saveResult((app, write) => {
      const observation = target(app, job);
      if (!observation) return;
      write[mediaKey] = { ...media, audio: null, audioHash, transcript };
      delete app.failures[analysisKey(job)];
      Object.assign(observation, { status: 'pending', error: '' });
    });
    return;
  }
  const { summary, ...facts } = reused
    ? { ...previous.facts, summary: previous.summary }
    : await summarize(input.key, ai, media);
  await saveResult((app, write) => {
    const observation = target(app, job);
    if (!observation) return false;
    if (audioHash) {
      facts.audioHash = audioHash;
      facts.transcript ??= media.transcript ?? '';
    }
    observation.facts = facts;
    observation.mediaHash = mediaHash;
    delete observation.previousAnalysis;
    if (job.historical) observation.summary = summary;
    else engine.setSummary(app, observation.id, summary);
    write[mediaKey] = null;
    delete app.failures[analysisKey(job)];
    return true;
  }, mediaKey);
}

function cacheDecision(observation, hash, result) {
  const cache = observation.matchCache ??= {};
  cache[hash] = result;
  for (const oldest of Object.keys(cache).slice(0, -100)) delete cache[oldest];
}

async function classifyVisit(input, saveResult) {
  const entries = new Map();
  for (const pair of input.pairs) {
    const signature = groupSignature(pair.group);
    if (!entries.has(signature)) entries.set(signature, { signature, group: pair.group, jobs: [] });
    entries.get(signature).jobs.push(pair.job);
  }
  const unique = [...entries.values()];
  const { reel, ai } = input;
  const source = await digest([PROMPT_VERSION, ai.model, ai.autoModel, reel.mediaHash, reel.summary, reel.facts]);
  await Promise.all(unique.map(async entry => {
    entry.hash = await digest([source, entry.signature]);
    const cached = reel.matchCache?.[entry.hash];
    if (cached?.reviewPending) entry.reviewPending = true;
    else entry.result = cached;
  }));
  async function classify(entries, review) {
    if (!entries.length) return;
    const config = client(input, entries.flatMap(e => e.jobs), saveResult, review);
    try {
      const results = await classifyGroups(input.key, config, reel, entries.map(e => e.group));
      entries.forEach((entry, index) => {
        entry.result = results[index];
        if (!entry.result) entry.error = new Error('그룹 판정이 누락되었거나 중복되었습니다.');
        else if (review && needsReview(entry.result)) {
          entry.result = { ...entry.result, match: false, reason: '재검토 후에도 근거가 불확실해 제외했습니다. ' + entry.result.reason };
        }
      });
    } catch (error) {
      if (error instanceof StorageError) throw error;
      for (const entry of entries) entry.error = error;
    }
  }
  const fresh = unique.filter(e => !e.result);
  await classify(fresh.filter(e => !e.reviewPending), false);
  if (ai.autoModel) {
    for (const entry of fresh) if (needsReview(entry.result)) entry.reviewPending = true;
    const pending = fresh.filter(e => e.reviewPending);
    // Do not launch a follow-up while a first-pass rejection is being persisted.
    if (fresh.some(e => ['quota', 'rate'].includes(e.error?.code))) {
      for (const entry of pending) entry.error = new DeferredRequest();
    } else await classify(pending, true);
  }

  const needsLikes = !reel.testOnly && unique.some(e => !e.error && e.result.match &&
    e.jobs.some(job => !job.historical && !input.enrolled.includes(job.groupId)));
  const likes = needsLikes ? await enrollmentLikes(reel.id, reel.tabId) : null;
  const now = Date.now();
  await saveResult(app => {
    for (const entry of unique) {
      for (const job of entry.jobs) {
        const observation = target(app, job);
        if (!observation) continue;
        if (entry.error) {
          if (entry.reviewPending) cacheDecision(observation, entry.hash, { reviewPending: true });
          recordFailure(app, job, entry.error, now, entry.reviewPending);
          continue;
        }
        const result = entry.result;
        const current = app.reels.find(r => r.id === job.reelId);
        if (job.historical) {
          const group = app.groups.find(g => g.id === job.groupId);
          current.decisions.push({ ...engine.groupDecision(group, result, now, { testOnly: current.testOnly }), visitId: job.visitId });
          observation.targets = observation.targets.filter(id => id !== job.groupId);
          if (!observation.targets.length) delete observation.matchCache;
        } else if (engine.applyDecision(app, { ...result, ...job, likes }, now)) {
          current.decisions.at(-1).visitId = job.visitId;
          cacheDecision(current, entry.hash, result);
        }
        delete app.failures[analysisKey(job)];
      }
    }
  });
}

export async function analyzeBatch(jobs, saveResult) {
  const first = jobs[0];
  const mediaKey = evidenceKey(first.reelId, first.visitId);
  try {
    const input = await read((app, data) => {
      const valid = jobs.filter(job => target(app, job));
      if (!valid.length || app.providerBlocked) return null;
      const reel = target(app, valid[0]);
      return { reel, key: data.providerKey, keyVersion: app.providerKeyVersion, media: data[mediaKey],
        ai: selectAI(app), review: selectAI(app, true),
        pairs: valid.map(job => ({ job, group: app.groups.find(g => g.id === job.groupId) })),
        enrolled: app.queue.filter(q => q.reelId === first.reelId).map(q => q.groupId) };
    }, first.groupId ? ['providerKey'] : ['providerKey', mediaKey]);
    if (!input) return;
    if (first.groupId) await classifyVisit(input, saveResult);
    else await summarizeVisit(first, input, mediaKey, saveResult);
  } catch (error) {
    if (error instanceof StorageError) throw error;
    const now = Date.now();
    await saveResult(app => {
      for (const job of jobs) recordFailure(app, job, error, now);
    });
  }
}
