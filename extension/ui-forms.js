import { defaultModel, modelFor, models, serviceTiersFor, tierLabels } from './ai-config.js';
import { el, externalLink, glyph, request, sourceNames } from './ui.js';

const $ = (id) => document.getElementById(id);
const field = (form, name) => form.elements.namedItem(name);
const lines = (value) => [...new Set(value.split(/\r?\n/u).map(line => line.trim()).filter(Boolean))];

export function groupEditor({ refresh, notify }) {
  const dialog = $('group-dialog');
  const form = $('group-form');
  const errorBox = $('group-error');
  let editingGroup, returnFocus, busy = false;
  const maximum = field(form, 'maxMinutes');
  const minimum = field(form, 'minMinutes');
  function validateRange() {
    maximum.setCustomValidity(maximum.valueAsNumber < minimum.valueAsNumber ? '최대 간격은 최소 간격 이상이어야 합니다.' : '');
  }
  maximum.addEventListener('input', validateRange);
  minimum.addEventListener('input', validateRange);
  for (const name of ['name', 'interest', 'members']) {
    field(form, name).addEventListener('input', event => event.target.setCustomValidity(''));
  }
  function open(group) {
    if (dialog.open) return;
    editingGroup = group;
    returnFocus = document.activeElement;
    form.reset();
    errorBox.textContent = '';
    $('group-title').textContent = group ? '그룹 수정' : '그룹 추가';
    $('delete-group').hidden = !group;
    const initial = group || { members: [], bannedTopics: [], minMinutes: 5, maxMinutes: 15, strictness: 'normal', priority: 'fifo' };
    for (const name of ['name', 'interest', 'strictness', 'priority', 'minMinutes', 'maxMinutes', 'members', 'bannedTopics']) {
      const input = field(form, name);
      input.setCustomValidity('');
      input.value = Array.isArray(initial[name]) ? initial[name].join('\n') : initial[name] ?? '';
    }
    dialog.showModal();
    field(form, 'name').focus();
  }
  form.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (returnFocus?.isConnected) returnFocus.focus();
    else $('page-title').focus();
  });
  async function save(callback) {
    if (busy) return;
    busy = true;
    const controls = [...form.querySelectorAll('button, input, select, textarea')];
    controls.forEach(button => { button.disabled = true; });
    errorBox.textContent = '';
    try {
      await callback();
      dialog.close();
      await refresh();
    } catch (error) {
      errorBox.textContent = error.message;
    } finally {
      controls.forEach(button => { button.disabled = false; });
      busy = false;
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    for (const name of ['name', 'interest', 'members']) {
      const input = field(form, name);
      input.setCustomValidity(input.value.trim() ? '' : '내용을 입력하세요.');
    }
    validateRange();
    if (!form.reportValidity()) return;
    const group = { id: editingGroup?.id ?? crypto.randomUUID() };
    for (const name of ['name', 'interest', 'strictness', 'priority']) group[name] = field(form, name).value.trim();
    for (const name of ['members', 'bannedTopics']) group[name] = lines(field(form, name).value);
    group.minMinutes = minimum.valueAsNumber;
    group.maxMinutes = maximum.valueAsNumber;
    save(async () => {
      await request('group', { group, expectedVersion: editingGroup ? editingGroup.editVersion ?? 0 : null });
      location.hash = 'group/' + encodeURIComponent(group.id);
      notify('그룹을 저장했습니다.');
    });
  });
  $('delete-group').addEventListener('click', () => {
    const group = editingGroup;
    if (!group || !confirm(`‘${group.name}’ 그룹과 이 그룹의 남은 전송 예약을 삭제할까요?`)) return;
    save(async () => {
      await request('deleteGroup', { groupId: group.id, expectedVersion: group.editVersion ?? 0 });
      location.hash = 'queue';
      notify('그룹을 삭제했습니다.');
    });
  });
  return open;
}

function input(name, type, options = {}) {
  const node = document.createElement('input');
  Object.assign(node, { name, type, ...options });
  return node;
}

