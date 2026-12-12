// Run with node tests/browser-smoke.mjs. Set CHROME_PATH to override the Chromium executable.
// A separate profile, an unreachable proxy and intercepted fixture responses isolate the test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';

const extension = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL('../extension', import.meta.url));
const browser = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(candidate => candidate && existsSync(candidate));
assert.ok(browser, 'Set CHROME_PATH to an installed Chromium executable.');

const profile = await mkdtemp(path.join(os.tmpdir(), 'reel-extension-smoke-'));
const chrome = spawn(browser, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--disable-component-update', '--disable-sync', '--proxy-server=http://127.0.0.1:9', '--disable-quic',
  '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const closed = once(chrome, 'close');
let sequence = 0;
const pending = new Map();
let buffer = '';
let protocolError;
const sessions = new Map();
let shareDialog;
const sendClicks = [];
const fixtureUrls = [];
const analysisRequests = [];
const unexpectedRequests = [];
const selectedModel = 'gpt-6.2-astra';
const selectedTier = 'ultrafast';

function command(method, params = {}, sessionId) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out: ' + method)), 15000);
    pending.set(id, response => {
      clearTimeout(timer);
      if (response.error) reject(new Error(method + ': ' + response.error.message));
      else resolve(response.result);
    });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}

// The simulated dialog stays open after Send and never shows a delivery notification.
const fixture = `<!doctype html><meta charset="utf-8"><main><article>
<video width="360" height="360"></video><a href="/reel/ReelSmoke/">Original</a>
<h1 data-testid="post-caption">공원에서 달리는 장면</h1>
<div>
  <div>
    <span><div><div role="button"><div><span><svg width="24" height="24" role="img" aria-label="좋아요"><title>좋아요</title></svg></span></div></div></div></span>
    <div role="button"><div><div><div><span dir="auto"><span>81</span></span></div></div></div></div>
  </div>
  <div><button aria-label="Comment">Comment</button><span dir="auto"><span>4</span></span></div>
  <div><button aria-label="리포스트">리포스트</button><span dir="auto"><span>23</span></span></div>
  <div><button id="share"><svg width="24" height="24" aria-label="Share reel"></svg>Share</button><span dir="auto"><span>230</span></span></div>
</div>
</article></main><script>
share.onclick = () => {
  const dialog = document.createElement('div');
  dialog.setAttribute('role','dialog'); dialog.setAttribute('aria-label','Share'); dialog.setAttribute('aria-modal','true');
  dialog.innerHTML = '<input name="queryBox"><div role="listbox" aria-multiselectable="true"></div><button id="send" disabled>Send separately to 2 people</button>';
  const roster = dialog.querySelector('[role=listbox]');
  roster.setAttribute('aria-busy','true');
  const button = dialog.querySelector('#send');
  ['Alice','Bob','Duplicate','Duplicate','Unavailable','Blocked'].forEach((name,i) => {
    const row = document.createElement('label');
    row.setAttribute('role','option'); row.setAttribute('aria-selected','false');
    const box = document.createElement('input');
    box.type = 'checkbox'; box.name = 'IGDRecipientContactSearchResultCheckbox';
    box.setAttribute('aria-label', name); box.value = String(i+1);
    if (name === 'Blocked') row.setAttribute('aria-disabled','true');
    if (name === 'Unavailable') box.disabled = true;
    box.onchange = () => { row.setAttribute('aria-selected', String(box.checked)); button.disabled = roster.querySelectorAll(':checked').length !== 2; };
    row.append(box,name); roster.append(row);
  });
  button.onclick = () => {
    const names = [...roster.querySelectorAll(':checked')].map(b => b.getAttribute('aria-label')).join(',');
    console.log('SIMULATED_SEND', names, document.hasFocus(), document.visibilityState);
  };
  document.body.append(dialog);
  console.log('SIMULATED_SHARE_OPEN', document.hasFocus(), document.visibilityState);
};</script>`;

