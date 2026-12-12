import { groupSendAt, orderedItems, recipientPlan } from './engine.js';
import { el, externalLink, glyph, link, reelVisits } from './ui.js';

const priorities = { fifo: '먼저 들어온 순서', fit: 'AI 적합도 높은 순서', likes: '좋아요 많은 순서' };
const statuses = {
  waiting: '분석 대기', pending: '요약 대기', classifying: '분류 중', retryWait: '재시도 대기', done: '분석 완료', error: '분석 오류',
  ready: '대기 중', review: '재검사 중', held: '보류', sending: '발송 중', approval: '승인 대기',
  sent: '전송 요청', unknown: '결과 미확인', skipped: '건너뜀',
};
const tones = { done: 'good', sent: 'good', held: 'warn', review: 'warn', approval: 'warn', error: 'bad', unknown: 'bad' };
const dateFormat = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'short', timeStyle: 'medium' });
const time = at => Number.isFinite(at) ? dateFormat.format(at) : '알 수 없음';
const likes = value => Number.isFinite(value) ? value.toLocaleString('ko-KR') + '개' : '알 수 없음';
const badge = (text, tone = '') => el('span', 'badge ' + tone, text);
const status = value => badge(statuses[value] || value, tones[value]);
export const blank = message => el('p', 'blank', message);
const note = message => el('p', 'note', message);
const reelRoute = (id, visitId) => '#reel/' + encodeURIComponent(id) + (visitId == null ? '' : '/' + encodeURIComponent(visitId));
function reelLink(id, visitId) {
  const label = id.replace(/^test:/, '');
  const code = el('span', label.length <= 16 ? 'reel-code' : 'long-code', label);
  const a = link(code, reelRoute(id, visitId), 'reel-link');
  a.prepend(el('span', 'reel-thumb', glyph('reels')));
  return a;
}
const groupLink = (s, id, fallback) => {
  const group = s.groups.find(g => g.id === id);
  return group ? link(group.name, '#group/' + encodeURIComponent(id)) : el('span', '', fallback || '삭제한 그룹');
};

export function action(label, fn, className = '') {
  const button = el('button', className, label);
  button.type = 'button';
  button.addEventListener('click', () => fn(button));
  return button;
}

function emptyState(icon, title, description, ...actions) {
  return el('section', 'empty-state', el('span', 'empty-icon', glyph(icon)), el('h2', '', title),
    el('p', '', description), el('div', 'empty-actions', ...actions));
}

function watchEmpty(s) {
  const needsGroup = !s.groups.length;
  const needsKey = !s.provider.hasKey;
  const actions = [];
  if (needsGroup) {
    const add = link('수신 그룹 추가', '#new-group', 'action-link primary');
    add.prepend(glyph('plus'));
    actions.push(add);
  }
  if (needsKey) actions.push(link('AI 연결 설정', '#settings', 'action-link' + (needsGroup ? '' : ' primary')));
  let hint = 'AI 연결과 수신 그룹을 설정한 뒤 Instagram 릴스 탭에서 탐색을 시작하세요.';
  if (!needsGroup && !needsKey) {
    if (s.run?.status === 'running') {
      hint = '탐색 중인 릴스 자료를 수집하고 있습니다.';
    } else {
      hint = 'Instagram 릴스 탭에서 확장 팝업을 열고 탐색을 시작하세요.';
      const instagram = externalLink('Instagram 릴스 열기', 'https://www.instagram.com/reels/', 'action-link primary');
      instagram.append(glyph('arrow-up-right'));
      actions.push(instagram);
    }
  } else if (needsGroup && !needsKey) hint = '릴스를 받을 사람과 관심사를 수신 그룹에 등록하세요.';
  else if (!needsGroup && needsKey) hint = 'AI를 연결하면 탐색한 릴스 요약과 그룹별 분류 결과를 확인할 수 있습니다.';
  return emptyState('reels', '아직 시청한 릴스가 없습니다', hint, ...actions);
}

