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
    field(form, 'requireApproval').value = initial.requireApproval ? 'manual' : 'auto';
    field(form, 'minScore').value = initial.minScore ?? 0;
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
    group.requireApproval = field(form, 'requireApproval').value === 'manual';
    group.minScore = field(form, 'minScore').valueAsNumber;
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
    form.inert = true;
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
      form.inert = false;
    }
  });
}

function scanSettingsForm(settings, handlers) {
  const form = el('form', 'surface');
  let original;
  const numeric = [
    ['scanSeconds', '릴스 넘김 간격 (초)', 1, 1],
    ['scanLimit', '실행당 탐색할 릴스 수', 1, 1],
    ['globalMinMinutes', '전체 최소 전송 간격 (분)', 0, 'any'],
    ['dailyLimit', '한 사람당 하루 최대 전송 수', 0, 1],
  ];
  const options = el('div', 'form-grid');
  numeric.forEach(([name, label, min, step]) => {
    options.append(el('label', '', label, input(name, 'number', { min, step, required: true })));
  });
  const quiet = el('div', 'form-grid', el('label', '', '발송 금지 시작', input('quietStart', 'time')),
    el('label', '', '발송 금지 종료', input('quietEnd', 'time')));
  const sources = el('fieldset', 'checks', el('legend', '', 'AI가 분석할 자료'));
  for (const [name, label] of Object.entries(sourceNames)) {
    sources.append(el('label', '', input(name, 'checkbox'), label));
  }
  form.append(el('h2', '', glyph('sliders'), '탐색과 전송'), options,
    el('small', '', '일일 한도는 모든 그룹의 전송 요청과 결과 미확인을 합산합니다. 0은 무제한입니다.'),
    quiet, el('small', '', '기기 시간 기준이며 자정을 넘겨 설정할 수 있습니다. 제한을 해제하려면 두 시간을 모두 지우세요.'), sources);
  addSettingsSubmit(form, '탐색·전송 설정 저장', () => {
    const next = { sources: {} };
    for (const [name] of numeric) next[name] = field(form, name).valueAsNumber;
    for (const name of ['quietStart', 'quietEnd']) next[name] = field(form, name).value;
    for (const name of Object.keys(sourceNames)) next.sources[name] = field(form, name).checked;
    if (!Object.values(next.sources).some(Boolean)) throw new Error('분석에 사용할 자료를 하나 이상 선택하세요.');
    return request('settings', { settings: next, original });
  }, handlers);
  function update(saved) {
    if (form.dataset.dirty) return;
    original = saved;
    for (const [name] of numeric) field(form, name).value = saved[name] ?? 0;
    for (const name of ['quietStart', 'quietEnd']) field(form, name).value = saved[name] ?? '';
    for (const name of Object.keys(sourceNames)) field(form, name).checked = saved.sources[name];
  }
  update(settings);
  return { form, update };
}

