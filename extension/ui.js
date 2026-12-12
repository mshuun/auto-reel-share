export async function request(type, data = {}) {
  const result = await chrome.runtime.sendMessage({ type: 'ui:' + type, ...data });
  if (!result?.ok) throw new Error(result?.error || '확장 프로그램에서 응답을 받지 못했습니다.');
  return result;
}

// Suppress late snapshots when a newer read already started.
export function observe(render, report, options = () => ({})) {
  let version = 0;
  let timer;
  async function refresh() {
    const current = ++version;
    try {
      const { state } = await request('get', options());
      if (current === version) render(state);
    } catch (error) {
      if (current === version) report(error);
    }
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || timer || (!changes.app && !changes.providerKey)) return;
    timer = setTimeout(() => { timer = undefined; refresh(); }, 120);
  });
  refresh();
  return refresh;
}

export const sourceNames = {
  caption: '캡션', frame: '대표 장면 1장', comments: '댓글', extraFrames: '추가 장면 (재생 중 최대 3장)', audio: '음성 (재생 구간 약 12초)',
};

export function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter(value => value !== undefined && value !== null));
  return node;
}

export function link(text, href, className) {
  const a = el('a', className, text);
  a.href = href;
  return a;
}

export function externalLink(text, href, className) {
  const anchor = link(text, href, className);
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  return anchor;
}

// Older records kept the first visit's display fields on the reel itself.
export function reelVisits(reel) {
  if (reel.visits?.length) return reel.visits;
  const { watchedAt, summary, status, analysisError, error, retryAt, likes, notes } = reel;
  return [{ watchedAt, summary, status, error: analysisError || error, retryAt, likes, notes }];
}

export function glyph(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  icon.setAttribute('class', 'glyph');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', 'icons/ui.svg#' + name);
  icon.append(use);
  return icon;
}
