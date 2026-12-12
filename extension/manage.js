import { el, glyph, link, observe, reelVisits, request } from './ui.js';
import { groupEditor, settingsView } from './ui-forms.js';
import { action, blank, deliveryLog, groupHistory, groupInfo, groupQueue, queues, reelPage, schedule, watches } from './ui-records.js';

const $ = id => document.getElementById(id);
const title = $('page-title');
const info = $('page-info');
const actions = $('page-actions');
const view = $('view');
const feedback = $('feedback');
let state, activeSettings, lastPath, toastTimer;
const working = new Set();

function notify(text, error = false) {
  clearTimeout(toastTimer);
  feedback.classList.toggle('error', error);
  feedback.textContent = text;
  if (!error) toastTimer = setTimeout(() => { feedback.textContent = ''; }, 3500);
}
function report(error) {
  notify(error.message, true);
  if (!state) {
    view.setAttribute('aria-busy', 'false');
    view.replaceChildren(blank(error.message), action('다시 불러오기', () => refresh()));
  }
}
async function command(button, type, data, message) {
  const key = JSON.stringify([type, data]);
  if (working.has(key)) return;
  working.add(key);
  button.disabled = true;
  try {
    await request(type, data);
    notify(message);
    await refresh();
  } catch (error) {
    report(error);
  } finally {
    working.delete(key);
    button.disabled = false;
  }
}

const editGroup = groupEditor({ refresh: () => refresh(), notify });
$('add-group').addEventListener('click', () => editGroup());
document.querySelector('.skip').addEventListener('click', event => {
  event.preventDefault();
  title.focus();
});

function setHeader(label, subtitle, ...buttons) {
  title.textContent = label;
  document.title = label + ' | Auto Reel Share';
  info.textContent = subtitle || '';
  info.hidden = !subtitle;
  actions.replaceChildren(...buttons);
}

function route() {
  const path = location.hash.slice(1) || 'watch';
  try {
    const [section, id, tab] = path.split('/').map(decodeURIComponent);
    return { path, section, id, tab };
  } catch {
    return { section: '', path };
  }
}

