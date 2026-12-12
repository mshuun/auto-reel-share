// Local state is authoritative for every hot reel, even if a worker was stopped
// between the IndexedDB copy and the local commit that removes that reel.
const dayMs = 86_400_000;
const recentReels = 100;
let connection;

function retentionCutoff(days, now) {
  return Number.isInteger(days) && days > 0 ? now - days * dayMs : null;
}

function openArchive(meta) {
  const name = 'reel-history-' + meta.id;
  if (connection?.name === name) return Promise.resolve(connection);
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      // An unexpectedly missing database must never become an empty send ledger.
      if (meta.reels || meta.deliveries) {
        request.transaction.abort();
        return;
      }
      const reels = request.result.createObjectStore('reels', { keyPath: 'id' });
      reels.createIndex('watchedAt', 'watchedAt');
      reels.createIndex('factsAt', 'factsAt');
      const deliveries = request.result.createObjectStore('deliveries');
      deliveries.createIndex('at', 'at');
      deliveries.createIndex('groupId', 'groupId');
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      connection?.close();
      connection = db;
      db.onclose = db.onversionchange = () => {
        db.close();
        if (connection === db) connection = null;
      };
      resolve(db);
    };
  });
}

async function transact(meta, names, mode, work) {
  const db = await openArchive(meta);
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(names, mode, { durability: 'strict' });
    let result;
    transaction.oncomplete = () => resolve(result());
    transaction.onabort = () => reject(transaction.error ?? new Error('보관 기록을 처리하지 못했습니다.'));
    try {
      result = work(name => transaction.objectStore(name));
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

// A reel may have many delivery records, including held names and aliases for
// uncertain sends. Keep the original order when restoring the complete ledger.
const deliveryKeys = id => IDBKeyRange.bound([id], [id, []]);

export async function archivedRecord(app, id, { withDeliveries = false } = {}) {
  if (!app.archive?.reels || !id) return null;
  const names = withDeliveries ? ['reels', 'deliveries'] : ['reels'];
  const record = await transact(app.archive, names, 'readonly', store => {
    const reel = store('reels').get(id);
    const deliveries = withDeliveries ? store('deliveries').getAll(deliveryKeys(id)) : null;
    const totalReels = withDeliveries ? store('reels').count() : null;
    const totalDeliveries = withDeliveries ? store('deliveries').count() : null;
    return () => ({ reel: reel.result, deliveries: deliveries?.result,
      totalReels: totalReels?.result, totalDeliveries: totalDeliveries?.result });
  });
  // Interrupted trims can leave extra copies, but there must never be fewer
  // rows than the committed counts. A missing ledger could cause a repeat DM.
  const expected = record.reel?.archivedDeliveries;
  if (withDeliveries && (record.totalReels < app.archive.reels || record.totalDeliveries < app.archive.deliveries ||
      (!record.reel && record.deliveries.length) || (expected != null && record.deliveries.length !== expected))) {
    throw new Error('보관된 릴스와 전송 기록을 함께 확인할 수 없습니다.');
  }
  if (!record.reel) return null;
  delete record.reel.archivedDeliveries;
  return { reel: record.reel, deliveries: record.deliveries };
}

export async function restoreReel(app, id) {
  if (!app.archive?.reels || typeof id !== 'string' || app.reels.some(reel => reel.id === id)) return;
  const record = await archivedRecord(app, id, { withDeliveries: true });
  if (!record) return;
  // A revisit can fall between expiry and the next daily cleanup. Do not
  // promote expired evidence into the new visit's reusable analysis.
  const cutoff = retentionCutoff(app.settings?.retentionDays, Date.now());
  if (cutoff !== null && record.reel.watchedAt < cutoff) clearAnalysis(record.reel);
  delete record.reel.factsAt;
  app.reels.push(record.reel);
  for (const delivery of record.deliveries) app.deliveries.push(delivery);
  app.archive.reels--;
  app.archive.deliveries -= record.deliveries.length;
  return true;
}

function candidates(app, now) {
  if (app.reels.length <= recentReels) return [];
  const keep = new Set(app.queue.map(item => item.reelId));
  if (app.active) keep.add(app.active.reelId);
  for (const failure of Object.values(app.failures)) keep.add(failure.reelId);
  // Daily limits still reset at local midnight. Keep the last 24 hours too
  // so a clock correction or timezone change cannot hide a recent request.
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const keepFrom = Math.min(midnight, now - dayMs);
  for (const delivery of app.deliveries) {
    if (!Number.isFinite(delivery.at) || delivery.at >= keepFrom) keep.add(delivery.reelId);
  }
  for (const reel of app.reels) {
    if (reel.status === 'done' && !reel.targets.length && reel.visits?.every(visit =>
      visit.status === 'done' && !visit.retryRequested)) continue;
    keep.add(reel.id);
    if (reel.sourceId) keep.add(reel.sourceId);
  }
  return app.reels.filter(reel => !keep.has(reel.id) && Number.isFinite(reel.watchedAt))
    .sort((a, b) => b.watchedAt - a.watchedAt).slice(recentReels);
}

function clearAnalysis(reel) {
  for (const record of [reel, ...reel.visits]) {
    delete record.facts;
    delete record.matchCache;
    delete record.previousAnalysis;
    delete record.mediaHash;
  }
  delete reel.factsAt;
}

// Run only after the complete mutation has been persisted locally. If copying
// or trimming fails, the local copy remains readable and the next pass is safe.
export async function maintainArchive(app, local, restored = [], now = Date.now()) {
  if (!globalThis.indexedDB) return;
  const reels = candidates(app, now);
  const days = app.settings?.retentionDays;
  const cutoff = retentionCutoff(days, now);
  const cleanup = app.archive?.reels && cutoff !== null &&
    (app.archive.retentionDays !== days || now - (app.archive.cleanedAt ?? 0) >= dayMs);
  if (!reels.length && !cleanup && !restored.length) return;
  if (!app.archive) {
    app.archive = { id: crypto.randomUUID(), reels: 0, deliveries: 0 };
    await local.set({ app });
  }
  const archive = { ...app.archive };
  const ids = new Set(reels.map(reel => reel.id));
  const deliveries = app.deliveries.filter(item => ids.has(item.reelId));
  const counts = new Map();
  for (const { reelId } of deliveries) counts.set(reelId, (counts.get(reelId) ?? 0) + 1);
  await transact(archive, ['reels', 'deliveries'], 'readwrite', store => {
    const history = store('reels');
    const ledger = store('deliveries');
    // The hot copy now includes its complete ledger. Any leftover copy after
    // interruption is shadowed by the same id in historyPage/groupDeliveries.
    for (const id of restored) {
      history.delete(id);
      ledger.delete(deliveryKeys(id));
    }
    for (const reel of reels) {
      if (cutoff !== null && reel.watchedAt < cutoff) clearAnalysis(reel);
      else reel.factsAt = reel.watchedAt;
      history.put({ ...reel, archivedDeliveries: counts.get(reel.id) ?? 0 });
      ledger.delete(deliveryKeys(reel.id));
    }
    deliveries.forEach((item, i) => ledger.put(item, [item.reelId, i]));
    if (cleanup) {
      const request = history.index('factsAt').openCursor(IDBKeyRange.upperBound(cutoff, true));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const reel = cursor.value;
        clearAnalysis(reel);
        cursor.update(reel);
        cursor.continue();
      };
    }
    return () => undefined;
  });
  if (!reels.length && !cleanup) return;
  archive.reels += reels.length;
  archive.deliveries += deliveries.length;
  if (cleanup || !app.archive.reels) Object.assign(archive, { cleanedAt: now, retentionDays: days ?? 0 });
  await local.set({ app: {
    ...app, archive, reels: app.reels.filter(reel => !ids.has(reel.id)),
    deliveries: app.deliveries.filter(item => !ids.has(item.reelId))
  } });
}

export async function groupDeliveries(app, groupId) {
  const records = app.deliveries.filter(item => item.groupId === groupId);
  if (!app.archive?.deliveries || !groupId) return records;
  const hot = new Set(app.reels.map(reel => reel.id));
  const archived = await transact(app.archive, 'deliveries', 'readonly', store => {
    const request = store('deliveries').index('groupId').getAll(groupId);
    return () => request.result;
  });
  return records.concat(archived.filter(item => !hot.has(item.reelId)));
}

// Merge recent/unfinished local records with older indexed keys. Only load
// values for the requested page, even when skipping a long history.
export async function historyPage(app, name, page, size) {
  const order = name === 'reels' ? 'watchedAt' : 'at';
  const rows = [...app[name]].sort((a, b) => b[order] - a[order]);
  let skip = (page - 1) * size;
  if (!app.archive?.[name]) return rows.slice(skip, skip + size);
  const hot = new Set(app.reels.map(reel => reel.id));
  return transact(app.archive, name, 'readonly', store => {
    const records = store(name);
    const result = [];
    let i = 0;
    const request = records.index(order).openKeyCursor(null, 'prev');
    request.onsuccess = () => {
      const cursor = request.result;
      while (i < rows.length && (!cursor || rows[i][order] >= cursor.key)) {
        if (skip) skip--;
        else result.push(rows[i]);
        i++;
        if (result.length === size) return;
      }
      if (!cursor) return;
      const key = cursor.primaryKey;
      if (!hot.has(name === 'reels' ? key : key[0])) {
        if (skip) skip--;
        else {
          const index = result.push(null) - 1;
          const read = records.get(key);
          read.onsuccess = () => { result[index] = read.result; };
        }
      }
      if (result.length < size) cursor.continue();
    };
    return () => result;
  });
}