async function event(message) {
  const { method, params, sessionId } = message;
  if (method === 'Target.attachedToTarget') {
    const child = params.sessionId;
    const info = params.targetInfo;
    sessions.set(info.targetId, child);
    if (info.type === 'page') await command('Runtime.enable', {}, child);
    await command('Runtime.runIfWaitingForDebugger', {}, child);
  }
  if (method === 'Fetch.requestPaused') {
    const url = params.request.url;
    if (url === 'https://www.instagram.com/reel/ReelSmoke/' && params.resourceType === 'Document') {
      fixtureUrls.push(url);
      await command('Fetch.fulfillRequest', {
        requestId: params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }], body: Buffer.from(fixture).toString('base64'),
      }, sessionId);
    } else if (url === 'https://api.openai.com/v1/responses' && params.request.method === 'POST') {
      const request = JSON.parse(params.request.postData);
      const format = request.text.format.name;
      const summary = format === 'reel_summary';
      analysisRequests.push({
        format, input: request.input[0].content[0].text,
        model: request.model, tier: request.service_tier, effort: request.reasoning?.effort,
      });
      const data = summary ? { summary: '공원 달리기', evidence: '캡션에 달리기가 나옵니다.' } :
        { match: true, banned: false, score: 90, reason: '캡션에 달리기가 나옵니다.',
          ...(request.text.format.schema.required.includes('uncertain') && { uncertain: false }) };
      const body = { status: 'completed', usage: { input_tokens: 800, output_tokens: 100 },
        output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(data) }] }] };
      await command('Fetch.fulfillRequest', {
        requestId: params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64'),
      }, sessionId);
    } else {
      if (url !== 'https://www.instagram.com/favicon.ico') unexpectedRequests.push(url);
      await command('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }, sessionId);
    }
  }
  if (method === 'Runtime.consoleAPICalled') {
    const [name, ...values] = params.args.map(arg => arg.value);
    if (name === 'SIMULATED_SHARE_OPEN') shareDialog = { sessionId, focus: values };
    if (name === 'SIMULATED_SEND') sendClicks.push({ sessionId, values, at: performance.now() });
  }
  if (method === 'Target.detachedFromTarget' && shareDialog?.sessionId === params.sessionId) {
    shareDialog.closedAt = performance.now();
  }
}

chrome.stdio[4].setEncoding('utf8').on('data', data => {
  buffer += data;
  let end;
  while ((end = buffer.indexOf('\0')) >= 0) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    } else event(message).catch(error => { protocolError = error; });
  }
});

async function until(fn, detail) {
  const deadline = Date.now() + 18000;
  while (Date.now() < deadline && chrome.exitCode === null) {
    if (protocolError) throw protocolError;
    const value = await fn();
    if (value) return value;
    await pause(100);
  }
  throw new Error('Timed out waiting for ' + detail);
}

async function page(url) {
  const { targetId } = await command('Target.createTarget', { url });
  return until(() => sessions.get(targetId), url);
}