function addSettingsSubmit(form, label, save, { refresh, notify }) {
  const button = el('button', 'primary', label);
  const feedback = el('p', 'feedback');
  feedback.setAttribute('role', 'alert');
  form.append(feedback, el('footer', '', button));
  form.addEventListener('input', () => { form.dataset.dirty = 'true'; });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    feedback.textContent = '';
    try {
      await save();
      form.dataset.dirty = '';
      notify('설정을 저장했습니다.');
      await refresh();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

function scanSettingsForm(settings, handlers) {
  const form = el('form', 'surface');
  const numeric = [
    ['scanSeconds', '릴스 넘김 간격 (초)', 1, 1],
    ['scanLimit', '실행당 탐색할 릴스 수', 1, 1],
    ['globalMinMinutes', '전체 최소 전송 간격 (분)', 0, 'any'],
  ];
  const options = el('div', 'form-grid');
  numeric.forEach(([name, label, min, step]) => {
    options.append(el('label', '', label, input(name, 'number', { min, step, required: true })));
  });
  const sources = el('fieldset', 'checks', el('legend', '', 'AI가 분석할 자료'));
  for (const [name, label] of Object.entries(sourceNames)) {
    sources.append(el('label', '', input(name, 'checkbox'), label));
  }
  form.append(el('h2', '', glyph('sliders'), '탐색과 전송'), options, sources);
  addSettingsSubmit(form, '탐색·전송 설정 저장', () => {
    const next = { sources: {} };
    for (const [name] of numeric) next[name] = field(form, name).valueAsNumber;
    for (const name of Object.keys(sourceNames)) next.sources[name] = field(form, name).checked;
    if (!Object.values(next.sources).some(Boolean)) throw new Error('분석에 사용할 자료를 하나 이상 선택하세요.');
    return request('settings', { settings: next });
  }, handlers);
  function update(saved) {
    if (form.dataset.dirty) return;
    for (const [name] of numeric) field(form, name).value = saved[name];
    for (const name of Object.keys(sourceNames)) field(form, name).checked = saved.sources[name];
  }
  update(settings);
  return { form, update };
}

function providerSettingsForm(settings, handlers) {
  const form = el('form', 'surface');
  const model = el('select');
  model.name = 'model';
  for (const choice of models) model.add(new Option(choice.label, choice.id));
  const tier = el('select');
  tier.name = 'serviceTier';
  tier.setAttribute('aria-describedby', 'tier-help tier-change');
  const pricing = externalLink('OpenAI 요금 보기', 'https://developers.openai.com/api/docs/pricing');
  const tierHelp = el('p', 'note', '고속·초고속 모드는 표준보다 토큰 요금이 높습니다. ', pricing);
  tierHelp.id = 'tier-help';
  const tierChange = el('p', 'note');
  tierChange.id = 'tier-change';
  tierChange.setAttribute('role', 'status');
  let previousModel;
  function updateTiers(preferred) {
    const supported = serviceTiersFor(model.value);
    if (supported.length !== tier.length || supported.some((id, i) => tier.options[i].value !== id)) {
      tier.replaceChildren(...supported.map(id => new Option(tierLabels[id], id)));
    }
    tier.value = supported.includes(preferred) ? preferred : 'default';
    tierChange.textContent = preferred && preferred !== tier.value ? '이 모델에서는 이전 처리 속도를 지원하지 않아 표준 속도로 바꿨습니다.' : '';
  }
  function loadProvider(saved) {
    const custom = saved.model && !modelFor(saved.model);
    if (previousModel && (!custom || previousModel.value !== saved.model)) {
      previousModel.remove();
      previousModel = undefined;
    }
    if (custom && !previousModel) {
      previousModel = new Option(saved.model + ' (기존 설정)', saved.model);
      model.add(previousModel);
    }
    model.value = saved.model || defaultModel;
    updateTiers(saved.serviceTier || 'default');
  }
  model.addEventListener('change', () => {
    form.dataset.dirty = 'true';
    updateTiers(tier.value);
  });
  tier.addEventListener('change', () => {
    form.dataset.dirty = 'true';
    tierChange.textContent = '';
  });
  const key = input('apiKey', 'password', { autocomplete: 'off', spellcheck: false });
  const keyStatus = el('small');
  form.append(el('h2', '', glyph('layers'), 'AI 연결'), el('p', 'note', '선택한 릴스 자료와 그룹 분류 기준을 OpenAI API로 보내 요약·분류합니다.'),
    el('div', 'form-grid', el('label', '', 'AI 모델', model), el('label', '', 'API 처리 속도', tier)),
    tierHelp, tierChange, el('label', '', 'API 키', key, keyStatus));
  addSettingsSubmit(form, 'AI 설정 저장', async () => {
    const data = { model: model.value, serviceTier: tier.value };
    const apiKey = key.value.trim();
    if (apiKey) data.apiKey = apiKey;
    if (!data.model || (key.required && !apiKey)) throw new Error('모델 이름과 API 키를 확인하세요.');
    await request('provider', data);
    key.value = '';
  }, handlers);
  function update(saved) {
    key.required = !saved.hasKey;
    keyStatus.textContent = saved.hasKey ? '등록됨 · 키를 바꿀 때만 입력하세요.' : 'OpenAI API 키를 입력하세요.';
    if (!form.dataset.dirty) loadProvider(saved);
  }
  update(settings);
  return { form, update };
}

export function settingsView(state, handlers) {
  const scan = scanSettingsForm(state.settings, handlers);
  const provider = providerSettingsForm(state.provider, handlers);
  return {
    node: el('div', 'settings', scan.form, provider.form),
    update(next) {
      scan.update(next.settings);
      provider.update(next.provider);
    },
  };
}
