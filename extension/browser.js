const origin = 'https://www.instagram.com';
const scripts = ['instagram-dom.js', 'capture.js', 'instagram-send.js'];
export function isInstagram(url) {
  try { return new URL(url).origin === origin; } catch { return false; }
}
export function reelUrl(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new Error('릴스 ID를 확인할 수 없습니다.');
  return origin + '/reel/' + id + '/';
}
export function permalinkMatches(url, id) {
  if (!isInstagram(url)) return false;
  const match = new URL(url).pathname.match(/^\/(?:[\w.]+\/)?reels?\/([\w-]+)\/?$/);
  return Boolean(match && match[1] === id);
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export function tabRequest(tabId, message, timeoutMs) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Instagram 탭의 응답 시간이 초과되었습니다.')), Math.min(timeoutMs, 2147483647));
  });
  return Promise.race([chrome.tabs.sendMessage(tabId, message, { frameId: 0 }), deadline])
    .finally(() => clearTimeout(timer));
}
export async function startCapture(tabId, run) {
  const message = { type: 'capture.start', runId: run.id, intervalSeconds: run.seconds, sources: run.sources };
  let result;
  try { result = await tabRequest(tabId, message, 8000); }
  catch (error) {
    if (!/receiving end does not exist|could not establish connection/i.test(error.message)) throw error;
    const tab = await chrome.tabs.get(tabId);
    if (!isInstagram(tab.url)) throw new Error('로그인한 Instagram 릴스 탭에서 시작해 주세요.');
    await chrome.scripting.executeScript({ target: { tabId }, files: scripts });
    result = await tabRequest(tabId, message, 8000);
  }
  if (!result?.ok) throw new Error(result?.error || '탐색을 시작할 수 없습니다.');
}

async function openDeliveryWindow(url) {
  const win = await chrome.windows.create({ url, type: 'popup', focused: true });
  if (win?.id == null) throw new Error('발송 창을 열 수 없습니다.');
  const tab = win.tabs?.[0] ?? (await chrome.tabs.query({ windowId: win.id }))[0];
  if (tab?.id == null) throw new Error('발송 창의 릴스 탭을 찾을 수 없습니다.');
  return tab;
}

export async function focusDeliveryTab(tabId) {
  const tab = await chrome.tabs.update(tabId, { active: true });
  const win = await chrome.windows.get(tab.windowId);
  const update = win.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true };
  await chrome.windows.update(tab.windowId, update);
}

export async function originalTab(id, action, { forDelivery = false } = {}) {
  const url = reelUrl(id);
  const { id: tabId, windowId } = forDelivery
    ? await openDeliveryWindow(url)
    : await chrome.tabs.create({ url, active: false });
  try {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete' && !tab.pendingUrl && tab.url && tab.url !== 'about:blank') {
        if (!permalinkMatches(tab.url, id)) throw new Error('발송용 탭의 원본 링크를 확인할 수 없습니다.');
        // Chrome can report complete before document_idle installs its listeners.
        // Each content script is idempotent; install before the single send request.
        await chrome.scripting.executeScript({ target: { tabId }, files: scripts });
        if (forDelivery) await focusDeliveryTab(tabId);
        return await action(tabId);
      }
      await pause(200);
    }
    throw new Error('릴스 원본을 여는 시간이 초과되었습니다.');
  } finally {
    // A tab that the user navigated elsewhere is no longer ours to close.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const destination = tab?.pendingUrl || tab?.url;
    const path = isInstagram(destination) ? new URL(destination).pathname : '';
    const loginRedirect = /^\/(?:accounts\/login|challenge|accounts\/suspended)\//.test(path);
    const shareRedirect = forDelivery && path.startsWith('/direct/');
    if (tab && tab.windowId === windowId && (permalinkMatches(destination, id) || loginRedirect || shareRedirect)) {
      await chrome.tabs.remove(tabId).catch(() => {});
    }
  }
}

const likeReads = new Map();
export function enrollmentLikes(id, discoveryTabId) {
  if (likeReads.has(id)) return likeReads.get(id);
  const request = (async () => {
    const message = { type: 'delivery.likes', reelId: id };
    const get = tabId => tabRequest(tabId, message, 6000);
    if (discoveryTabId != null) {
      const current = await get(discoveryTabId).catch(() => null);
      if (current?.ok) return current.likes;
    }
    const original = await originalTab(id, get);
    return original?.ok ? original.likes : null;
  })().catch(() => null).finally(() => likeReads.delete(id));
  likeReads.set(id, request);
  return request;
}
