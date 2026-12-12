import { createState, recoverClaim } from './engine.js';
import { defaultModel, restoreAISettings } from './ai-config.js';
import { advanceVisits, failureDisplay, migrateAnalysisHistory } from './visits.js';
import { recoverUsage } from './usage.js';
import { archivedRecord, groupDeliveries, historyPage, maintainArchive, restoreReel } from './archive.js';

const local = chrome.storage.local;
const pageSize = 50;
const pending = new Set(['waiting', 'pending', 'classifying', 'retryWait']);
let currentRun = null;

function runSummary(run) {
  if (!run) return null;
  const { seen, ...summary } = run;
  return summary;
}

const newState = () => ({
  ...createState(),
  run: null, model: defaultModel, serviceTier: 'default', providerVersion: 0, failures: {},
  usage: { pending: {} },
  settings: { scanSeconds: 10, scanLimit: 10, globalMinMinutes: 0,
    dailyLimit: 0, retentionDays: 0, dailyBudget: 0, monthlyBudget: 0,
    quietStart: '', quietEnd: '', testMode: false, deliveryPaused: false, autoModel: false,
    sources: { caption: true, frame: true, comments: false, extraFrames: false, audio: false } }
});

// Never report an already-committed mutation as failed because archiving failed.
async function afterCommit(app, restored) {
  currentRun = runSummary(app.run);
  try { await maintainArchive(app, local, restored); }
  catch { console.error('이전 기록을 보관하지 못했습니다. 다음 저장 시 다시 시도합니다.'); }
}

async function initialize() {
  await local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  const { app } = await local.get('app');
  if (!app) {
    await local.set({ app: newState() });
    return;
  }
  const migrated = restoreAISettings(app);
  const historyMigrated = migrateAnalysisHistory(app);
  const recovered = recoverClaim(app);
  const usageRecovered = recoverUsage(app, Date.now(), true);
  const defaults = newState().settings;
  const settingsMissing = Object.keys(defaults).some(key => app.settings?.[key] === undefined);
  if (settingsMissing) app.settings = { ...defaults, ...app.settings };
  if (historyMigrated || recovered) advanceVisits(app);
  if (migrated || historyMigrated || recovered || usageRecovered || settingsMissing) await local.set({ app });
  await afterCommit(app);
}

let initialized = false;
let serial = Promise.resolve();

function enqueue(operation) {
  const result = serial.then(async () => {
    // Retry failed setup on the next operation, including the trusted-context check.
    if (!initialized) {
      await initialize();
      initialized = true;
    }
    return operation();
  });
  serial = result.catch(() => {});
  return result;
}

export class StorageError extends Error {}

function storageFailure(cause) {
  throw new StorageError('확장 프로그램의 저장소에 접근하지 못했습니다.', { cause });
}

function load(keys) {
  return local.get(['app', ...keys]).catch(storageFailure);
}

export function read(fn, keys = []) {
  return enqueue(async () => {
    const data = await load(keys);
    return fn(data.app, data);
  });
}

// Tab notifications are frequent, including events from unrelated sites.
// Publish only the last committed run and still serialize with start/stop.
export function readRun() {
  return enqueue(() => structuredClone(currentRun));
}

export function change(fn, keys = [], { reelId } = {}) {
  return enqueue(async () => {
    const data = await load(keys);
    const restored = [];
    if (reelId) {
      for (const id of [reelId].flat()) {
        if (await restoreReel(data.app, id).catch(storageFailure)) restored.push(id);
      }
    }
    const write = { app: data.app };
    const value = fn(data.app, write, data);
    advanceVisits(data.app);
    await local.set(write).catch(storageFailure);
    await afterCommit(data.app, restored);
    return value;
  });
}

export function clearEvidence(key) {
  return enqueue(() => local.remove(key));
}

function visibleReel({ facts, factsAt, archivedDeliveries, matchCache, previousAnalysis, mediaHash, visits, ...reel }, failures) {
  const failure = failureDisplay(failures);
  const result = { ...reel, ...failure, analysisError: failure.error || '' };
  if (visits) {
    result.visits = visits.map(({ facts, matchCache, previousAnalysis, mediaHash, targets, retryRequested, ...visit }) =>
      visit.id === reel.visitId ? { ...visit, ...failure } : visit);
  }
  return result;
}

function visibleReels(app, reels) {
  if (!reels.length) return [];
  const current = new Map(reels.map(reel => [reel.id, { id: reel.visitId, failures: [] }]));
  for (const failure of Object.values(app.failures)) {
    const visit = current.get(failure.reelId);
    if (visit && visit.id === failure.visitId) visit.failures.push(failure);
  }
  return reels.map(reel => visibleReel(reel, current.get(reel.id).failures));
}

export function visibleState(app, data) {
  const { groups, queue, deliveries, lastSentAt, run, settings, active } = app;
  return {
    groups, queue, deliveries, lastSentAt, run: runSummary(run), settings, active,
    provider: { model: app.model, serviceTier: app.serviceTier, hasKey: Boolean(data.providerKey), version: app.providerVersion },
    reels: visibleReels(app, app.reels)
  };
}

export function readView({ mode, reelId, page = 1, groupId } = {}, extra = () => ({})) {
  return read(async (app, data) => {
    const totalReels = app.reels.length + (app.archive?.reels ?? 0);
    const totalDeliveries = app.deliveries.length + (app.archive?.deliveries ?? 0);
    const total = mode === 'send' ? totalDeliveries : totalReels;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    page = Number.isSafeInteger(page) ? Math.max(1, Math.min(page, totalPages)) : 1;
    let pendingCount = 0;
    for (const reel of app.reels) {
      for (const visit of reel.visits ?? [reel]) if (pending.has(visit.status)) pendingCount++;
    }
    const counts = { page, totalPages, totalReels, totalDeliveries, pendingCount, queueCount: app.queue.length, groupCount: app.groups.length };
    const fields = extra(app);
    if (!mode) return { ...visibleState(app, data), ...counts, ...fields };
    const state = visibleState({ ...app, deliveries: [], reels: [] }, data);
    if (mode === 'popup') {
      state.groups = app.groups.map(({ id }) => ({ id }));
      state.queue = [];
      state.active = app.active ? { phase: app.active.phase } : null;
    } else if (mode === 'watch') {
      const reels = await historyPage(app, 'reels', page, pageSize).catch(storageFailure);
      state.reels = visibleReels(app, reels);
    } else if (mode === 'reel' && typeof reelId === 'string') {
      const reel = app.reels.find(r => r.id === reelId) ?? (await archivedRecord(app, reelId).catch(storageFailure))?.reel;
      if (reel) state.reels = visibleReels(app, [reel]);
    } else if (mode === 'send') {
      state.deliveries = await historyPage(app, 'deliveries', page, pageSize).catch(storageFailure);
    } else if (mode === 'group') {
      state.deliveries = await groupDeliveries(app, groupId).catch(storageFailure);
    }
    return { ...state, ...counts, ...fields };
  }, ['providerKey']);
}
