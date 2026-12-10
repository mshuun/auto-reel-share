// Model presets shared by the settings page and the Responses API client.
export const models = [
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', effort: 'none', ultrafast: false },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', effort: 'none', ultrafast: false },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', effort: 'low', ultrafast: true },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', effort: 'low', ultrafast: true }
];
export const defaultModel = models[0].id;
export const tierLabels = {
  default: '표준 (Standard)', fast: '고속 (Fast)', ultrafast: '초고속 (Ultrafast)'
};
export const modelFor = id => models.find(model => model.id === id);

export function serviceTiersFor(id) {
  const preset = modelFor(id);
  if (!preset) return ['default'];
  return preset.ultrafast ? ['default', 'fast', 'ultrafast'] : ['default', 'fast'];
}

export function restoreAISettings(app) {
  // Older versions filled in gpt-5-mini before the user opened AI settings.
  const untouched = app.serviceTier === undefined && !app.providerVersion && app.model === 'gpt-5-mini';
  const model = !app.model || untouched ? defaultModel : app.model;
  const serviceTier = serviceTiersFor(model).includes(app.serviceTier) ? app.serviceTier : 'default';
  if (app.model === model && app.serviceTier === serviceTier) return false;
  Object.assign(app, { model, serviceTier });
  return true;
}