function table(headings, rows) {
  const head = el('tr', '', ...headings.map(title => {
    const th = el('th', '', title);
    th.scope = 'col';
    return th;
  }));
  const body = el('tbody');
  for (const row of rows) body.append(el('tr', '', ...row.map((cell, index) => {
    const td = el('td', '', cell);
    td.dataset.label = headings[index];
    return td;
  })));
  return el('div', 'table-wrap', el('table', '', el('thead', '', head), body));
}

function section(title, children, extra) {
  return el('section', 'section', el('div', 'section-head', el('h2', '', title), extra), children);
}

export function watches(s) {
  if (!s.reels.length) return watchEmpty(s);
  const rows = s.reels.flatMap(reel => reelVisits(reel).map((visit, i) => ({ reel, visit, index: i + 1 })));
  rows.sort((a,b) => b.visit.watchedAt - a.visit.watchedAt);
  return table(['릴스', '요약', '시청 시각', '분석 상태'], rows.map(({ reel, visit, index }) => {
    const source = el('div', '', reelLink(reel.id, visit.id));
    if (reel.testOnly) source.append(badge('테스트', 'warn'));
    if (reel.visits?.length > 1) source.append(el('div', 'subtle', index + '번째 시청'));
    return [source, excerpt(visit.summary), time(visit.watchedAt), status(visit.status)];
  }));
}

function excerpt(text = '') {
  return text ? text.slice(0, 140) + (text.length > 140 ? '…' : '') : '—';
}

function decisionBadge(decision) {
  if (decision.banned) return badge('금지 주제 제외', 'bad');
  return decision.match ? badge('선택', 'good') : badge('제외');
}

function feedbackControls(group, reel, visit, command) {
  if (!group || !visit.summary) return '—';
  const current = group.feedback?.find(e => e.reelId === reel.id && e.visitId === visit.id);
  const controls = el('div', 'actions');
  for (const [label, match] of [['적합', true], ['부적합', false], ['취소', null]]) {
    if (match === null && !current) continue;
    const button = action(label, b => {
      const cancel = match === false && !reel.testOnly ? '이 시청 기록의 해당 그룹 예약이 남아 있다면 취소합니다. ' : '';
      if (!confirm(cancel + '이 그룹의 대기 항목을 다시 검사하며 AI 비용이 발생할 수 있습니다. 피드백을 변경할까요?')) return;
      command(b, 'feedback', { groupId: group.id, expectedVersion: group.editVersion ?? 0,
        reelId: reel.id, visitId: visit.id, match }, '그룹의 분류 예시를 변경했습니다.');
    });
    if (match !== null) {
      button.setAttribute('aria-pressed', String(current?.match === match));
      button.disabled = current?.match === match;
    }
    controls.append(button);
  }
  return controls;
}

