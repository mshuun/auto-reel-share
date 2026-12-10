import { link, observe, reelVisits, request } from './ui.js';

const $ = (id) => document.getElementById(id);
const limit = $('scan-limit');
const action = $('run-action');
const feedback = $('feedback');
const labels = { running: '탐색 중', completed: '탐색 완료', stopped: '탐색 중지', error: '탐색 오류' };
const pendingStatuses = new Set(['waiting', 'pending', 'classifying', 'retryWait']);
let state;
let busy = false;
let edited = false;
limit.min = '1';
function updateStepper() {
  $('less').disabled = !state || limit.disabled || limit.valueAsNumber <= 1;
  $('more').disabled = !state || limit.disabled || limit.valueAsNumber >= Number.MAX_SAFE_INTEGER;
}
limit.addEventListener('input', () => { edited = true; updateStepper(); });
for (const [id, step] of [['less', -1], ['more', 1]]) {
  $(id).addEventListener('click', () => {
    if (step > 0) limit.stepUp();
    else limit.stepDown();
    limit.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function render(next) {
  state = next;
  const { run, settings, groups, provider, reels, queue } = state;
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
  $('scan-pace').textContent = (running ? run.seconds : settings.scanSeconds) + '초 간격으로 넘김';
  $('run-progress').hidden = !running;
  if (running) {
    $('run-progress').max = run.limit;
    $('run-progress').value = run.count;
  }
  $('action-label').textContent = running ? '탐색 중지' : '탐색 시작';
  $('run-icon').setAttribute('href', 'icons/ui.svg#' + (running ? 'stop' : 'play'));
  action.classList.toggle('is-running', running);
  action.disabled = busy || (!running && (!groups.length || !provider.hasKey));
  const setup = $('setup');
  const missing = [];
  if (!provider.hasKey) missing.push(link('AI 설정', 'manage.html#settings'));
  if (!groups.length) missing.push(link('수신 그룹 추가', 'manage.html#new-group'));
  setup.replaceChildren();
  for (const anchor of missing) {
    if (setup.hasChildNodes()) setup.append(' · ');
    anchor.target = '_blank';
    setup.append(anchor);
  }
  if (missing.length) setup.append(' 완료 후 탐색을 시작하세요.');
  setup.hidden = running || !missing.length;
  $('pending-count').textContent = reels.reduce((count, reel) =>
    count + reelVisits(reel).filter(visit => pendingStatuses.has(visit.status)).length, 0);
  $('queue-count').textContent = queue.length;
}
const refresh = observe(render, error => { feedback.textContent = error.message; });

$('run-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || !state) return;
  const stopping = state.run?.status === 'running';
  busy = true;
  feedback.textContent = '';
  render(state);
  try {
    if (!stopping && Number(limit.value) !== state.settings.scanLimit) {
      await request('settings', { settings: { scanLimit: Number(limit.value) } });
    }
    await request(stopping ? 'stop' : 'start');
    edited = false;
    await refresh();
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    busy = false;
    render(state);
  }
});