async function evaluate(sessionId, expression) {
  const { result, exceptionDetails } = await command('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  }, sessionId);
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}

async function checkToolbarPopup(management, fullTab, popupUrl) {
  await evaluate(management, 'chrome.action.openPopup()');
  const target = await until(async () => {
    const { targetInfos } = await command('Target.getTargets');
    return targetInfos.find(info => info.url === popupUrl && sessions.has(info.targetId) && sessions.get(info.targetId) !== fullTab);
  }, 'native toolbar popup');
  try {
    const session = sessions.get(target.targetId);
    await until(() => evaluate(session, "document.querySelector('#run-status')?.textContent === '시작 전'"), 'initialized toolbar popup');
    const { width, scrollWidth, height, increment, decrement, minimum } = await evaluate(session, `(() => {
      const input = document.querySelector('#scan-limit');
      const more = document.querySelector('#more');
      const less = document.querySelector('#less');
      const initial = input.valueAsNumber;
      more.click();
      const increment = input.valueAsNumber - initial;
      less.click();
      const decrement = input.valueAsNumber - initial;
      input.value = '1';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth, height: document.body.scrollHeight,
        increment, decrement, minimum: less.disabled };
    })()`);
    // A viewport-relative width can collapse Chrome's intrinsic action popup while a full browser tab looks fine.
    assert.ok(width >= 320, 'native toolbar popup collapsed to ' + width + 'px');
    assert.ok(scrollWidth <= width + 1, 'toolbar popup overflow');
    assert.ok(height <= 600, 'toolbar popup is taller than 600px: ' + height);
    console.log('Toolbar popup ' + width + ' × ' + height + ' px');
    assert.deepEqual([increment, decrement, minimum], [1, 0, true]);
  } finally {
    await command('Target.closeTarget', { targetId: target.targetId });
  }
}

async function select(sessionId, name, value) {
  await evaluate(sessionId, `(() => {
    const field = document.querySelector('select[name=' + ${JSON.stringify(name)} + ']');
    field.value = ${JSON.stringify(value)};
    if (field.value !== ${JSON.stringify(value)}) throw new Error('Missing option for ' + field.name);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function checkModelSettings(management) {
  await evaluate(management, "document.querySelector('a[href=\"#settings\"]').click()");
  await until(() => evaluate(management, "!!document.querySelector('select[name=serviceTier]')"), 'AI model and tier controls');
  const options = name => evaluate(management,
    `Array.from(document.querySelector('select[name=${name}]').options, option => option.value).sort()`);
  const getTier = () => evaluate(management, "document.querySelector('select[name=serviceTier]').value");
  assert.deepEqual(await options('model'), ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol']);
  for (const model of ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6-luna']) {
    await select(management, 'model', model);
    const supportsUltrafast = model.startsWith('gpt-6.2');
    assert.deepEqual(await options('serviceTier'), supportsUltrafast ? ['default', 'fast', 'ultrafast'] : ['default', 'fast']);
    if (supportsUltrafast) await select(management, 'serviceTier', 'ultrafast');
    else assert.equal(await getTier(), 'default', 'switching model must replace the unsupported tier');
  }
  await select(management, 'model', selectedModel);
  await select(management, 'serviceTier', selectedTier);
  const sourceError = await evaluate(management, `(() => {
    const form = document.querySelector('input[name=scanLimit]').form;
    form.elements.scanLimit.value = '1';
    form.elements.scanSeconds.value = '1';
    for (const option of form.querySelectorAll('input[type=checkbox]:checked')) option.click();
    form.requestSubmit();
    return form.querySelector('[role=alert]').textContent;
  })()`);
  assert.equal(sourceError, '분석에 사용할 자료를 하나 이상 선택하세요.');
  await evaluate(management, `(() => {
    const caption = document.querySelector('input[name=caption]');
    caption.click();
    caption.form.requestSubmit();
  })()`);
  await until(() => evaluate(management, `(async () => {
    const { state } = await chrome.runtime.sendMessage({ type: 'ui:get' });
    return state.settings.scanLimit === 1 && state.settings.scanSeconds === 1
      && state.settings.sources.caption && !state.settings.sources.frame
      && !document.querySelector('input[name=caption]').form.querySelector('button').disabled;
  })()`), 'saved capture settings');
  assert.equal(await getTier(), selectedTier, 'saving capture settings must preserve the unsaved AI settings');
  await evaluate(management, `(() => {
    const key = document.querySelector('input[name=apiKey]');
    key.value = 'fixture-only';
    key.dispatchEvent(new Event('input', { bubbles: true }));
    key.form.requestSubmit();
  })()`);
  await until(() => evaluate(management,
    `chrome.runtime.sendMessage({type:'ui:get'}).then(({state}) => state.provider.hasKey
       && state.provider.model === '${selectedModel}' && state.provider.serviceTier === '${selectedTier}')`), 'saved model and tier');
  await evaluate(management, 'window.beforeSmokeReload = true');
  await command('Page.reload', {}, management);
  await until(() => evaluate(management,
    "!window.beforeSmokeReload && !!document.querySelector('select[name=serviceTier]')"), 'reloaded settings');
  assert.equal(await evaluate(management, "document.querySelector('select[name=model]').value"), selectedModel);
  assert.equal(await getTier(), selectedTier);
}

async function checkUncertainDisabledRows(management, watching, url) {
  const [tab] = await evaluate(management, 'chrome.tabs.query({ url: ' + JSON.stringify(url) + ' })');
  await command('Page.bringToFront', {}, watching);
  for (const state of ['checked', 'indeterminate', 'disagrees']) {
    await evaluate(watching, `document.querySelector('#share').addEventListener('click', () => {
      const roster = document.querySelector('[role=listbox]');
      roster.removeAttribute('aria-busy');
      const box = roster.querySelector('input:disabled');
      const state = ${JSON.stringify(state)};
      if (state === 'checked') box.checked = true;
      if (state === 'indeterminate') box.indeterminate = true;
      if (state !== 'indeterminate') box.closest('[role=option]').setAttribute('aria-selected', 'true');
    }, { once: true })`);
    const reply = await evaluate(management, `chrome.tabs.sendMessage(${tab.id}, {
      type: 'delivery.send', token: 'fixture', reelId: 'ReelSmoke', names: ['Alice']
    })`);
    assert.equal(reply.status, 'held', state);
    assert.equal(reply.reason, '빈 수신자 선택 목록을 확인할 수 없습니다.', state);
    assert.equal(await evaluate(watching, `(() => {
      const dialog = document.querySelector('[role=dialog]');
      const alice = dialog.querySelector('[aria-label="Alice"]').checked;
      dialog.remove();
      return alice;
    })()`), false, state);
  }
}

async function checkDeliveryControls(management, popup, watching) {
  await evaluate(popup, 'window.confirm = () => true');
  const state = () => evaluate(popup, "chrome.runtime.sendMessage({type:'ui:get'}).then(r => r.state)");
  async function toggle(id, key, expected) {
    const selector = JSON.stringify('#' + id);
    await until(() => evaluate(popup, '!document.querySelector(' + selector + ').disabled'), id);
    await evaluate(popup, 'document.querySelector(' + selector + ').click()');
    await until(async () => (await state()).settings[key] === expected, key + ' = ' + expected);
  }
  async function start() {
    await command('Page.bringToFront', {}, watching);
    const reply = await evaluate(popup, "chrome.runtime.sendMessage({type:'ui:start'})");
    assert.ok(reply.ok, JSON.stringify(reply));
  }
  await toggle('delivery-toggle', 'deliveryPaused', true);
  await evaluate(management, `(() => {
    document.querySelector('#page-actions button').click();
    const form = document.querySelector('#group-form');
    form.elements.members.value = 'Carol';
    form.elements.requireApproval.value = 'manual';
    form.elements.minScore.value = '80';
    form.requestSubmit();
  })()`);
  await until(async () => (await state()).groups[0].requireApproval, 'manual delivery group');
  assert.equal((await state()).groups[0].minScore, 80);

  await toggle('test-mode', 'testMode', true);
  await start();
  const preview = await until(async () => (await state()).reels.find(r => r.testOnly && r.status === 'done'), 'test preview');
  assert.deepEqual(preview.decisions[0].previewNames, ['Carol']);
  assert.equal((await state()).queue.length, 0);
  await toggle('test-mode', 'testMode', false);
  assert.equal((await state()).settings.deliveryPaused, true);
  await start();
  await until(() => evaluate(management, '!!document.querySelector(\'button[aria-label$="전송 승인"]\')'), 'pending approval');
  assert.equal((await state()).queue[0].status, 'approval');

  const saved = await evaluate(management, `(() => {
    const localTime = offset => {
      const date = new Date(Date.now() + offset * 3600000);
      return [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
    };
    return chrome.runtime.sendMessage({type:'ui:settings', settings:{ quietStart: localTime(-2), quietEnd: localTime(2) }});
  })()`);
  assert.ok(saved.ok, JSON.stringify(saved));
  await toggle('delivery-toggle', 'deliveryPaused', false);
  await evaluate(management, 'document.querySelector(\'button[aria-label$="전송 승인"]\').click()');
  await until(() => evaluate(management, `chrome.runtime.sendMessage({type:'ui:get', mode:'queue'}).then(({state}) =>
    state.queue[0]?.status === 'ready' && !state.active && state.schedules[state.groups[0].id] > Date.now())`), 'quiet hours after approval');
  assert.equal(sendClicks.length, 1, 'test, manual review and quiet hours must not click Send');
  await evaluate(management, 'document.querySelector(\'button[aria-label$="예약 삭제"]\').click()');
  await until(async () => !(await state()).queue.length, 'final cancellation');
}

async function screenshot(session, name, width, height) {
  if (!process.env.REEL_SCREENSHOT_DIR) return;
  await command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, session);
  await evaluate(session, 'window.scrollTo(0, 0)');
  const { data } = await command('Page.captureScreenshot', { format: 'png' }, session);
  await writeFile(path.join(process.env.REEL_SCREENSHOT_DIR, name + '.png'), Buffer.from(data, 'base64'));
  await command('Emulation.clearDeviceMetricsOverride', {}, session);
}

async function checkUsageSettings(management, popup, watching) {
  const ui = (type, payload = {}) => evaluate(management,
    'chrome.runtime.sendMessage(' + JSON.stringify({ type: 'ui:' + type, ...payload }) + ')');
  const state = async () => (await ui('get', { mode: 'settings' })).state;
  const first = await state();
  assert.equal(first.usage.today.calls, analysisRequests.length);
  assert.equal(first.usage.today.inputTokens, 800 * analysisRequests.length);
  assert.equal(first.usage.today.estimated, 0);
  assert.equal(first.usage.run.calls, 0, 'identical rewatch reuses analysis even after member edits');
  assert.equal((await ui('settings', { settings: { quietStart: '23:00', quietEnd: '' } })).ok, false);
  await evaluate(management, "location.hash = 'watch'");
  await until(() => evaluate(management, "!!document.querySelector('a[href^=\"#reel/test%3A\"]')"), 'test history entry');
  await evaluate(management, "document.querySelector('a[href^=\"#reel/test%3A\"]').click()");
  await until(() => evaluate(management, "document.body.innerText.includes('예상 수신자')"), 'test detail preview');
  assert.equal(await evaluate(management, "document.querySelector('.outbound').href"), 'https://www.instagram.com/reel/ReelSmoke/');
  await evaluate(management, "document.querySelector('button[aria-pressed]').click()");
  await until(async () => (await state()).groups[0].feedback?.length, 'positive feedback');
  await until(() => evaluate(management, "!!document.querySelector('button[aria-pressed=true]')"), 'selected feedback');
  await screenshot(management, 'preview-record', 1260, 800);
  await evaluate(management, "location.hash = 'settings'");
  await until(() => evaluate(management, "!!document.querySelector('[name=dailyBudget]')"), 'budget settings');
  await evaluate(management, `(() => {
    const form = document.querySelector('[name=dailyBudget]').form;
    form.elements.dailyBudget.value = '0.00001';
    form.elements.monthlyBudget.value = '5';
    form.elements.retentionDays.value = '30';
    form.requestSubmit();
  })()`);
  await until(async () => (await state()).usage.blocked, 'budget reached');
  assert.equal((await state()).settings.retentionDays, 30);
  await command('Page.bringToFront', {}, watching);
  assert.equal((await ui('start')).ok, false);
  await evaluate(management, `(() => {
    const form = document.querySelector('[name=dailyBudget]').form;
    form.elements.dailyBudget.value = '1';
    form.requestSubmit();
  })()`);
  await until(async () => !(await state()).usage.blocked, 'budget increased');
  await evaluate(management, `(() => {
    const auto = document.querySelector('[name=autoModel]');
    auto.click();
    auto.form.requestSubmit();
  })()`);
  await until(async () => (await state()).settings.autoModel, 'automatic model selection');
  await evaluate(management, `(() => {
    const form = document.querySelector('[name=dailyLimit]').form;
    form.elements.dailyLimit.value = '3';
    form.elements.quietStart.value = '22:00';
    form.elements.quietEnd.value = '08:00';
    form.requestSubmit();
  })()`);
  await until(async () => (await state()).settings.dailyLimit === 3, 'daily recipient limit');
  assert.equal((await state()).settings.quietStart, '22:00');
  assert.ok((await ui('settings', { settings: { testMode: true } })).ok);
  const before = analysisRequests.length;
  assert.ok((await ui('start')).ok);
  await until(async () => (await state()).usage.run.calls === 2 && (await state()).pendingCount === 0, 'auto test run');
  assert.deepEqual(analysisRequests.slice(before).map(r => r.model), ['gpt-6-luna','gpt-6-luna']);
  const payload = JSON.parse(analysisRequests.at(-1).input);
  assert.deepEqual(payload.feedback, [{ summary: '공원 달리기', match: true }]);
  assert.equal(sendClicks.length, 1);
  await until(() => evaluate(popup, "document.querySelector('#test-mode').checked && !document.querySelector('#cost-estimate').hidden"), 'test cost estimate');
  await screenshot(popup, 'popup', 383, 600);
  await screenshot(management, 'settings', 1160, 2030);
  // Another window tightens the daily budget while the monthly budget is being edited.
  await evaluate(management, `(() => {
    const monthly = document.querySelector('[name=monthlyBudget]');
    monthly.value = '3';
    monthly.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.ok((await ui('settings', { settings: { dailyBudget: 0.5 } })).ok);
  await evaluate(management, "document.querySelector('[name=monthlyBudget]').form.requestSubmit()");
  await until(async () => (await state()).settings.monthlyBudget === 3, 'concurrent budget edits');
  assert.equal((await state()).settings.dailyBudget, 0.5);
}

try {
  await command('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }] });
  await command('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const { id } = await command('Extensions.loadUnpacked', { path: extension });
  const prefix = 'chrome-extension://' + id + '/';
  const popup = await page(prefix + 'popup.html');
  await until(() => evaluate(popup, "document.querySelector('#run-status')?.textContent === '시작 전'"), 'initialized popup and service worker');
  const management = await page(prefix + 'manage.html');
  await until(() => evaluate(management, "document.querySelector('#view')?.getAttribute('aria-busy') === 'false'"), 'management view');
  assert.equal(await evaluate(management, "document.querySelector('#page-title').textContent"), '시청 릴스');
  await checkToolbarPopup(management, popup, prefix + 'popup.html');
  await checkModelSettings(management);

  await evaluate(management, `(() => {
    document.querySelector('#add-group').click();
    const form = document.querySelector('#group-form');
    const values = { name: '테스트', members: ['Alice','Bob','Duplicate','Missing','Blocked'].join('\\n'),
      interest: '달리기', minMinutes: 0, maxMinutes: 0 };
    for (const [name, value] of Object.entries(values)) form.elements.namedItem(name).value = value;
    form.requestSubmit();
  })()`);
  await until(() => evaluate(management, "document.querySelector('#page-title').textContent === '테스트' && !document.querySelector('#group-dialog').open"), 'saved group');
  const url = 'https://www.instagram.com/reel/ReelSmoke/';
  const watching = await page(url);
  await until(() => evaluate(watching, "Boolean(document.querySelector('#share'))"), 'watch tab ready');
  const start = await evaluate(popup, "chrome.runtime.sendMessage({type:'ui:start'})");
  assert.ok(start?.ok, JSON.stringify(start));
  await until(() => shareDialog, 'focused sender opening the share dialog');
  assert.notEqual(shareDialog.sessionId, watching);
  assert.deepEqual(shareDialog.focus, [true, 'visible']);
  // Minimize the actual sender window while Instagram is loading recipients.
  const senderWindowId = await evaluate(management, `(async () => {
    const [sender] = await chrome.windows.getAll({ windowTypes: ['popup'] });
    const minimized = await chrome.windows.update(sender.id, { state: 'minimized' });
    return minimized.state === 'minimized' && minimized.id;
  })()`);
  assert.ok(senderWindowId, 'sender window did not enter the minimized state');
  await evaluate(shareDialog.sessionId, "document.querySelector('[role=listbox]').removeAttribute('aria-busy')");
  await until(() => sendClicks.length, 'send click after restoring the sender');
  assert.equal(await evaluate(management, `chrome.windows.get(${senderWindowId}).then(win => win.state)`), 'normal');
  const deliveries = await until(() => evaluate(management, `(async () => {
    const {app} = await chrome.storage.local.get('app');
    return app.deliveries.length && !app.active ? app.deliveries : null;
  })()`), 'persisted delivery result');
  const sent = deliveries.filter(d => d.status === 'sent').map(d => d.name);
  assert.deepEqual(sent, ['Alice','Bob'], JSON.stringify({ fixtureUrls, unexpectedRequests, deliveries }));
  assert.deepEqual(deliveries.filter(d => d.status === 'held').map(d => d.name), ['Duplicate','Missing','Blocked']);
  assert.deepEqual(analysisRequests.map(request => request.format), ['reel_summary', 'reel_group']);
  for (const request of analysisRequests) {
    assert.equal(request.model, selectedModel);
    assert.equal(request.tier, selectedTier);
    assert.equal(request.effort, 'low');
  }
  assert.ok(analysisRequests.every(request => request.input.includes('달리') || request.input.includes('달리는')));
  assert.deepEqual(fixtureUrls, [url, url]);
  const state = await evaluate(management, "chrome.runtime.sendMessage({ type:'ui:get' }).then(reply => reply.state)");
  assert.equal(state.run.status, 'completed');
  assert.equal(state.run.count, 1);
  assert.equal(state.reels[0].likes, 81);
  assert.equal(state.reels[0].visits[0].likes, 81);
  assert.equal(state.queue[0].likes, 81);
  assert.equal(state.queue[0].status, 'held');
  await until(() => shareDialog.closedAt, 'temporary sender closing');
  assert.equal(sendClicks.length, 1);
  assert.equal(sendClicks[0].sessionId, shareDialog.sessionId);
  assert.deepEqual(sendClicks[0].values, ['Alice,Bob', true, 'visible']);
  assert.ok(shareDialog.closedAt - sendClicks[0].at >= 1500, 'sender closed too soon after the click');
  await until(() => evaluate(management,
    `chrome.windows.getAll().then(wins => !wins.some(win => win.id === ${senderWindowId}))`), 'sender window closing');
  assert.equal(await evaluate(watching, 'location.href'), url);
  await checkUncertainDisabledRows(management, watching, url);
  assert.equal(sendClicks.length, 1, 'uncertain disabled selections must never send');
  await until(() => evaluate(management, "!!document.querySelector('button[aria-label$=\"예약 삭제\"]')"), 'held reservation in group view');
  await evaluate(management, `window.confirm = () => true;
    document.querySelector('button[aria-label$="예약 삭제"]').click()`);
  await until(() => evaluate(management, "chrome.runtime.sendMessage({type:'ui:get'}).then(({state}) => !state.queue.length && state.reels[0].events.some(e => e.type === 'deleted'))"), 'reservation cancelled from the group view');
  await checkDeliveryControls(management, popup, watching);
  await checkUsageSettings(management, popup, watching);
  assert.deepEqual(unexpectedRequests, []);
  console.log('PASS: popup and management, model/tier persistence, capture, AI requests, queue drain, focused send, held recipients, pause, test mode, approval, quiet hours, budgets, caching and feedback.');
} finally {
  await command('Browser.close').catch(() => chrome.kill());
  await closed;
  const ownedDirectory = path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith('reel-extension-smoke-');
  if (ownedDirectory) await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