export function reelPage(s, reel, visit, command) {
  const visits = reelVisits(reel);
  const original = externalLink('원본 릴스 열기', 'https://www.instagram.com/reel/' + encodeURIComponent(reel.sourceId ?? reel.id) + '/', 'outbound');
  original.append(glyph('arrow-up-right'));
  const current = visit.id === (reel.visitId ?? visits.at(-1).id);
  const error = visit.error || (current && (reel.analysisError || reel.error));
  const info = el('div', 'surface', el('div', 'row split', status(visit.status), original),
    el('p', 'summary', visit.summary || '요약이 아직 없습니다.'), note('좋아요 ' + likes(visit.likes)));
  if (reel.testOnly) info.prepend(badge('테스트 기록 · 실제 발송 안 함', 'warn'));
  for (const text of visit.notes || []) if (typeof text === 'string') info.append(note(text));
  if (error) {
    info.append(el('p', 'feedback', error));
    if (visit.status === 'retryWait') info.append(note('자동 재시도 예정 · ' + time(visit.retryAt)));
    info.append(action(current ? '분석 다시 시도' : '시청 기록 분석 복구', b =>
      command(b, 'retryAnalysis', { reelId: reel.id, visitId: visit.id ?? 'original' }, '분석을 다시 요청했습니다.')));
  }
  const isFirstVisit = visit === visits[0] || !visit.id || visit.id === 'original';
  const decisions = reel.decisions.filter(d => d.visitId ? d.visitId === visit.id : isFirstVisit)
    .sort((a, b) => b.at - a.at);
  const displayed = new Set();
  const decisionRows = decisions.map(d => {
    const result = el('div', '', decisionBadge(d));
    if (reel.testOnly && d.match) result.append(note('예상 수신자 · ' + (d.previewNames?.join(', ') || '없음')));
    const group = s.groups.find(g => g.id === d.groupId);
    const controls = displayed.has(d.groupId) ? '—' : feedbackControls(group, reel, visit, command);
    displayed.add(d.groupId);
    return [groupLink(s, d.groupId, d.groupName), result, d.reason || '—',
      Number.isFinite(d.score) ? d.score + '점' : '—', time(d.at), controls];
  });
  const log = el('div', '', section('릴스 요약', info),
    section('그룹별 분류 결과', decisionRows.length ? table(['그룹', '결과', '근거', '적합도', '분류 시각', '관심사 피드백'], decisionRows) : blank('분류 결과가 아직 없습니다.')));
  if (decisionRows.length) log.append(note('그룹별로 최근 5개의 평가와 요약 일부를 다음 AI 요청에 포함합니다. 피드백은 금지 주제보다 우선하지 않습니다.'));
  if (reel.events.length) {
    const rows = [...reel.events].sort((a,b) => b.at - a.at).map(e => [time(e.at), groupLink(s, e.groupId, e.groupName), e.reason]);
    log.append(section('예약 변경 기록', table(['시각', '그룹', '내용'], rows)));
  }
  if (visits.length > 1) {
    const history = [...visits].reverse().map(v => {
      const timestamp = link(time(v.watchedAt), reelRoute(reel.id, v.id));
      if (v.id === visit.id) timestamp.setAttribute('aria-current', 'page');
      return [timestamp, excerpt(v.summary), status(v.status)];
    });
    log.append(section('이 릴스의 시청 기록', table(['시청 시각', '요약', '분석 상태'], history)));
  }
  return log;
}

export function schedule(s, group) {
  if (s.settings.testMode) return '테스트 모드 · 실제 발송 중지';
  if (s.settings.deliveryPaused) return '발송 일시정지';
  const now = Date.now();
  const available = s.schedules ? s.schedules[group.id] : groupSendAt(s, group, s.settings.globalMinMinutes, now);
  if (available == null) return '현재 발송 가능한 예약 없음';
  return '다음 전송 가능 ' + (available <= now ? '· 지금' : '· ' + time(available));
}

export function groupQueue(s, group, command) {
  const items = orderedItems(s, group.id);
  if (!items.length) return emptyState('queue', '대기 중인 릴스가 없습니다', '이 그룹의 관심사에 맞는 릴스가 들어오면 여기에 표시됩니다.');
  return table(['순위', '릴스', '등록 시각', '적합도', '좋아요', '상태', '예약 관리'], items.map((item, index) => {
    const stateCell = el('div', '', status(item.status));
    const plan = s.plans?.[item.id] ?? recipientPlan(s, item);
    if (item.status === 'approval' && (plan.reason || item.reason)) {
      stateCell.append(el('div', 'subtle', plan.reason || item.reason));
    }
    if (plan.pending.length) stateCell.append(el('div', 'subtle', '수신 예정 · ' + plan.pending.join(', ')));
    if (plan.deferred.length) stateCell.append(el('div', 'subtle', '일일 한도 도달 · ' + plan.deferred.join(', ')));
    for (const person of item.held || []) stateCell.append(el('div', 'subtle', person.name + ' · ' + person.reason));
    const data = { itemId: item.id };
    const actions = el('div', 'actions');
    if (item.status === 'approval') {
      const approve = action('전송 승인', b => {
        const names = [...plan.pending, ...plan.deferred].join(', ');
        if (confirm(`‘${group.name}’ 그룹의 ${names} 님에게 이 릴스의 예약 전송을 승인할까요?`)) {
          command(b, 'approve', { ...data, approvalVersion: item.approvalVersion }, '예약 전송을 승인했습니다.');
        }
      }, 'primary');
      approve.setAttribute('aria-label', group.name + '의 ' + item.reelId + ' 전송 승인');
      actions.append(approve);
    }
    if (item.status === 'held') actions.append(action('다시 확인', b => command(b, 'retry', data, '보류 수신자를 다시 확인합니다.')));
    const cancel = action('삭제', b => {
      if (confirm(`‘${group.name}’ 대기열에서 이 릴스의 남은 전송 예약을 삭제할까요?`)) command(b, 'cancel', data, '이 그룹의 전송 예약을 삭제했습니다.');
    }, 'danger-text');
    cancel.setAttribute('aria-label', group.name + '의 ' + item.reelId + ' 예약 삭제');
    cancel.disabled = s.active?.itemId === item.id && s.active.phase === 'authorized';
    actions.append(cancel);
    return [String(index + 1), reelLink(item.reelId, item.status === 'review' ? undefined : item.visitId),
      time(item.addedAt), item.score + '점', likes(item.likes), stateCell, actions];
  }));
}

