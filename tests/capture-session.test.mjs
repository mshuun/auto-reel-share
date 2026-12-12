import test from 'node:test';
import assert from 'node:assert/strict';

test('a delayed capture start cannot replace a newer session or restart a stopped one', async () => {
  const tab = { id: 1, url: 'https://www.instagram.com/reel/fixture/' };
  const popup = { id: 'fixture', url: 'chrome-extension://fixture/popup.html' };
  const data = {};
  const unused = { addListener() {} };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  let receive, updated, active, injection;
  const ask = (type, payload = {}) => new Promise(resolve => receive({ type: 'ui:' + type, ...payload }, popup, resolve));
  function delayInstall() {
    injection = { missing: true, started: Promise.withResolvers(), resume: Promise.withResolvers() };
  }
  globalThis.chrome = {
    runtime: {
      id: popup.id, getURL: path => 'chrome-extension://fixture/' + path, onStartup: unused,
      onMessage: { addListener(fn) { receive = fn; } }
    },
    storage: { local: {
      setAccessLevel: async () => {},
      get: async () => structuredClone(data),
      set: async values => Object.assign(data, structuredClone(values))
    } },
    alarms: { get: async () => undefined, create: async () => {}, onAlarm: unused },
    scripting: { async executeScript() {
      injection.started.resolve();
      await injection.resume.promise;
    } },
    tabs: {
      onUpdated: { addListener(fn) { updated = fn; } }, onRemoved: unused,
      query: async () => [tab], get: async () => tab,
      async sendMessage(_tabId, message) {
        if (message.type === 'capture.start') {
          if (injection.missing) {
            injection.missing = false;
            throw new Error('Receiving end does not exist');
          }
          active = message.runId;
        } else if (message.type === 'capture.stop' && active === message.runId) active = null;
        return { ok: true };
      }
    }
  };
  await import('../extension/worker.js');
  await ask('provider', { model: 'gpt-6-luna', apiKey: 'fixture' });
  await ask('group', { group: { name: 'A', interest: 'film', members: ['One'], minMinutes: 0, maxMinutes: 0 } });

  delayInstall();
  const first = ask('start');
  await injection.started.promise;
  const oldId = data.app.run.id;
  assert.ok((await ask('stop')).ok);
  const replacement = ask('start');
  await flush();
  assert.notEqual(data.app.run.id, oldId);
  injection.resume.resolve();
  await first;
  assert.ok((await replacement).ok);
  assert.equal(active, data.app.run.id);
  assert.equal(data.app.run.status, 'running');

  delayInstall();
  updated(tab.id, { status: 'complete' });
  await injection.started.promise;
  assert.ok((await ask('stop')).ok);
  injection.resume.resolve();
  await flush();
  assert.equal(active, null);
  assert.equal(data.app.run.status, 'stopped');
});