function providerSettingsForm(settings, handlers) {
  const form = el('form', 'surface');
  const auto = input('autoModel', 'checkbox');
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
  let previousModel, expectedVersion;
  function updateTiers(preferred) {
    const supported = serviceTiersFor(auto.checked ? defaultModel : model.value);
    if (supported.length !== tier.length || supported.some((id, i) => tier.options[i].value !== id)) {
      tier.replaceChildren(...supported.map(id => new Option(tierLabels[id], id)));
    }
    tier.value = supported.includes(preferred) ? preferred : 'default';
    tierChange.textContent = preferred && preferred !== tier.value ? '이 모델에서는 이전 처리 속도를 지원하지 않아 표준 속도로 바꿨습니다.' : '';
  }
  function loadProvider(saved) {
    expectedVersion = saved.version;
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
    auto.checked = Boolean(saved.autoModel);
    model.disabled = auto.checked;
    updateTiers(saved.serviceTier || 'default');
  }
  auto.addEventListener('change', () => {
    model.disabled = auto.checked;
    updateTiers(tier.value);
  });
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
    el('div', 'checks', el('label', '', auto, 'AI 모델 자동 선택')),
    el('small', '', '자동 선택은 Luna로 분석하고 모호한 분류만 Terra로 재검토합니다. 재검토 후에도 불확실하면 제외합니다.'),
    el('div', 'form-grid', el('label', '', '수동 선택 모델', model), el('label', '', 'API 처리 속도', tier)),
    tierHelp, tierChange, el('label', '', 'API 키', key, keyStatus));
  addSettingsSubmit(form, 'AI 설정 저장', async () => {
    const data = { model: model.value, serviceTier: tier.value, autoModel: auto.checked, expectedVersion };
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

const dollars = value => Number.isFinite(value) ? '$' + value.toLocaleString('ko-KR', {
  minimumFractionDigits: 4, maximumFractionDigits: 6
}) : '단가 미상';

function usageSettingsForm(state, handlers) {
  const form = el('form', 'surface');
  const totals = el('div', 'usage-totals');
  const details = el('div', 'usage-details');
  const warning = el('p', 'feedback');
  const resume = el('button', '', '사용 한도 확인 후 분석 재개');
  resume.type = 'button';
  resume.addEventListener('click', async () => {
    resume.disabled = true;
    try {
      await request('resumeAI');
      await handlers.refresh();
    } catch (error) { handlers.notify(error.message, true); }
    finally { resume.disabled = false; }
  });
  const daily = input('dailyBudget', 'number', { min: 0, step: 'any', required: true });
  const monthly = input('monthlyBudget', 'number', { min: 0, step: 'any', required: true });
  const retention = input('retentionDays', 'number', { min: 0, max: 36500, step: 1, required: true });
  const period = el('select');
  period.name = 'usagePeriod';
  period.setAttribute('aria-label', '사용 내역 기간');
  for (const [id, text] of [['today', '오늘'], ['month', '이번 달'], ['run', '최근 실행']]) period.add(new Option(text, id));
  let current = state;
  let original;
  period.addEventListener('input', event => event.stopPropagation());
  period.addEventListener('change', () => renderUsage());
  form.append(el('div', 'row split', el('h2', '', glyph('layers'), 'AI 사용량과 예산'), period),
    totals, details, warning, resume,
    el('div', 'form-grid', el('label', '', '일일 예산 (USD)', daily), el('label', '', '월간 예산 (USD)', monthly)),
    el('small', '', '0은 무제한입니다. 기기 시간 기준으로 예산을 계산하며, 요청 전에 예상 최대 비용을 확보할 수 없으면 분석을 보류합니다. 다른 앱의 사용량과 세금은 포함하지 않습니다.'),
    el('label', '', '이전 기록의 분석 자료 보관 기간 (일)', retention),
    el('small', '', '0은 계속 보관합니다. 보관소로 옮긴 완료 기록의 캡션·댓글·전사문·근거와 캐시만 정리합니다. 요약과 전송 이력은 유지합니다.'));
  function renderUsage() {
    const { usage, run, providerBlocked, budgetWaits } = current;
    const item = usage[period.value];
    const amount = bucket => bucket.unpriced ? '일부 단가 미상' : dollars(bucket.cost);
    totals.replaceChildren(...[['오늘', usage.today], ['이번 달', usage.month], ['최근 실행', usage.run]]
      .map(([label, bucket]) => el('div', '', el('small', '', label), el('strong', '', amount(bucket)),
        el('span', 'note', bucket.calls.toLocaleString('ko-KR') + '회'))));
    const row = (name, count, cost) => el('div', 'row split', el('span', '', name + ' · ' + count + '회'),
      el('span', '', dollars(cost)));
    const average = run?.count && !usage.run.unpriced ? dollars(usage.run.cost / run.count) : '—';
    details.replaceChildren(
      row('요약', item.summary, item.summaryCost), row('그룹 분류', item.classification, item.classificationCost),
      row('음성 전사 (' + Math.round(item.seconds) + '초)', item.transcription, item.transcriptionCost),
      row('위 사용량 중 재시도', item.retries, item.retryCost),
      el('p', 'note', '입력 ' + item.inputTokens.toLocaleString() + ' · 캐시 적중 ' + item.cachedTokens.toLocaleString() +
        ' · 출력 ' + item.outputTokens.toLocaleString() + ' 토큰'),
      el('p', 'note', '최근 실행 시청 1건당 ' + average + ' · 다음 탐색 예상 ' + dollars(usage.projected)),
      el('small', '', '공개 단가에 따른 추정치입니다. 사용량 추산 ' + item.estimated + '건 · 단가 미상 ' +
        item.unpriced + '건 · 진행 중 요청에 배정한 예산 ' + dollars(usage.reserved)));
    warning.textContent = providerBlocked || (usage.blocked || budgetWaits ?
      '예산 제한으로 분석이 보류됩니다. 예산을 조정하거나 다음 기간까지 기다려 주세요.' : '');
    resume.hidden = !providerBlocked;
  }
  addSettingsSubmit(form, '예산·보관 설정 저장', async () => {
    const days = retention.valueAsNumber;
    const old = current.settings.retentionDays;
    if (days && (!old || days < old) && !confirm('기간이 지난 분석 자료는 자동 삭제되며 복구할 수 없습니다. 적용할까요?')) {
      throw new Error('저장을 취소했습니다.');
    }
    await request('settings', { original, settings: { dailyBudget: daily.valueAsNumber,
      monthlyBudget: monthly.valueAsNumber, retentionDays: days } });
  }, handlers);
  function update(next) {
    current = next;
    renderUsage();
    if (!form.dataset.dirty) {
      original = next.settings;
      for (const field of [daily, monthly, retention]) field.value = next.settings[field.name] ?? 0;
    }
  }
  update(state);
  return { form, update };
}

export function settingsView(state, handlers) {
  const scan = scanSettingsForm(state.settings, handlers);
  const provider = providerSettingsForm({ ...state.provider, autoModel: state.settings.autoModel }, handlers);
  const usage = usageSettingsForm(state, handlers);
  return {
    node: el('div', 'settings', scan.form, provider.form, usage.form),
    update(next) {
      scan.update(next.settings);
      provider.update({ ...next.provider, autoModel: next.settings.autoModel });
      usage.update(next);
    },
  };
}
