import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const browser = [
  process.env.CHROME_BIN, process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].find(path => path && existsSync(path));

// Use the real IndexedDB implementation and a mock local store that can fail
// between the durable copy and trimming. No extension, API or account is loaded.
async function exercise() {
  const check = (value, name) => { if (!value) throw Error(name); };
  const engine = await import('/engine.js');
  const { recordVisit } = await import('/visits.js');
  const app = { ...engine.createState(), failures: {}, run: { seen: ['private'] } };
  engine.upsertGroup(app, { id: 'A', name: 'film', members: ['One'], interest: 'film' });
  const now = new Date().setHours(23, 59, 0, 0);
  for (let i = 0; i < 130; i++) {
    const id = 'R' + i;
    const watchedAt = now - 30 * 86_400_000 + i;
    const reel = engine.recordReel(app, { id, watchedAt, url: '/reel/' + id + '/' });
    if (i !== 0) {
      engine.setSummary(app, id, 'fixture ' + i);
      engine.applyDecision(app, { reelId: id, groupId: 'A', revision: 1, score: 10, match: false, banned: false, reason: 'fixture' });
      Object.assign(reel, { facts: { caption: 'private' }, mediaHash: 'hash', matchCache: {}, previousAnalysis: {} });
    }
    app.deliveries.push({ reelId: id, groupId: 'A', name: 'One', identity: 'fixture',
      status: i % 2 ? 'sent' : 'unknown', at: i === 1 ? now : watchedAt });
  }
  const data = { app, providerKey: 'private' };
  let failTrim = true;
  chrome.storage = { local: {
    setAccessLevel: async () => {},
    get: async () => structuredClone(data),
    async set(values) {
      if (failTrim && values.app.archive?.reels) {
        failTrim = false;
        throw Error('interrupted');
      }
      Object.assign(data, structuredClone(values));
    }
  } };
  const { change, read, readView } = await import('/storage.js');
  const popup = await readView({ mode: 'popup' });
  check(popup.provider.version === data.app.providerVersion && popup.provider.hasKey, 'provider edit version');
  check(!failTrim && data.app.reels.length === 130, 'local copy survives failed trim');
  check(popup.pendingCount === 1 && !popup.reels.length && !JSON.stringify(popup).includes('private'), 'compact popup');
  await change(state => { state.settings.scanLimit = 15; });
  check(data.app.reels.length === 102 && data.app.archive.reels === 28, 'recent, pending and daily records stay hot');
  check(data.app.deliveries.some(d => d.reelId === 'R1'), 'daily ledger');
  const pages = async mode => {
    const rows = [];
    for (let page = 1; page <= 3; page++) {
      const view = await readView({ mode, page });
      const entries = mode === 'watch' ? view.reels : view.deliveries;
      check(view.totalPages === 3 && entries.length === (page === 3 ? 30 : 50), 'page boundaries ' + mode);
      rows.push(...entries);
    }
    const ids = rows.map(row => row.id ?? row.reelId);
    check(new Set(ids).size === 130, 'no missing or duplicate ' + mode);
    const key = mode === 'watch' ? 'watchedAt' : 'at';
    check(rows.every((row, i) => !i || rows[i - 1][key] >= row[key]), 'ordered ' + mode);
  };
  await pages('watch');
  await pages('send');
  const detail = await readView({ mode: 'reel', reelId: 'R2' });
  check(detail.reels[0].summary === 'fixture 2' && !JSON.stringify(detail).includes('private'), 'safe detail view');
  check(!data.app.reels.some(r => r.id === 'R2'), 'detail does not rehydrate');
  const clock = Date.now;
  Date.now = () => now + 120_000;
  await change(state => { state.settings.dailyLimit = 1; });
  Date.now = () => now;
  const plan = await read(state => engine.recipientPlan(state, { groupId: 'A', reelId: 'next', held: [] }, now));
  check(plan.deferred.includes('One'), 'clock rollback across midnight must not bypass the daily limit');
  // All archived records are just inside the retention window. The first
  // revisit occurs after expiry but before the next scheduled cleanup.
  await change(state => { state.settings.retentionDays = 30; });
  Date.now = () => now + 60_000;
  for (const reelId of ['R2', 'R3']) {
    if (reelId === 'R3') await change(state => { state.settings.retentionDays = 7; });
    await change(state => {
      const old = state.reels.find(r => r.id === reelId);
      check(old.decisions.length === 1 && !old.facts && !old.matchCache && !old.mediaHash && !old.previousAnalysis, 'retention');
      recordVisit(state, { id: reelId, watchedAt: now, notes: [] }, 'again', 1);
    }, [], { reelId });
    check(!data.app.reels.find(r => r.id === reelId).previousAnalysis, 'expired analysis cannot seed a new visit');
    await change(state => {
      engine.setSummary(state, reelId, 'new');
      engine.applyDecision(state, { reelId, groupId: 'A', revision: 1, score: 99, match: true, banned: false, reason: 'fixture' });
    });
    check(data.app.queue.length === 0, 'sent and unknown remain excluded after rewatch');
  }
  Date.now = clock;
  await pages('watch');
  await pages('send');
  const restarted = await import('/storage.js?restart');
  const group = await restarted.readView({ mode: 'group', groupId: 'A' });
  check(group.deliveries.length === 130, 'group history survives restart');
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('reel-history-' + data.app.archive.id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['reels', 'deliveries'], 'readwrite');
    tx.objectStore('reels').delete('R4');
    tx.objectStore('deliveries').delete(IDBKeyRange.bound(['R5'], ['R5', []]));
    // Shadow copies from an interrupted trim can make both totals look right.
    tx.objectStore('reels').put(data.app.reels.find(r => r.id === 'R0'));
    tx.objectStore('deliveries').put(data.app.deliveries.find(d => d.reelId === 'R0'), ['R0', 0]);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  const unsafe = [];
  for (const reelId of ['R4', 'R5']) {
    let entered = false;
    const failed = await restarted.change(() => { entered = true; }, [], { reelId })
      .then(() => false, error => error instanceof restarted.StorageError);
    if (!failed || entered) unsafe.push(reelId);
  }
  check(!unsafe.length, 'incomplete delivery history must prevent a new capture ' + unsafe.join(', '));
  data.app.archive.id = crypto.randomUUID();
  const result = await restarted.change(() => true, [], { reelId: 'R4' }).catch(() => false);
  check(!result, 'missing archive must not authorize a duplicate');
}

test('Chrome migrates history, pages it and preserves the delivery ledger through interruptions', { skip: !browser }, async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (/^\/[a-z-]+\.js$/.test(path)) {
      res.setHeader('Content-Type', 'text/javascript');
      return res.end(await readFile(new URL('../extension' + path, import.meta.url)));
    }
    if (path === '/hold') await waiting;
    if (path === '/done') release();
    if (path !== '/') return res.end();
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><img src="/hold"><pre id="result"></pre><script>
      (${exercise})().then(() => 'pass', error => String(error.stack || error))
        .then(text => { document.querySelector('pre').textContent = text; fetch('/done'); });
    </script>`);
  });
  const profile = await mkdtemp(join(tmpdir(), 'reel-archive-'));
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { stdout } = await promisify(execFile)(browser, [
      '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + profile,
      '--dump-dom', 'http://127.0.0.1:' + server.address().port + '/'
    ], { windowsHide: true, timeout: 30000 });
    assert.equal(stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], 'pass');
  } finally {
    release();
    server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
});
