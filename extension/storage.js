import { createState, recoverClaim } from './engine.js';
import { defaultModel, restoreAISettings } from './ai-config.js';
import { advanceVisits, failureDisplay, migrateAnalysisHistory, visitFailures } from './visits.js';

const local = chrome.storage.local;
const newState = () => ({
  ...createState(),
  run: null, model: defaultModel, serviceTier: 'default', providerVersion: 0, failures: {},
  settings: { scanSeconds: 10, scanLimit: 10, globalMinMinutes: 0,
    sources: { caption: true, frame: true, comments: false, extraFrames: false, audio: false } }
});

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
  if (historyMigrated || recovered) advanceVisits(app);
  if (migrated || historyMigrated || recovered) await local.set({ app });
}

// Keep the initial access check fail-closed. A failed individual change does not block later changes.
const initialized = initialize();
let serial = initialized;

function enqueue(operation) {
  const result = serial.then(() => initialized).then(operation);
  serial = result.catch(() => {});
  return result;
}

export function read(fn, keys = []) {
  return enqueue(async () => {
    const data = await local.get(['app', ...keys]);
    return fn(data.app, data);
  });
}

export function change(fn, keys = []) {
  return enqueue(async () => {
    const data = await local.get(['app', ...keys]);
    const write = { app: data.app };
    const value = fn(data.app, write, data);
    advanceVisits(data.app);
    await local.set(write);
    return value;
  });
}

export function clearEvidence(key) {
  return enqueue(() => local.remove(key));
}

function visibleReel(app, { facts, visits, ...reel }) {
  const failure = failureDisplay(visitFailures(app, reel.id, reel.visitId));
  const result = { ...reel, ...failure, analysisError: failure.error || '' };
  if (visits) {
    result.visits = visits.map(({ facts, targets, retryRequested, ...visit }) =>
      visit.id === reel.visitId ? { ...visit, ...failure } : visit);
  }
  return result;
}

export function visibleState(app, data) {
  const { groups, queue, deliveries, lastSentAt, run, settings, active } = app;
  return {
    groups, queue, deliveries, lastSentAt, run, settings, active,
    provider: { model: app.model, serviceTier: app.serviceTier, hasKey: Boolean(data.providerKey) },
    reels: app.reels.map(reel => visibleReel(app, reel))
  };
}
