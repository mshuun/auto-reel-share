import test from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../extension/engine.js';

const urlFor = id => 'https://www.instagram.com/reel/' + id + '/';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 800; i++) {
    if (check()) return;
    await pause(10);
  }
  assert.ok(check(), 'worker did not reach expected state');
}

test('worker persists captures before advancing and drains late classifications through the original tabs', async t => {
  const data = {};
  const sent = [];
  const tabs = new Map([[1, { id: 1, windowId: 1, url: urlFor('first'), active: true, status: 'complete' }]]);
  const windows = new Map([[1, { id: 1, state: 'normal', focused: true }]]);
  const extensionId = 'fixture';
  const popup = { id: extensionId, url: 'chrome-extension://fixture/popup.html' };
  let receive;
  let lastRun;
  let serial = 1;
  let finishSlowSummary;
  const slowSummary = new Promise(resolve => { finishSlowSummary = resolve; });
  const unusedEvent = { addListener() {} };
  const ask = (message, sender = popup) => new Promise((resolve, reject) => {
    if (receive(message, sender, resolve) !== true) reject(new Error('message rejected'));
  });
  const fromTab = id => ({ id: extensionId, frameId: 0, url: tabs.get(id).url, tab: tabs.get(id) });
  globalThis.chrome = {
    runtime: {
      id: extensionId, getURL: p => 'chrome-extension://fixture/' + p,
      getPlatformInfo: async () => ({}), onStartup: unusedEvent,
      onMessage: { addListener(fn) { receive = fn; } }
    },
    storage: { local: {
      setAccessLevel: async () => {}, get: async keys => Object.fromEntries([keys].flat().map(k => [k, structuredClone(data[k])])),
      set: async items => Object.assign(data, structuredClone(items)), remove: async key => { delete data[key]; }
    } },
    alarms: { get: async () => undefined, create: async () => {}, onAlarm: unusedEvent },
    scripting: { executeScript: async () => {} },
    windows: {
      create: async ({ url, type, focused }) => {
        assert.equal(type, 'popup');
        assert.equal(focused, true);
        const id = ++serial;
        const tab = { id, windowId: id, url, status: 'complete', active: true };
        tabs.set(id, tab);
        const win = { id, focused, state: 'normal', tabs: [tab] };
        windows.set(id, win);
        return win;
      },
      get: async id => windows.get(id),
      update: async (id, props) => Object.assign(windows.get(id), props)
    },
    tabs: {
      onUpdated: unusedEvent, onRemoved: unusedEvent, query: async () => [tabs.get(1)], get: async id => tabs.get(id),
      create: async props => {
        assert.equal(props.active, false);
        const tab = { id: ++serial, windowId: 1, status: 'complete', ...props };
        tabs.set(tab.id, tab);
        return tab;
      },
      update: async (id, props) => Object.assign(tabs.get(id), props),
      remove: async id => {
        assert.notEqual(id, 1);
        if (tabs.get(id).windowId !== 1) windows.delete(tabs.get(id).windowId);
        tabs.delete(id);
      },
      async sendMessage(tabId, m) {
        if (m.type === 'capture.start') { lastRun = m.runId; return { ok: true }; }
        if (m.type === 'delivery.likes') {
          if (tabs.get(tabId).url !== urlFor(m.reelId)) return { ok: false };
          return { ok: true, likes: m.reelId === 'first' ? 0 : null };
        }
        assert.equal(m.type, 'delivery.send');
        assert.notEqual(tabId, 1);
        assert.equal(tabs.get(tabId).url, urlFor(m.reelId));
        const win = windows.get(tabs.get(tabId).windowId);
        assert.notEqual(win.id, 1);
        assert.equal(win.focused, true);
        // The sender must regain focus if another window takes over while selecting recipients.
        Object.assign(win, { focused: false, state: 'minimized' });
        tabs.get(tabId).active = false;
        const permit = { type: 'delivery.authorize', token: m.token, reelId: m.reelId,
          names: m.names, resolved: m.names.map(name => ({ name, identity: 'id:42' })), held: [] };
        assert.equal((await ask(permit, fromTab(1))).ok, false);
        assert.equal(win.focused, false);
        assert.equal((await ask(permit, fromTab(tabId))).ok, true);
        assert.equal(win.focused, true);
        assert.equal(win.state, 'normal');
        assert.equal(tabs.get(tabId).active, true);
        assert.equal(data.app.active.phase, 'authorized');
        assert.ok(!sent.includes(m.reelId), 'same recipient was sent the reel twice');
        sent.push(m.reelId);
        return { ok: true, status: 'sent', names: m.names, held: [] };
      }
    }
  };

  const classifications = [];
  globalThis.fetch = async (url, request) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'gpt-6.1-terra');
    assert.equal(body.service_tier, 'fast');
    assert.equal(body.reasoning.effort, 'none');
    const input = JSON.parse(body.input[0].content[0].text);
    let answer;
    if (body.text.format.name === 'reel_summary') {
      if (input.caption === 'first') await slowSummary;
      answer = { summary: input.caption, evidence: 'caption ' + input.caption };
    } else {
      const decision = { match: true, banned: false, score: 80, reason: input.summary };
      if (body.text.format.name === 'reel_groups') {
        classifications.push(input.groups.map(group => group.interest));
        answer = { results: input.groups.map(({ index }) => ({ index, ...decision })).reverse() };
      } else {
        assert.equal(body.text.format.name, 'reel_group');
        classifications.push([input.interest]);
        answer = decision;
      }
    }
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }] });
  };
  await import('../extension/worker.js');
  assert.equal((await ask({ type: 'ui:provider', model: 'gpt-6.1-terra', serviceTier: 'fast', apiKey: 'test-only' })).ok, true);
  for (const name of ['A', 'B']) {
    assert.equal((await ask({ type: 'ui:group', group: { name, interest: 'film', members: ['하나'], minMinutes: 0, maxMinutes: 0 } })).ok, true);
  }
  await ask({ type: 'ui:settings', settings: { scanLimit: 2, sources: { frame: false } } });
  assert.equal((await ask({ type: 'ui:start' })).ok, true);
  for (const id of ['first', 'second']) {
    tabs.get(1).url = urlFor(id);
    const ack = await ask({ type: 'capture.record', runId: lastRun, snapshot: {
      id, url: urlFor(id), likes: 82, caption: id, frames: [], comments: [], notes: []
    } }, fromTab(1));
    assert.equal(ack.continue, id === 'first');
    assert.equal(data['evidence:' + id + ':' + lastRun + '-' + id].id, id);
  }
  assert.equal(data.app.run.status, 'completed');
  await until(() => sent.includes('second'));
  assert.equal(data.app.reels[0].summary, '');
  finishSlowSummary();
  await until(() => data.app.deliveries.length === 4 && !data.app.queue.length && tabs.size === 1);
  assert.deepEqual(sent, ['second', 'first']);
  assert.deepEqual([...windows.keys()], [1]);
  assert.equal(data.app.deliveries.filter(d => d.status === 'skipped').length, 2);
  for (const reel of data.app.reels) {
    assert.equal(reel.summary, reel.id);
    assert.deepEqual(reel.decisions.map(d => d.reason), [reel.id, reel.id]);
  }
  const { state } = await ask({ type: 'ui:get' });
  assert.ok(state.provider.hasKey);
  assert.deepEqual(classifications, [['film'], ['film']]);
  assert.equal(state.usage.run.classification, 2);
  assert.ok(!JSON.stringify(state).includes('test-only'));
  assert.ok(!Object.keys(data).some(key => key.startsWith('evidence:')));

  // A later viewing sees new recipients and records a distinct observation without
  // redelivering to anybody who already received the canonical reel.
  assert.equal((await ask({ type: 'ui:group', group: { name: 'C', interest: 'new', members: ['하나'], minMinutes: 0, maxMinutes: 0 } })).ok, true);
  await ask({ type: 'ui:settings', settings: { scanLimit: 1 } });
  assert.equal((await ask({ type: 'ui:start' })).ok, true);
  tabs.get(1).url = urlFor('first');
  const revisit = { type: 'capture.record', runId: lastRun, snapshot: {
    id: 'first', visitId: 'view2', url: urlFor('first'), caption: 'revisited', frames: [], comments: [], notes: []
  } };
  assert.equal((await ask(revisit, fromTab(1))).continue, false);
  await ask(revisit, fromTab(1));
  await until(() => data.app.reels[0].decisions.length === 5 && !data.app.queue.length);
  const observed = data.app.reels[0];
  assert.deepEqual(observed.visits.map(v => v.summary), ['first', 'revisited']);
  assert.equal(observed.decisions.at(-1).visitId, observed.visits[1].id);
  assert.deepEqual(classifications, [['film'], ['film'], ['film', 'new']]);
  assert.equal((await ask({ type: 'ui:get' })).state.usage.run.classification, 1);
  assert.deepEqual(sent, ['second', 'first']);

  await t.test('stale group editors cannot overwrite changes or recreate a deleted group', async () => {
    const group = { id: 'edited', name: 'First', interest: 'film', members: ['Fixture'], minMinutes: 0, maxMinutes: 0 };
    const save = (expectedVersion, fields = {}) => ask({ type: 'ui:group', group: { ...group, ...fields }, expectedVersion });
    const remove = expectedVersion => ask({ type: 'ui:deleteGroup', groupId: group.id, expectedVersion });
    const saved = () => data.app.groups.find(g => g.id === group.id);
    assert.equal((await save(null)).ok, true);
    const initialVersion = saved().editVersion;
    assert.equal((await save(initialVersion, { name: 'Updated' })).ok, true);
    assert.equal(saved().revision, 1, 'a name change should not reclassify reels');
    assert.equal((await save(initialVersion)).ok, false);
    assert.equal((await remove(initialVersion)).ok, false);
    assert.equal(saved().name, 'Updated');
    const lastVersion = saved().editVersion;
    assert.equal((await remove(lastVersion)).ok, true);
    assert.equal((await save(lastVersion)).ok, false);
    assert.equal((await save(undefined)).ok, false);
    assert.equal(saved(), undefined);
  });

  await t.test('queue commands from an old view cannot change a replacement reservation', async () => {
    const { change } = await import('../extension/storage.js');
    const groupId = data.app.groups[0].id;
    const reelId = 'queue-race';
    const enrollHeld = () => change(app => {
      const reel = engine.recordReel(app, { id: reelId, url: urlFor(reelId) });
      reel.targets = [groupId];
      engine.setSummary(app, reelId, 'fixture');
      const { revision } = app.groups.find(g => g.id === groupId);
      engine.applyDecision(app, { reelId, groupId, revision, match: true, banned: false, score: 50, reason: 'fixture' });
      const claim = engine.claimNext(app);
      engine.holdClaim(app, claim.id, 'fixture');
      return claim.itemId;
    });
    const oldId = await enrollHeld();
    assert.equal((await ask({ type: 'ui:cancel', itemId: oldId })).ok, true);
    const newId = await enrollHeld();
    assert.notEqual(newId, oldId);
    for (const type of ['ui:retry', 'ui:cancel']) {
      assert.equal((await ask({ type, itemId: oldId })).ok, false);
      assert.equal((await ask({ type, groupId, reelId })).ok, false);
    }
    assert.deepEqual(data.app.queue.map(q => [q.id, q.status]), [[newId, 'held']]);
    assert.equal((await ask({ type: 'ui:cancel', itemId: newId })).ok, true);
  });

  await t.test('a confirmed click survives failed writes without a second tab or send', async t => {
    const { change } = await import('../extension/storage.js');
    const { wake } = await import('../extension/pipeline.js');
    const reelId = 'write-outage';
    await change(app => {
      engine.recordReel(app, { id: reelId, url: urlFor(reelId) });
      engine.setSummary(app, reelId, 'fixture');
      for (const group of app.groups) {
        engine.applyDecision(app, { reelId, groupId: group.id, revision: group.revision,
          match: true, banned: false, score: 80, reason: 'fixture' });
      }
    });
    let offline = true;
    let failures = 0;
    const local = chrome.storage.local;
    const set = local.set;
    t.mock.method(console, 'error', () => {});
    t.mock.method(local, 'set', async values => {
      if (sent.includes(reelId) && offline) {
        failures++;
        throw new Error('storage busy');
      }
      return set(values);
    });
    wake();
    await until(() => failures >= 2 && tabs.size === 1);
    assert.equal(data.app.active.phase, 'authorized');
    const lastTab = serial;
    offline = false;
    wake();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(data.app.active, null);
    assert.deepEqual(data.app.queue, []);
    assert.deepEqual(data.app.deliveries.filter(d => d.reelId === reelId).map(d => d.status),
      ['sent', 'skipped', 'skipped']);
    assert.equal(serial, lastTab);
    assert.equal(sent.filter(id => id === reelId).length, 1);
  });
});