function sidebar(page) {
  const list = $('group-nav');
  const groups = state.groups.map(g => {
    const avatar = el('span', 'avatar', [...g.name.trim()][0] || '·');
    avatar.setAttribute('aria-hidden', 'true');
    const a = link(g.name, '#group/' + encodeURIComponent(g.id));
    a.prepend(avatar);
    return a;
  });
  // Keep navigation focus while a background storage update refreshes the page.
  const focused = list.contains(document.activeElement) ? document.activeElement.hash : '';
  list.replaceChildren(...groups);
  for (const a of list.querySelectorAll('a')) {
    if (page.section === 'group' && a.hash === '#group/' + encodeURIComponent(page.id)) a.setAttribute('aria-current', 'page');
    if (focused && a.hash === focused) a.focus({ preventScroll: true });
  }
  for (const a of document.querySelectorAll('.views a')) {
    const section = page.section === 'reel' ? 'watch' : page.section;
    if (a.hash === '#' + section) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  $('nav-queue').textContent = state.queue.length || '';
}

function groupPage(group, history) {
  const edit = action('그룹 수정', () => editGroup(group), 'action-link');
  edit.prepend(glyph('sliders'));
  setHeader(group.name, groupInfo(group), edit);
  const base = '#group/' + encodeURIComponent(group.id);
  const queueTab = link('대기열', base);
  const sentTab = link('보낸 릴스', base + '/sent');
  (history ? sentTab : queueTab).setAttribute('aria-current', 'page');
  const tabs = el('nav', 'band', queueTab, sentTab);
  tabs.setAttribute('aria-label', '그룹 기록');
  if (history) return el('div', '', tabs, groupHistory(state, group));
  return el('div', '', tabs,
    el('div', 'section-head', el('h2', '', '대기 항목'), el('p', 'note', schedule(state, group))),
    groupQueue(state, group, command));
}

function queryView() {
  const { section, id, tab } = route();
  if (section === 'reel') return { mode: 'reel', reelId: id };
  if (section === 'group') return { mode: tab === 'sent' ? 'group' : 'queue', groupId: id };
  if (section === 'watch' || section === 'deliveries') {
    return { mode: section === 'watch' ? 'watch' : 'send', page: Number(id) || 1 };
  }
  return { mode: section === 'settings' ? 'settings' : 'queue' };
}

function pageLinks(section) {
  const { page, totalPages } = state;
  if (totalPages < 2) return [];
  const nav = el('nav', 'row');
  nav.setAttribute('aria-label', '기록 페이지');
  if (page > 1) nav.append(link('이전', '#' + section + '/' + (page - 1), 'action-link'));
  nav.append(el('span', 'note', page + ' / ' + totalPages));
  if (page < totalPages) nav.append(link('다음', '#' + section + '/' + (page + 1), 'action-link'));
  return [nav];
}

function render(next = state) {
  if (!next) return;
  state = next;
  const page = route();
  if (page.section === 'new-group') {
    history.replaceState(null, '', '#queue');
    render(state);
    editGroup();
    return;
  }
  sidebar(page);
  const samePage = lastPath === page.path;
  const opened = samePage ? new Set([...view.querySelectorAll('details[open]')].map(d => d.dataset.reel)) : new Set();
  const focused = samePage && view.contains(document.activeElement) ? document.activeElement : null;
  const focusSelector = 'a,button,summary';
  const focusIndex = focused ? [...view.querySelectorAll(focusSelector)].indexOf(focused) : -1;
  lastPath = page.path;
  view.setAttribute('aria-busy', 'false');
  let child;
  if (page.section !== 'settings') activeSettings = undefined;
  switch (page.section) {
    case 'settings': {
      if (activeSettings) { activeSettings.update(state); return; }
      setHeader('설정');
      activeSettings = settingsView(state, { refresh, notify });
      child = activeSettings.node;
      break;
    }
    case 'watch':
      setHeader('시청 릴스', '릴스 기록 ' + state.totalReels + '건', ...pageLinks('watch'));
      child = watches(state);
      break;
    case 'queue':
      setHeader('전체 대기열', '그룹별 전송 예약 ' + state.queue.length + '건');
      child = queues(state, command);
      break;
    case 'deliveries':
      setHeader('전송 로그', '수신자별 처리 기록 ' + state.totalDeliveries + '건', ...pageLinks('deliveries'));
      child = deliveryLog(state);
      break;
    case 'group': {
      const group = state.groups.find(g => g.id === page.id);
      if (group) child = groupPage(group, page.tab === 'sent');
      break;
    }
    case 'reel': {
      const reel = state.reels.find(r => r.id === page.id);
      if (reel) {
        const visits = reelVisits(reel);
        const visit = page.tab ? visits.find(v => String(v.id) === page.tab) : visits.at(-1);
        if (visit) {
          setHeader(reel.sourceId ?? reel.id, new Date(visit.watchedAt).toLocaleString('ko-KR') + ' 시청', link('시청 릴스 목록', '#watch'));
          child = reelPage(state, reel, visit, command);
        }
      }
      break;
    }
  }
  if (!child) {
    setHeader('기록을 찾을 수 없습니다.');
    child = link('시청 릴스 목록으로', '#watch');
  }
  view.replaceChildren(child);
  for (const details of view.querySelectorAll('details')) details.open = opened.has(details.dataset.reel);
  if (focusIndex >= 0) {
    const match = view.querySelectorAll(focusSelector)[focusIndex];
    if (match?.textContent === focused.textContent && match.getAttribute('href') === focused.getAttribute('href') &&
      match.getAttribute('aria-label') === focused.getAttribute('aria-label')) match.focus({ preventScroll: true });
  }
}

const refresh = observe(render, report, queryView);
window.addEventListener('hashchange', () => {
  view.setAttribute('aria-busy', 'true');
  refresh();
  if (!$('group-dialog').open) title.focus({ preventScroll: true });
});
