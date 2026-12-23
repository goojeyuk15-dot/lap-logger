/* store.js — IndexedDB 저장소.
 * sessions: 세션 메타 (키 id)
 * chunks:   약 1초 분량씩 나눈 샘플 덩어리. 키 [세션id, 종류('gps'|'motion'), 순번], data = Float64Array(행×열 평탄화, 값 없음은 NaN)
 */
const Store = (() => {
  const DB = 'tachyon-logger';
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        db.createObjectStore('sessions', { keyPath: 'id' });
        db.createObjectStore('chunks', { keyPath: ['sid', 'kind', 'seq'] });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => { dbp = null; reject(r.error); };
    });
    return dbp;
  }

  function run(stores, mode, fn) {
    return open().then(db => new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      let out;
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('저장 중단'));
      out = fn(t);
    }));
  }

  // 메타와 새 덩어리를 한 트랜잭션으로 저장(둘이 어긋나지 않게)
  function save(meta, chunks) {
    return run(['sessions', 'chunks'], 'readwrite', t => {
      for (const c of chunks) t.objectStore('chunks').put(c);
      t.objectStore('sessions').put(meta);
    });
  }

  function putMeta(meta) {
    return run(['sessions'], 'readwrite', t => { t.objectStore('sessions').put(meta); });
  }

  function listSessions() {
    return open().then(db => new Promise((resolve, reject) => {
      const r = db.transaction('sessions').objectStore('sessions').getAll();
      r.onsuccess = () => resolve(r.result.sort((a, b) => (a.id < b.id ? 1 : -1)));
      r.onerror = () => reject(r.error);
    }));
  }

  function getSession(id) {
    return open().then(db => new Promise((resolve, reject) => {
      const r = db.transaction('sessions').objectStore('sessions').get(id);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }));
  }

  // 한 종류의 덩어리를 순서대로 훑는다(전부를 메모리에 올리지 않기 위해 하나씩 콜백)
  function eachChunk(sid, kind, cb) {
    return open().then(db => new Promise((resolve, reject) => {
      const range = IDBKeyRange.bound([sid, kind, 0], [sid, kind, Number.MAX_SAFE_INTEGER]);
      const req = db.transaction('chunks').objectStore('chunks').openCursor(range);
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return resolve();
        try { cb(cur.value); } catch (e) { return reject(e); }
        cur.continue();
      };
      req.onerror = () => reject(req.error);
    }));
  }

  function countRows(sid, kind, cols) {
    let n = 0;
    return eachChunk(sid, kind, c => { n += c.data.length / cols; }).then(() => n);
  }

  function deleteSession(id) {
    return run(['sessions', 'chunks'], 'readwrite', t => {
      t.objectStore('sessions').delete(id);
      t.objectStore('chunks').delete(IDBKeyRange.bound([id, '', 0], [id, '\uffff', Number.MAX_SAFE_INTEGER]));
    });
  }

  return { save, putMeta, listSessions, getSession, eachChunk, countRows, deleteSession };
})();
if (typeof globalThis !== 'undefined') globalThis.Store = Store;
