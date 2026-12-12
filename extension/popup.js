import { link, observe, request } from './ui.js';

const $ = (id) => document.getElementById(id);
const limit = $('scan-limit');
const action = $('run-action');
const feedback = $('feedback');
const labels = { running: '탐색 중', completed: '탐색 완료', stopped: '탐색 중지', error: '탐색 오류' };
const pauseDelivery = $('delivery-toggle');
const testMode = $('test-mode');
const cost = $('cost-estimate');
const usd = new Intl.NumberFormat('ko-KR', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
let state;
let busy = false;
let edited = false;
limit.min = '1';
function updateStepper() {
  $('less').disabled = !state || limit.disabled || limit.valueAsNumber <= 1;
  $('more').disabled = !state || limit.disabled || limit.valueAsNumber >= Number.MAX_SAFE_INTEGER;
}
function updateEstimate() {
  const projected = state?.usage?.projected;
  const amount = Number.isFinite(projected) ? projected * limit.valueAsNumber / state.settings.scanLimit : NaN;
  const blocked = state?.providerBlocked || state?.usage?.blocked;
  cost.hidden = !blocked && (!Number.isFinite(amount) || amount < 0 || !limit.validity.valid || state.run?.status === 'running');
  cost.classList.toggle('warn', Boolean(blocked));
  cost.textContent = state?.providerBlocked || (blocked ? 'AI 예산 한도에 도달했습니다.' : '이번 탐색 예상 비용 약 ' + usd.format(amount));
}
limit.addEventListener('input', () => { edited = true; updateStepper(); updateEstimate(); });
for (const [id, step] of [['less', -1], ['more', 1]]) {
  $(id).addEventListener('click', () => {
    if (step > 0) limit.stepUp();
    else limit.stepDown();
    limit.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function render(next) {
  state = next;
  const { run, settings, provider, active, usage } = state;
  const groupCount = state.groupCount ?? state.groups?.length;
  const running = run?.status === 'running';
  const label = $('run-status');
  label.textContent = labels[run?.status] || '시작 전';
  label.className = 'badge';
  label.classList.toggle('good', running);
  label.classList.toggle('bad', !running && Boolean(run?.error));
  $('run-detail').textContent = run?.error
    || (run ? `최근 실행에서 릴스 ${run.count}/${run.limit}개를 탐색했습니다.` : 'Instagram 릴스 탭을 연 뒤 시작하세요.');
  if (running || !edited) limit.value = running ? run.limit : settings.scanLimit;
  limit.disabled = running || busy;
  updateStepper();
  updateEstimate();
  $('scan-pace').textContent = (running ? run.seconds : settings.scanSeconds) + '초 간격으로 넘김';
  $('run-progress').hidden = !running;
  if (running) {
    $('run-progress').max = run.limit;
    $('run-progress').value = run.count;
  }
  $('action-label').textContent = running ? '탐색 중지' : '탐색 시작';
  $('run-icon').setAttribute('href', 'icons/ui.svg#' + (running ? 'stop' : 'play'));
  action.classList.toggle('is-running', running);
  action.disabled = busy || (!running && (!groupCount || !provider.hasKey || Boolean(usage?.blocked || state.providerBlocked)));
  pauseDelivery.disabled = busy || Boolean(settings.testMode);
  pauseDelivery.textContent = settings.deliveryPaused ? '발송 재개' : '발송 일시정지';
  testMode.checked = Boolean(settings.testMode);
  testMode.disabled = busy || active?.phase === 'authorized';
  const detail = $('delivery-detail');
  detail.classList.toggle('warn', Boolean(settings.testMode || settings.deliveryPaused));
  detail.textContent = settings.testMode ? '모든 발송을 멈췄습니다. 테스트 릴스는 분석만 하고 나중에도 전송하지 않습니다.'
    : settings.deliveryPaused ? '발송을 멈췄습니다. 탐색과 분석은 계속됩니다.'
    : '탐색을 중지해도 예약 발송은 계속됩니다.';
  if (active?.phase === 'authorized') detail.append(' 이미 시작된 전송은 취소할 수 없습니다.');
  const setup = $('setup');
  const missing = [];
  if (!provider.hasKey) missing.push(link('AI 설정', 'manage.html#settings'));
  if (!groupCount) missing.push(link('수신 그룹 추가', 'manage.html#new-group'));
  setup.replaceChildren();
  for (const anchor of missing) {
    if (setup.hasChildNodes()) setup.append(' · ');
    anchor.target = '_blank';
    setup.append(anchor);
  }
  if (missing.length) setup.append(' 완료 후 탐색을 시작하세요.');
  setup.hidden = running || !missing.length;
  $('pending-count').textContent = state.pendingCount;
  $('queue-count').textContent = state.queueCount;
}
const refresh = observe(render, error => { feedback.textContent = error.message; }, () => ({ mode: 'popup' }));

async function changeDelivery(settings) {
  if (busy || !state) return;
  busy = true;
  feedback.textContent = '';
  render(state);
  try {
    await request('settings', { settings });
    await refresh();
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    busy = false;
    render(state);
  }
}

pauseDelivery.addEventListener('click', () => changeDelivery({ deliveryPaused: !state.settings.deliveryPaused }));
testMode.addEventListener('change', () => {
  const notices = [];
  if (state.run?.status === 'running') notices.push('현재 탐색을 중지합니다.');
  if (!testMode.checked && !state.settings.deliveryPaused) notices.push('기존 예약의 실제 발송을 재개합니다.');
  if (notices.length && !confirm(notices.join(' ') + ' 테스트 모드를 변경할까요?')) {
    testMode.checked = !testMode.checked;
    return;
  }
  changeDelivery({ testMode: testMode.checked });
});

$('run-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || !state) return;
  const stopping = state.run?.status === 'running';
  const payload = stopping ? { runId: state.run.id }
    : { expectedTestMode: Boolean(state.settings.testMode), scanLimit: limit.valueAsNumber };
  busy = true;
  feedback.textContent = '';
  render(state);
  try {
    await request(stopping ? 'stop' : 'start', payload);
    edited = false;
    await refresh();
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    busy = false;
    render(state);
  }
});