export function queues(s, command) {
  if (!s.queue.length) return emptyState('queue', '대기 중인 릴스가 없습니다',
    s.groups.length ? '그룹 관심사에 맞는 릴스가 전송 순서대로 표시됩니다.' : '수신 그룹을 추가하면 관심사에 맞는 릴스를 예약 전송할 수 있습니다.',
    s.groups.length ? link('시청 릴스 보기', '#watch', 'action-link') : link('수신 그룹 추가', '#new-group', 'action-link primary'));
  const container = el('div');
  for (const group of s.groups.filter(g => s.queue.some(item => item.groupId === g.id))) {
    container.append(section(groupLink(s, group.id, group.name), groupQueue(s, group, command),
      note(priorities[group.priority] + ' · ' + schedule(s, group))));
  }
  return container;
}

export function deliveryLog(s) {
  if (!s.deliveries.length) return emptyState('send', '아직 전송 기록이 없습니다', '릴스가 발송되면 수신자별 전송 결과를 확인할 수 있습니다.',
    link('전체 대기열 보기', '#queue', 'action-link'));
  const rows = [...s.deliveries].sort((a,b) => b.at - a.at).map(d => [time(d.at), reelLink(d.reelId, d.visitId),
    groupLink(s, d.groupId, d.groupName), d.name, status(d.status), d.reason || '—']);
  return table(['시각', '릴스', '그룹', '수신자', '결과', '사유'], rows);
}

export function groupHistory(s, group) {
  const records = [...s.deliveries].filter(d => d.groupId === group.id).sort((a,b) => b.at - a.at);
  if (!records.length) return emptyState('send', '이 그룹의 전송 기록이 없습니다', '발송한 릴스와 수신자별 처리 결과가 여기에 표시됩니다.');
  const byReel = new Map();
  for (const record of records) {
    if (!byReel.has(record.reelId)) byReel.set(record.reelId, []);
    byReel.get(record.reelId).push(record);
  }
  const out = el('div');
  for (const [id, entries] of byReel) {
    const lastByName = new Map();
    for (const d of entries) if (!lastByName.has(d.name)) lastByName.set(d.name, d);
    const counts = new Map();
    for (const { status: result } of lastByName.values()) counts.set(result, (counts.get(result) || 0) + 1);
    const labels = [...counts].map(([key,count]) => (statuses[key] || key) + ' ' + count + '명').join(' · ');
    const details = el('details', 'record',
      el('summary', 'record-head', el('span', 'reel-thumb', glyph('reels')),
        el('span', 'record-title', el('strong', '', id), el('small', '', labels)), el('span', 'meta', time(entries[0].at)), glyph('chevron-right')),
      el('div', 'record-body', reelLink(id, entries[0].visitId),
        table(['수신자', '전송 결과', '사유', '시각'], entries.map(d => [d.name, status(d.status), d.reason || '—',
          d.visitId ? link(time(d.at), reelRoute(id, d.visitId)) : time(d.at)]))));
    details.dataset.reel = id;
    out.append(details);
  }
  return out;
}

export function groupInfo(group) {
  return group.members.length + '명 · 전송 간격 ' + group.minMinutes + '–' + group.maxMinutes + '분 · ' + priorities[group.priority];
}
