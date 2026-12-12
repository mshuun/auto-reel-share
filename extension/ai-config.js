// Model presets shared by the settings page and the Responses API client.
export const models = [
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', effort: 'none', ultrafast: false },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', effort: 'none', ultrafast: false },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', effort: 'low', ultrafast: true },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', effort: 'low', ultrafast: true }
];
export const defaultModel = models[0].id;
export const GROUP_BATCH_SIZE = 12;
export const tierLabels = {
  default: '표준 (Standard)', fast: '고속 (Fast)', ultrafast: '초고속 (Ultrafast)'
};
export const modelFor = id => models.find(model => model.id === id);

export function serviceTiersFor(id) {
  const preset = modelFor(id);
  if (!preset) return ['default'];
  return preset.ultrafast ? ['default', 'fast', 'ultrafast'] : ['default', 'fast'];
}

export function selectAI(app, escalation = false) {
  const autoModel = Boolean(app.settings?.autoModel);
  const model = autoModel ? (escalation ? 'gpt-6.1-terra' : 'gpt-6-luna') : app.model;
  const serviceTier = serviceTiersFor(model).includes(app.serviceTier) ? app.serviceTier : 'default';
  return { model, serviceTier, autoModel };
}

// Borderline scores and verdicts inconsistent with the score warrant a second look.
export function needsReview(result) {
  if (!result || result.banned) return false;
  return result.uncertain === true || (result.match ? result.score <= 60 : result.score >= 40);
}

// Keep the prompt, deduplication key and estimate on the same allowlist.
export function groupCriteria(group) {
  const { interest, strictness } = group;
  const bannedTopics = [...(group.bannedTopics ?? [])].sort();
  const feedback = (group.feedback ?? [])
    .filter(entry => typeof entry?.summary === 'string' && entry.summary.trim() && typeof entry.match === 'boolean')
    .slice(-5).map(({ summary, match }) => ({ summary: summary.trim().slice(0, 300), match }));
  return { interest, strictness, bannedTopics, ...(feedback.length && { feedback }) };
}

export const groupSignature = group => JSON.stringify(groupCriteria(group));

export function restoreAISettings(app) {
  const providerVersion = Number.isSafeInteger(app.providerVersion) && app.providerVersion >= 0 ? app.providerVersion : 0;
  // Older versions filled in gpt-5-mini before the user opened AI settings.
  const untouched = app.serviceTier === undefined && !providerVersion && app.model === 'gpt-5-mini';
  const model = !app.model || untouched ? defaultModel : app.model;
  const serviceTier = serviceTiersFor(app.settings?.autoModel ? defaultModel : model).includes(app.serviceTier)
    ? app.serviceTier : 'default';
  if (app.model === model && app.serviceTier === serviceTier && app.providerVersion === providerVersion) return false;
  Object.assign(app, { model, serviceTier, providerVersion });
  return true;
}
